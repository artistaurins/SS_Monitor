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
];

/** Ads that left the results are forgotten after this long. */
const GONE_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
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

export class Store {
	constructor(private db: D1Database) {}

	async init(): Promise<void> {
		await this.db.batch(SCHEMA.map((sql) => this.db.prepare(sql)));
	}

	/**
	 * The filter config a search was last baselined with (null if never), and whether
	 * that baseline was partial (taken from a fallback scan of the newest pages only).
	 */
	async searchState(searchId: string): Promise<{ config: string; partial: boolean } | null> {
		const row = await this.db
			.prepare("SELECT config, partial FROM tracked_searches WHERE search_id = ?")
			.bind(searchId)
			.first<{ config: string; partial: number }>();
		return row ? { config: row.config, partial: row.partial === 1 } : null;
	}

	/** Replace a search's state with a fresh, silent baseline. */
	async baseline(searchId: string, config: string, ads: ActiveAd[], partial: boolean): Promise<void> {
		await this.db.batch([
			this.db.prepare("DELETE FROM ads WHERE search_id = ?").bind(searchId),
			this.db
				.prepare(
					`INSERT INTO tracked_searches (search_id, config, initialized_at, partial) VALUES (?, ?, ?, ?)
					 ON CONFLICT (search_id) DO UPDATE SET
					   config = excluded.config, initialized_at = excluded.initialized_at, partial = excluded.partial`,
				)
				.bind(searchId, config, Date.now(), partial ? 1 : 0),
		]);
		await this.saveActive(searchId, ads);
	}

	async loadAds(searchId: string): Promise<Map<string, AdRow>> {
		const { results } = await this.db
			.prepare("SELECT ad_id, num_id, title, link, photo, price, rank, missing, gone FROM ads WHERE search_id = ?")
			.bind(searchId)
			.all<AdRow>();
		return new Map(results.map((r) => [r.ad_id, r]));
	}

	/** Record ads as currently in the results (insert or update; clears missing/gone). */
	async saveActive(searchId: string, ads: ActiveAd[]): Promise<void> {
		if (ads.length === 0) return;
		const now = Date.now();
		const stmt = this.db.prepare(
			`INSERT INTO ads (search_id, ad_id, num_id, title, link, photo, price, rank, first_seen, last_seen, missing, gone)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)
			 ON CONFLICT (search_id, ad_id) DO UPDATE SET
			   num_id = excluded.num_id, title = excluded.title, link = excluded.link, photo = excluded.photo,
			   price = excluded.price, rank = excluded.rank, last_seen = excluded.last_seen, missing = 0, gone = 0`,
		);
		await this.db.batch(
			ads.map((a) => stmt.bind(searchId, a.id, a.numId, a.title, a.link, a.photo, a.price, a.rank, now, now)),
		);
	}

	async getDetails(adId: string): Promise<Record<string, string> | null> {
		const row = await this.db.prepare("SELECT fields FROM ad_details WHERE ad_id = ?").bind(adId).first<{ fields: string }>();
		return row ? (JSON.parse(row.fields) as Record<string, string>) : null;
	}

	async saveDetails(adId: string, fields: Record<string, string>): Promise<void> {
		await this.db
			.prepare(
				`INSERT INTO ad_details (ad_id, fields, fetched_at) VALUES (?, ?, ?)
				 ON CONFLICT (ad_id) DO UPDATE SET fields = excluded.fields, fetched_at = excluded.fetched_at`,
			)
			.bind(adId, JSON.stringify(fields), Date.now())
			.run();
	}

	async setMissing(searchId: string, adId: string, missing: number): Promise<void> {
		await this.db
			.prepare("UPDATE ads SET missing = ? WHERE search_id = ? AND ad_id = ?")
			.bind(missing, searchId, adId)
			.run();
	}

	async markGone(searchId: string, adId: string, price?: number | null): Promise<void> {
		await this.db
			.prepare("UPDATE ads SET gone = 1, missing = 0, price = COALESCE(?, price) WHERE search_id = ? AND ad_id = ?")
			.bind(price ?? null, searchId, adId)
			.run();
	}

	/** Drop state for searches no longer configured, and long-gone ads. */
	async prune(activeSearchIds: string[]): Promise<void> {
		const placeholders = activeSearchIds.map(() => "?").join(",") || "''";
		await this.db.batch([
			this.db.prepare(`DELETE FROM ads WHERE search_id NOT IN (${placeholders})`).bind(...activeSearchIds),
			this.db.prepare(`DELETE FROM tracked_searches WHERE search_id NOT IN (${placeholders})`).bind(...activeSearchIds),
			this.db.prepare("DELETE FROM ads WHERE gone = 1 AND last_seen < ?").bind(Date.now() - GONE_RETENTION_MS),
			this.db.prepare("DELETE FROM ad_details WHERE fetched_at < ?").bind(Date.now() - DETAILS_RETENTION_MS),
		]);
	}
}
