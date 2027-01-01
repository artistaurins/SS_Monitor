import type { Search } from "./filter.ts";
import type { SiteFilter } from "./sslv.ts";

const SCHEMA = [
	// Tables from the earlier feed-based version.
	"DROP TABLE IF EXISTS seen",
	"DROP TABLE IF EXISTS search_state",
	`CREATE TABLE IF NOT EXISTS ads (
		search_id TEXT NOT NULL,
		ad_id TEXT NOT NULL,
		num_id TEXT,
		title TEXT NOT NULL,
		link TEXT NOT NULL,
		photo TEXT,
		price INTEGER,
		rank INTEGER NOT NULL,
		first_seen INTEGER NOT NULL,
		last_seen INTEGER NOT NULL,
		missing INTEGER NOT NULL DEFAULT 0,
		gone INTEGER NOT NULL DEFAULT 0,
		PRIMARY KEY (search_id, ad_id)
	)`,
	// Ad page fields (gearbox, engine type, …) for filters the list can't check; they
	// don't change, so each ad page is read once.
	`CREATE TABLE IF NOT EXISTS ad_details (
		ad_id TEXT PRIMARY KEY,
		fields TEXT NOT NULL,
		fetched_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS tracked_searches (
		search_id TEXT PRIMARY KEY,
		config TEXT NOT NULL,
		initialized_at INTEGER NOT NULL,
		partial INTEGER NOT NULL DEFAULT 0
	)`,
	// The searches themselves, managed through the bot. `num` identifies a search in
	// button data; AUTOINCREMENT so an old button can never point at a newer search.
	`CREATE TABLE IF NOT EXISTS searches (
		num INTEGER PRIMARY KEY AUTOINCREMENT,
		id TEXT NOT NULL UNIQUE,
		search TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		last_scan INTEGER,
		last_ok INTEGER,
		last_result TEXT
	)`,
	"CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
	// The search being added or edited in the bot chat.
	`CREATE TABLE IF NOT EXISTS drafts (
		chat_id TEXT PRIMARY KEY,
		draft TEXT NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	// Each search's filter in ss.lv's own terms, so its form isn't read on every scan.
	`CREATE TABLE IF NOT EXISTS site_filters (
		search_id TEXT PRIMARY KEY,
		config TEXT NOT NULL,
		filter TEXT NOT NULL,
		saved_at INTEGER NOT NULL
	)`,
];

/** One statement for any number of ads: the free plan limits queries per run. */
const SAVE_ADS = `INSERT INTO ads (search_id, ad_id, num_id, title, link, photo, price, rank, first_seen, last_seen, missing, gone)
	SELECT ?1, value ->> 'id', value ->> 'numId', value ->> 'title', value ->> 'link', value ->> 'photo',
		value ->> 'price', value ->> 'rank', ?2, ?2, 0, 0
	FROM json_each(?3) WHERE true
	ON CONFLICT (search_id, ad_id) DO UPDATE SET
		num_id = excluded.num_id, title = excluded.title, link = excluded.link, photo = excluded.photo,
		price = excluded.price, rank = excluded.rank, last_seen = excluded.last_seen, missing = 0, gone = 0`;

const TRANSIENT = /internal error|network connection lost|storage caused object to be reset|reset because its code was updated|overloaded|timed? ?out/i;
const RETRY_DELAYS_MS = [100, 400];
/** After an alert went out: try harder, because an unsaved alert is sent again next time. */
const SENT_RETRY_DELAYS_MS = [200, 1000, 3000, 8000];

/**
 * Retry brief D1 faults. A failed call may still have been applied, so everything
 * passed here must be safe to run twice (all of Store's statements are).
 */
export async function withRetry<T>(run: () => Promise<T>, delays: number[] = RETRY_DELAYS_MS): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await run();
		} catch (err) {
			if (attempt >= delays.length || !TRANSIENT.test((err as Error).message)) throw err;
			console.warn(`database call failed, retrying: ${(err as Error).message}`);
			await new Promise((r) => setTimeout(r, delays[attempt]));
		}
	}
}

/** Ads that left the results are forgotten after this long. */
const GONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** The form is read again after this long, in case ss.lv added choices. */
const SITE_FILTER_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DETAILS_RETENTION_MS = 120 * 24 * 60 * 60 * 1000;

export interface AdRow {
	ad_id: string;
	num_id: string | null;
	title: string;
	link: string;
	photo: string | null;
	price: number | null;
	rank: number;
	/** Consecutive complete scans in which the ad was absent. */
	missing: number;
	/** 1 once reported (or silently dropped) as no longer in the results. */
	gone: number;
}

export interface ActiveAd {
	id: string;
	numId: string | null;
	title: string;
	link: string;
	photo: string | null;
	price: number | null;
	rank: number;
}

const SET_SETTING = "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value";

/** Setting that counts a search's checks in a row that didn't work. */
export const troubleKey = (num: number) => `trouble:${num}`;

export interface Trouble {
	checks: number;
	/** The owner was told. */
	told: boolean;
}

export interface ScanRecord {
	num: number;
	at: number;
	ok: boolean;
	result: string;
	/** New value, null when the trouble is over, undefined when nothing changed. */
	trouble?: Trouble | null;
}

/** A stored search with the outcome of its last scan. */
export interface StoredSearch {
	num: number;
	search: Search;
	lastScan: number | null;
	lastOk: boolean;
	lastResult: string | null;
}

/** Everything stored about a search that a scan needs. */
export interface DueSearch extends StoredSearch {
	/** The filter config the search was last baselined with (null if never), and whether that baseline was partial. */
	state: { config: string; partial: boolean } | null;
	ads: Map<string, AdRow>;
	/** Recent site filter with the config it was made for. */
	siteFilter: { config: string; filter: SiteFilter } | null;
}

interface SearchRow {
	num: number;
	search: string;
	last_scan: number | null;
	last_ok: number | null;
	last_result: string | null;
}

const toStored = (r: SearchRow): StoredSearch => ({
	num: r.num,
	search: JSON.parse(r.search) as Search,
	lastScan: r.last_scan,
	lastOk: r.last_ok === 1,
	lastResult: r.last_result,
});

const unpackFilter = (json: string): SiteFilter => {
	const f = JSON.parse(json) as Omit<SiteFilter, "handled"> & { handled: string[] };
	return { ...f, handled: new Set(f.handled) };
};

/** Is this ad stored exactly as it was just seen? Then there is nothing to write. */
export const isUnchanged = (k: AdRow, a: ActiveAd): boolean =>
	k.gone === 0 &&
	k.missing === 0 &&
	k.rank === a.rank &&
	k.price === a.price &&
	k.title === a.title &&
	k.photo === a.photo &&
	k.link === a.link &&
	k.num_id === a.numId;

export class Store {
	constructor(private db: D1Database) {}

	/** An ad whose alert was just sent. */
	async saveSent(searchId: string, ad: ActiveAd): Promise<void> {
		const save = () => this.db.prepare(SAVE_ADS).bind(searchId, Date.now(), JSON.stringify([ad])).run();
		await withRetry(save, SENT_RETRY_DELAYS_MS);
	}

	private async run(sql: string, ...args: unknown[]): Promise<void> {
		await withRetry(() => this.db.prepare(sql).bind(...args).run());
	}

	private async all<T>(sql: string, ...args: unknown[]): Promise<T[]> {
		return (await withRetry(() => this.db.prepare(sql).bind(...args).all<T>())).results;
	}

	private async batch(statements: [sql: string, ...args: unknown[]][]): Promise<D1Result[]> {
		return withRetry(() => this.db.batch(statements.map(([sql, ...args]) => this.db.prepare(sql).bind(...args))));
	}

	async init(): Promise<void> {
		await this.batch(SCHEMA.map((sql) => [sql]));
	}

	/** Run a read, creating the tables first if this version's tables aren't there yet. */
	async withSchema<T>(read: () => Promise<T>, seed: () => Search[]): Promise<T> {
		try {
			return await read();
		} catch (err) {
			if (!/no such table/.test((err as Error).message)) throw err;
			await this.init();
			await this.seedSearches(seed());
			return read();
		}
	}

	// ── Settings ──

	async settings(): Promise<Map<string, string>> {
		const rows = await this.all<{ key: string; value: string }>("SELECT key, value FROM settings");
		return new Map(rows.map((r) => [r.key, r.value]));
	}

	async setSetting(key: string, value: string): Promise<void> {
		await this.run(SET_SETTING, key, value);
	}

	/** Set only if unset; returns the value that is stored afterwards. */
	async claimSetting(key: string, value: string): Promise<string> {
		await this.run("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING", key, value);
		return (await this.settings()).get(key)!;
	}

	// ── Searches ──

	/** Copy the bundled searches in, once ever: later deletions must stick. */
	async seedSearches(searches: Search[]): Promise<void> {
		if ((await this.settings()).has("seeded")) return;
		const now = Date.now();
		await this.batch([
			...searches.map((s, i): [string, ...unknown[]] => [
				"INSERT INTO searches (id, search, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING",
				s.id,
				JSON.stringify(s),
				now + i,
			]),
			["INSERT INTO settings (key, value) VALUES ('seeded', '1') ON CONFLICT (key) DO NOTHING"],
		]);
	}

	async listSearches(): Promise<StoredSearch[]> {
		return (await this.all<SearchRow>("SELECT num, search, last_scan, last_ok, last_result FROM searches ORDER BY num")).map(toStored);
	}

	/**
	 * All a run needs, in one call because every call costs CPU time: the settings, and
	 * the searches that have waited longest (never-scanned ones first) with their state.
	 */
	async loadRun(limit: number): Promise<{ settings: Map<string, string>; due: DueSearch[] }> {
		const due = "FROM searches ORDER BY COALESCE(last_scan, 0), num LIMIT ?";
		const forDue = `WHERE search_id IN (SELECT id ${due})`;
		const [settings, searches, states, ads, filters] = await this.batch([
			["SELECT key, value FROM settings"],
			[`SELECT num, search, last_scan, last_ok, last_result ${due}`, limit],
			[`SELECT search_id, config, partial FROM tracked_searches ${forDue}`, limit],
			[`SELECT search_id, ad_id, num_id, title, link, photo, price, rank, missing, gone FROM ads ${forDue}`, limit],
			[`SELECT search_id, config, filter, saved_at FROM site_filters ${forDue}`, limit],
		]);
		type Of<T> = (T & { search_id: string })[];
		const stateRows = states.results as unknown as Of<{ config: string; partial: number }>;
		const adRows = ads.results as unknown as Of<AdRow>;
		const filterRows = filters.results as unknown as Of<{ config: string; filter: string; saved_at: number }>;
		return {
			settings: new Map((settings.results as unknown as { key: string; value: string }[]).map((r) => [r.key, r.value])),
			due: (searches.results as unknown as SearchRow[]).map((row) => {
				const stored = toStored(row);
				const id = stored.search.id;
				const state = stateRows.find((r) => r.search_id === id);
				const f = filterRows.find((r) => r.search_id === id && r.saved_at > Date.now() - SITE_FILTER_MAX_AGE_MS);
				return {
					...stored,
					state: state ? { config: state.config, partial: state.partial === 1 } : null,
					ads: new Map(adRows.filter((r) => r.search_id === id).map((r) => [r.ad_id, r])),
					siteFilter: f ? { config: f.config, filter: unpackFilter(f.filter) } : null,
				};
			}),
		};
	}

	async saveSiteFilter(searchId: string, config: string, filter: SiteFilter): Promise<void> {
		await this.run(
			`INSERT INTO site_filters (search_id, config, filter, saved_at) VALUES (?, ?, ?, ?)
			 ON CONFLICT (search_id) DO UPDATE SET config = excluded.config, filter = excluded.filter, saved_at = excluded.saved_at`,
			searchId,
			config,
			JSON.stringify({ ...filter, handled: [...filter.handled] }),
			Date.now(),
		);
	}

	async addSearch(search: Search): Promise<void> {
		await this.run(
			"INSERT INTO searches (id, search, created_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET search = excluded.search",
			search.id,
			JSON.stringify(search),
			Date.now(),
		);
	}

	/** Update a search; a new name keeps its tracked ads. */
	async updateSearch(num: number, oldId: string, search: Search): Promise<void> {
		await this.batch([
			["UPDATE searches SET id = ?, search = ? WHERE num = ?", search.id, JSON.stringify(search), num],
			["UPDATE ads SET search_id = ? WHERE search_id = ?", search.id, oldId],
			["UPDATE tracked_searches SET search_id = ? WHERE search_id = ?", search.id, oldId],
		]);
	}

	async deleteSearch(num: number, id: string): Promise<void> {
		await this.batch([
			["DELETE FROM searches WHERE num = ?", num],
			["DELETE FROM ads WHERE search_id = ?", id],
			["DELETE FROM tracked_searches WHERE search_id = ?", id],
			["DELETE FROM settings WHERE key = ?", troubleKey(num)],
		]);
	}

	async recordScans(scans: ScanRecord[]): Promise<void> {
		if (scans.length === 0) return;
		await this.batch(
			scans.flatMap(({ num, at, ok, result, trouble }) => {
				const statements: [string, ...unknown[]][] = [
					["UPDATE searches SET last_scan = ?, last_ok = ?, last_result = ? WHERE num = ?", at, ok ? 1 : 0, result, num],
				];
				if (trouble === null) statements.push(["DELETE FROM settings WHERE key = ?", troubleKey(num)]);
				else if (trouble) statements.push([SET_SETTING, troubleKey(num), JSON.stringify(trouble)]);
				return statements;
			}),
		);
	}

	// ── Drafts ──

	async getDraft<T>(chatId: string): Promise<T | null> {
		const [row] = await this.all<{ draft: string }>("SELECT draft FROM drafts WHERE chat_id = ?", chatId);
		return row ? (JSON.parse(row.draft) as T) : null;
	}

	async saveDraft(chatId: string, draft: unknown): Promise<void> {
		await this.run(
			`INSERT INTO drafts (chat_id, draft, updated_at) VALUES (?, ?, ?)
			 ON CONFLICT (chat_id) DO UPDATE SET draft = excluded.draft, updated_at = excluded.updated_at`,
			chatId,
			JSON.stringify(draft),
			Date.now(),
		);
	}

	async deleteDraft(chatId: string): Promise<void> {
		await this.run("DELETE FROM drafts WHERE chat_id = ?", chatId);
	}

	// ── Tracked ads ──

	/**
	 * Replace a search's state with a fresh, silent baseline. All in one batch: a
	 * baseline without its ads would make every old ad look new.
	 */
	async baseline(searchId: string, config: string, ads: ActiveAd[], partial: boolean): Promise<void> {
		const now = Date.now();
		await this.batch([
			["DELETE FROM ads WHERE search_id = ?", searchId],
			[SAVE_ADS, searchId, now, JSON.stringify(ads)],
			[
				`INSERT INTO tracked_searches (search_id, config, initialized_at, partial) VALUES (?, ?, ?, ?)
				 ON CONFLICT (search_id) DO UPDATE SET
				   config = excluded.config, initialized_at = excluded.initialized_at, partial = excluded.partial`,
				searchId,
				config,
				now,
				partial ? 1 : 0,
			],
		]);
	}

	/** Record ads as currently in the results (insert or update; clears missing/gone). */
	async saveActive(searchId: string, ads: ActiveAd[]): Promise<void> {
		if (ads.length === 0) return;
		await this.run(SAVE_ADS, searchId, Date.now(), JSON.stringify(ads));
	}

	/** Cached ad page fields for these ads, by ad id. */
	async loadDetails(adIds: string[]): Promise<Map<string, Record<string, string>>> {
		if (adIds.length === 0) return new Map();
		const rows = await this.all<{ ad_id: string; fields: string }>(
			"SELECT ad_id, fields FROM ad_details WHERE ad_id IN (SELECT value FROM json_each(?))",
			JSON.stringify(adIds),
		);
		return new Map(rows.map((r) => [r.ad_id, JSON.parse(r.fields) as Record<string, string>]));
	}

	async saveDetails(adId: string, fields: Record<string, string>): Promise<void> {
		await this.run(
			`INSERT INTO ad_details (ad_id, fields, fetched_at) VALUES (?, ?, ?)
			 ON CONFLICT (ad_id) DO UPDATE SET fields = excluded.fields, fetched_at = excluded.fetched_at`,
			adId,
			JSON.stringify(fields),
			Date.now(),
		);
	}

	/** Set how many checks in a row each ad has been missing from (ad id → count). */
	async setMissing(searchId: string, missing: Map<string, number>): Promise<void> {
		if (missing.size === 0) return;
		await this.batch(
			[...new Set(missing.values())].map((count) => [
				"UPDATE ads SET missing = ? WHERE search_id = ? AND ad_id IN (SELECT value FROM json_each(?))",
				count,
				searchId,
				JSON.stringify([...missing].filter(([, c]) => c === count).map(([id]) => id)),
			]),
		);
	}

	async markGone(searchId: string, adIds: string[]): Promise<void> {
		if (adIds.length === 0) return;
		await this.run(
			"UPDATE ads SET gone = 1, missing = 0, last_seen = ? WHERE search_id = ? AND ad_id IN (SELECT value FROM json_each(?))",
			Date.now(),
			searchId,
			JSON.stringify(adIds),
		);
	}

	/** Once a day, drop state for deleted searches, and long-gone ads. */
	async prune(settings: Map<string, string>): Promise<void> {
		if (Number(settings.get("pruned") ?? 0) > Date.now() - PRUNE_INTERVAL_MS) return;
		await this.batch([
			["DELETE FROM ads WHERE search_id NOT IN (SELECT id FROM searches)"],
			["DELETE FROM tracked_searches WHERE search_id NOT IN (SELECT id FROM searches)"],
			["DELETE FROM ads WHERE gone = 1 AND last_seen < ?", Date.now() - GONE_RETENTION_MS],
			["DELETE FROM ad_details WHERE fetched_at < ?", Date.now() - DETAILS_RETENTION_MS],
			["DELETE FROM site_filters WHERE search_id NOT IN (SELECT id FROM searches)"],
			["INSERT INTO settings (key, value) VALUES ('pruned', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(Date.now())],
		]);
	}
}
