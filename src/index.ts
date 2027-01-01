import searchesJson from "../searches.json";
import { evaluate, hasKeywords, parseNumber, resolveLabel, validateSearches, type Search } from "./filter.ts";
import { AD_TEXT, adPageFields, fetchAdDetails, type Listing } from "./listing.ts";
import { handleUpdate, type Update } from "./bot.ts";
import { isFromTelegram, setupPage, WEBHOOK_PATH } from "./setup.ts";
import { categoryUrl, scanSearch } from "./sslv.ts";
import { isUnchanged, PENDING, Store, type ActiveAd, type DueSearch } from "./store.ts";
import { formatPriceChange, sendListing } from "./telegram.ts";

/**
 * Free-plan Workers allow 50 outgoing requests per run. Each search costs about 4
 * (ss.lv session + filter) plus 1 per extra results page; ad page reads (for
 * keywords, and filters neither the list nor ss.lv's form can check) and Telegram posts (1–2
 * calls each) share the rest. Work over the caps is left for the next run.
 */
const MAX_PAGES_PER_SEARCH = 5;
const MAX_SENDS_PER_RUN = 10;
const MAX_AD_PAGES_PER_RUN = 6;
/** Searches scanned per run (longest-waiting first), to stay within the free plan's CPU time and requests. */
const SEARCHES_PER_RUN = 2;
/** Complete scans an ad must be absent from before it counts as gone. */
const MISSING_SCANS_BEFORE_GONE = 2;

export interface MonitorEnv {
	DB: D1Database;
	TELEGRAM_BOT_TOKEN: string;
	/** Where alerts go. If unset, they go to the owner's chat with the bot. */
	TELEGRAM_CHAT_ID?: string;
	/** Set only in local dev (see cloudflare.config.ts). */
	DEV_TRIGGER?: string;
}

interface Budget {
	sends: number;
	adPages: number;
	/** What adPages may reach during the current search, so one search can't use up another's share. */
	adPagesLimit: number;
}

export const priceOf = (l: Listing): number | null => parseNumber(l.fields.Cena);

const toActive = (l: Listing, rank: number): ActiveAd => ({
	id: l.id,
	numId: l.numId,
	title: l.title,
	link: l.link,
	photo: l.photo,
	price: priceOf(l),
	rank,
});

/**
 * Indexes of ads that moved above an ad that was above them in the previous scan:
 * the list is sorted by date, so that means the ad was renewed.
 */
export function renewedIndexes(prevRanks: (number | null)[]): Set<number> {
	const out = new Set<number>();
	let minAfter = Infinity;
	for (let i = prevRanks.length - 1; i >= 0; i--) {
		const r = prevRanks[i];
		if (r === null) continue;
		if (r > minAfter) out.add(i);
		minAfter = Math.min(minAfter, r);
	}
	return out;
}

/**
 * Checks keywords, and filters ss.lv did not apply. What the list lacks comes from the
 * ad page, read once per ad and cached.
 */
async function passesLocal(
	l: Listing,
	search: Search,
	skip: ReadonlySet<string>,
	store: Store,
	cached: Map<string, Record<string, string> | null>,
	budget: Budget,
): Promise<boolean | "deferred"> {
	let verdict = evaluate(l, search, false, skip);
	if (verdict !== "details") return verdict;
	let details = cached.get(l.id);
	// Pages cached by an earlier version lack the ad text.
	if (details === undefined || (details && hasKeywords(search) && details[AD_TEXT] === undefined)) {
		if (budget.adPages >= budget.adPagesLimit) return "deferred";
		budget.adPages++;
		try {
			const fetched = await fetchAdDetails(l.link, l.numId);
			details = fetched && adPageFields(fetched);
		} catch (err) {
			// One bad page shouldn't stop the whole search; it is tried again next turn.
			console.warn(`[${search.id}] ${l.id}: ${(err as Error).message}`);
			return "deferred";
		}
		await store.saveDetails(l.id, details);
	}
	if (!details) return false;
	l.pageText = Object.values(details).join(" ");
	for (const key of Object.keys(search.filters ?? {})) {
		const label = resolveLabel(key);
		if (l.fields[label] === undefined && details[label] !== undefined) l.fields[label] = details[label];
	}
	verdict = evaluate(l, search, true, skip);
	return verdict === true;
}

interface Counts {
	new: number;
	changed: number;
	left: number;
	sent: number;
	deferred: number;
	failed: number;
}

interface SearchResult {
	/** Full log line. */
	log: string;
	/** Short version shown by the bot's /list. */
	short: string;
}

async function runSearch({ search, state, ads: known, siteFilter }: DueSearch, store: Store, token: string, chatId: string, budget: Budget): Promise<SearchResult> {
	const config = JSON.stringify({
		url: categoryUrl(search.url),
		filters: search.filters ?? {},
		include: search.include ?? [],
		exclude: search.exclude ?? [],
		// Keywords used to be checked against the title and list fields only. The changed config
		// gives searches that have them a quiet new baseline instead of a burst of old ads.
		...(hasKeywords(search) && { keywordsIn: "full text" }),
	});
	const scan = await scanSearch(search, MAX_PAGES_PER_SEARCH, siteFilter?.config === config ? siteFilter.filter : undefined);
	if (scan.formRead) await store.saveSiteFilter(search.id, config, scan.siteFilter);
	const skip = scan.siteFilter.handled;

	const matching: Listing[] = [];
	const nonMatching = new Set<string>();
	const undecided = new Set<string>();
	const needDetails = scan.listings.filter((l) => evaluate(l, search, false, skip) === "details");
	const cached = await store.loadDetails(needDetails.map((l) => l.id));
	for (const l of scan.listings) {
		const r = await passesLocal(l, search, skip, store, cached, budget);
		if (r === true) matching.push(l);
		else if (r === "deferred") undecided.add(l.id);
		else nonMatching.add(l.id);
	}
	const scanInfo =
		(scan.fallback ? `FALLBACK (${scan.fallback}), newest category pages: ` : "") +
		`${scan.listings.length} results${scan.complete ? "" : " (incomplete)"}, ${matching.length} matching` +
		(undecided.size ? `, ${undecided.size} undecided` : "");

	const short = `${matching.length} ads match${scan.fallback ? " (newest pages only)" : ""}${undecided.size ? `, ${undecided.size} still to be read` : ""}`;
	const pending = scan.listings.flatMap((l, i) => (undecided.has(l.id) ? [toActive(l, i)] : []));

	// A new search, or changed filters: remember the current matches without posting.
	if (state?.config !== config) {
		// New search or changed filters. A fallback scan only sees the newest pages, so
		// its baseline is partial and gets completed by the first full scan.
		await store.baseline(search.id, config, matching.map(toActive), Boolean(scan.fallback), pending);
		return { log: `${scanInfo}; ${scan.fallback ? "partial " : ""}baseline saved, nothing posted`, short };
	}
	if (state.partial && !scan.fallback) {
		// First full scan after a partial baseline: older matches seen now for the first
		// time aren't new, so take a complete baseline quietly.
		await store.baseline(search.id, config, matching.map(toActive), false, pending);
		return { log: `${scanInfo}; baseline completed, nothing posted`, short };
	}

	const counts: Counts = { new: 0, changed: 0, left: 0, sent: 0, deferred: 0, failed: 0 };

	// ── Ads in the results ──
	const prevRanks = matching.map((l) => {
		const k = known.get(l.id);
		return k && !k.gone ? k.rank : null;
	});
	const renewed = renewedIndexes(prevRanks);
	const quiet: ActiveAd[] = [];
	const events: { listing: Listing; headlines: string[]; active: ActiveAd }[] = [];
	matching.forEach((l, i) => {
		const k = known.get(l.id);
		const active = toActive(l, i);
		const price = active.price;
		const priceLine =
			k && k.price !== null && price !== null && price !== k.price ? formatPriceChange({ from: k.price, to: price }) : null;
		const headlines: string[] = [];
		if (k?.gone === PENDING) {
			// Was already listed at the baseline; its page has only now been read.
		} else if (!k) {
			headlines.push("🆕 New listing");
			counts.new++;
		} else if (k.gone) {
			headlines.push("🔁 Matches your filters again");
			if (priceLine) headlines.push(priceLine);
			counts.changed++;
		} else {
			if (renewed.has(i)) headlines.push("🔄 Renewed");
			if (priceLine) headlines.push(priceLine);
			if (headlines.length) counts.changed++;
		}
		if (headlines.length) events.push({ listing: l, headlines, active });
		else if (!k || !isUnchanged(k, active)) quiet.push(active);
	});
	await store.saveActive(search.id, quiet);
	const listed = new Set(scan.listings.map((l) => l.id));
	const settled = [...known.values()].filter(
		(k) => k.gone === PENDING && (nonMatching.has(k.ad_id) || (scan.complete && !listed.has(k.ad_id))),
	);
	await store.forget(search.id, settled.map((k) => k.ad_id));

	// Page order is newest first; post oldest first so the channel reads in order.
	for (const e of events.reverse()) {
		if (budget.sends >= MAX_SENDS_PER_RUN) {
			counts.deferred++; // state untouched, so it is detected again next run
			continue;
		}
		budget.sends++;
		try {
			await sendListing(token, chatId, e.listing, search.id, e.headlines);
			await store.saveActive(search.id, [e.active]);
			counts.sent++;
		} catch (err) {
			counts.failed++;
			console.error(`[${search.id}] ${e.listing.id}: ${(err as Error).message}`);
		}
	}

	// ── Ads that left the results: tracked quietly (no post), so a later return is
	// reported as "matches again". Only judged on a complete scan. ──
	if (scan.complete) {
		const present = new Set(matching.map((l) => l.id));
		const missingOnce: string[] = [];
		const gone: string[] = [];
		for (const row of known.values()) {
			if (row.gone || present.has(row.ad_id) || undecided.has(row.ad_id)) continue;
			// Still listed but now failing a filter checked here: definite.
			// Absent from the results: wait for a second scan, so a one-off glitch
			// isn't later reported as "matches again".
			const missing = nonMatching.has(row.ad_id) ? MISSING_SCANS_BEFORE_GONE : row.missing + 1;
			(missing < MISSING_SCANS_BEFORE_GONE ? missingOnce : gone).push(row.ad_id);
		}
		await store.setMissing(search.id, missingOnce, 1);
		await store.markGone(search.id, gone);
		counts.left = gone.length;
	}

	const log =
		`${scanInfo}; ${counts.new} new, ${counts.changed} changed, ${counts.sent} sent, ${counts.left} left quietly` +
		(counts.deferred ? `, ${counts.deferred} deferred` : "") +
		(counts.failed ? `, ${counts.failed} failed` : "") +
		` (${scan.requests} ss.lv requests)`;
	return { log, short: short + (counts.failed ? `, ${counts.failed} alerts failed to send` : "") };
}

/** Run a first read on the database; on a new one, create the tables and import searches.json. */
function openWith<T>(store: Store, read: () => Promise<T>): Promise<T> {
	return store.withSchema(read, () => validateSearches(searchesJson));
}

async function openStore(env: MonitorEnv): Promise<Store> {
	const store = new Store(env.DB);
	await openWith(store, () => store.settings());
	return store;
}

export async function runAll(env: MonitorEnv): Promise<void> {
	if (!env.TELEGRAM_BOT_TOKEN) throw new Error("the TELEGRAM_BOT_TOKEN secret must be set");
	const store = new Store(env.DB);
	const { settings, due } = await openWith(store, () => store.loadRun(SEARCHES_PER_RUN));
	const chatId = env.TELEGRAM_CHAT_ID || settings.get("owner");
	if (!chatId) {
		console.log("Not set up yet: open this Worker's address in a browser to connect the bot");
		return;
	}

	const scans: Parameters<Store["recordScans"]>[0] = [];
	const budget: Budget = { sends: 0, adPages: 0, adPagesLimit: 0 };
	let failures = 0;
	for (const [i, item] of due.entries()) {
		const { num, search } = item;
		budget.adPagesLimit = budget.adPages + Math.ceil((MAX_AD_PAGES_PER_RUN - budget.adPages) / (due.length - i));
		let ok = true;
		let short: string;
		try {
			const result = await runSearch(item, store, env.TELEGRAM_BOT_TOKEN, chatId, budget);
			console.log(`[${search.id}] ${result.log}`);
			short = result.short;
		} catch (err) {
			// Retried on this search's next turn.
			failures++;
			ok = false;
			short = (err as Error).message;
			console.error(`[${search.id}] ${short}`);
		}
		scans.push({ num, at: Date.now(), ok, result: short });
	}
	await store.recordScans(scans).catch((err: Error) => console.error(`saving the scan times: ${err.message}`));
	// Only housekeeping: the next run does it again.
	await store.prune(settings).catch((err: Error) => console.error(`cleanup: ${err.message}`));
	if (failures === due.length && due.length > 0) {
		throw new Error(`all ${failures} searches failed`);
	}
}

/** Telegram calls this for every message and button tap. */
async function webhook(request: Request, env: MonitorEnv): Promise<Response> {
	if (!(await isFromTelegram(request, env.TELEGRAM_BOT_TOKEN))) return new Response("Forbidden", { status: 403 });
	try {
		const update = (await request.json()) as Update;
		await handleUpdate(update, await openStore(env), env.TELEGRAM_BOT_TOKEN, Boolean(env.TELEGRAM_CHAT_ID));
	} catch (err) {
		// Still answer 200: otherwise Telegram keeps resending the same update.
		console.error(`bot: ${(err as Error).message}`);
	}
	return new Response("ok");
}

export default {
	async scheduled(_controller, env) {
		// Awaited (not waitUntil) so a failed run shows as a failed invocation in logs.
		await runAll(env);
	},
	async fetch(request, env) {
		const url = new URL(request.url);
		if (env.DEV_TRIGGER && url.pathname === "/__scheduled") {
			await runAll(env);
			return new Response("ran\n");
		}
		if (url.pathname === WEBHOOK_PATH && request.method === "POST") return webhook(request, env);
		if (url.pathname === "/" && request.method === "GET") {
			return setupPage(url.origin, env.TELEGRAM_BOT_TOKEN, () => openStore(env));
		}
		return new Response("Not found", { status: 404, headers: { "X-Robots-Tag": "noindex" } });
	},
} satisfies ExportedHandler<MonitorEnv>;
