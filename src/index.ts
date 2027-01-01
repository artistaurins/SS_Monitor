import searchesJson from "../searches.json";
import { evaluate, parseNumber, resolveLabel, validateSearches, type Search } from "./filter.ts";
import { adPageFields, fetchAdDetails, type Listing } from "./listing.ts";
import { handleUpdate, replyDatabaseDown, type Update } from "./bot.ts";
import { isFromTelegram, setupPage, WEBHOOK_PATH } from "./setup.ts";
import { categoryUrl, scanSearch } from "./sslv.ts";
import { isUnchanged, Store, troubleKey, type ActiveAd, type DueSearch, type ScanRecord, type Trouble } from "./store.ts";
import { call, escapeHtml, formatPriceChange, sendListing } from "./telegram.ts";

/**
 * Free-plan Workers allow 50 outgoing requests per run. Each search costs about 3
 * (ss.lv session + filter) plus 1 per extra results page; ad page reads (only for
 * filters neither the list nor ss.lv's form can check) and Telegram posts (1–2
 * calls each) share the rest. Work over the caps is left for the next run.
 */
const MAX_PAGES_PER_SEARCH = 5;
const MAX_SENDS_PER_RUN = 10;
const MAX_AD_PAGES_PER_RUN = 6;
/** Searches scanned per run (longest-waiting first): more would exceed the free plan's 10 ms of CPU time. */
const SEARCHES_PER_RUN = 1;
/** Complete scans an ad must be absent from before it counts as gone. */
const MISSING_SCANS_BEFORE_GONE = 2;
/**
 * When most ads vanish at once, ss.lv probably showed a broken page. Believing it would
 * report every ad as "matches again" afterwards, so wait much longer (about 2 hours
 * with 2 searches).
 */
const MASS_LOSS_MIN_ADS = 5;
const MASS_LOSS_SCANS_BEFORE_GONE = 20;
/** Checks in a row that must go wrong before the owner is told. */
const TROUBLE_CHECKS_BEFORE_TELLING = 3;

export interface MonitorEnv {
	DB: D1Database;
	TELEGRAM_BOT_TOKEN: string;
	/** Where alerts go. If unset, they go to the owner's chat with the bot. */
	TELEGRAM_CHAT_ID?: string;
	/** Set only in local dev (see the dev script in package.json). */
	DEV_TRIGGER?: string;
}

interface Budget {
	sends: number;
	adPages: number;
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
 * Checks filters ss.lv did not apply. Fields the list lacks come from the ad page,
 * read once per ad and cached.
 */
async function passesLocal(
	l: Listing,
	search: Search,
	skip: ReadonlySet<string>,
	store: Store,
	cached: Map<string, Record<string, string>>,
	budget: Budget,
): Promise<boolean | "deferred"> {
	let verdict = evaluate(l, search, false, skip);
	if (verdict !== "details") return verdict;
	let details = cached.get(l.id);
	if (!details) {
		if (budget.adPages >= MAX_AD_PAGES_PER_RUN) return "deferred";
		budget.adPages++;
		const fetched = await fetchAdDetails(l.link, l.numId);
		if (!fetched) return false;
		details = adPageFields(fetched);
		await store.saveDetails(l.id, details);
	}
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
	/** Set when the check worked but no alert could be delivered. */
	undelivered?: string;
}

async function runSearch({ search, state, ads: known, siteFilter }: DueSearch, store: Store, token: string, chatId: string, budget: Budget): Promise<SearchResult> {
	const config = JSON.stringify({
		url: categoryUrl(search.url),
		filters: search.filters ?? {},
		include: search.include ?? [],
		exclude: search.exclude ?? [],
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

	const short = `${matching.length} ads match${scan.fallback ? " (newest pages only)" : ""}`;

	// A new search, or changed filters: remember the current matches without posting.
	if (state?.config !== config) {
		// New search or changed filters. A fallback scan only sees the newest pages, so
		// its baseline is partial and gets completed by the first full scan.
		await store.baseline(search.id, config, matching.map(toActive), Boolean(scan.fallback));
		return { log: `${scanInfo}; ${scan.fallback ? "partial " : ""}baseline saved, nothing posted`, short };
	}
	if (state.partial && !scan.fallback) {
		// First full scan after a partial baseline: older matches seen now for the first
		// time aren't new, so take a complete baseline quietly.
		await store.baseline(search.id, config, matching.map(toActive), false);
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
		if (!k) {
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

	// Page order is newest first; post oldest first so the channel reads in order.
	let sendError = "";
	for (const e of events.reverse()) {
		if (budget.sends >= MAX_SENDS_PER_RUN) {
			counts.deferred++; // state untouched, so it is detected again next run
			continue;
		}
		budget.sends++;
		try {
			await sendListing(token, chatId, e.listing, search.id, e.headlines);
		} catch (err) {
			counts.failed++;
			sendError = (err as Error).message;
			console.error(`[${search.id}] ${e.listing.id}: ${sendError}`);
			continue;
		}
		// If this fails, stop: each further alert would also be sent again next time.
		await store.saveSent(search.id, e.active);
		counts.sent++;
	}

	// ── Ads that left the results: tracked quietly (no post), so a later return is
	// reported as "matches again". Only judged on a complete scan. ──
	if (scan.complete) {
		const present = new Set(matching.map((l) => l.id));
		const active = [...known.values()].filter((row) => !row.gone);
		const lost = active.filter((row) => !present.has(row.ad_id) && !undecided.has(row.ad_id));
		const massLoss = lost.length >= MASS_LOSS_MIN_ADS && lost.length * 2 > active.length;
		const scansNeeded = massLoss ? MASS_LOSS_SCANS_BEFORE_GONE : MISSING_SCANS_BEFORE_GONE;
		const missing = new Map<string, number>();
		const gone: string[] = [];
		for (const row of lost) {
			// Still listed but now failing a filter checked here: definite.
			// Absent from the results: wait for a second scan, so a one-off glitch
			// isn't later reported as "matches again".
			const scans = row.missing + 1;
			if (scans >= scansNeeded || (nonMatching.has(row.ad_id) && !massLoss)) gone.push(row.ad_id);
			else missing.set(row.ad_id, scans);
		}
		if (massLoss && missing.size) console.warn(`[${search.id}] ${lost.length} of ${active.length} ads vanished at once; waiting before believing it`);
		await store.setMissing(search.id, missing);
		await store.markGone(search.id, gone);
		counts.left = gone.length;
	}

	const log =
		`${scanInfo}; ${counts.new} new, ${counts.changed} changed, ${counts.sent} sent, ${counts.left} left quietly` +
		(counts.deferred ? `, ${counts.deferred} deferred` : "") +
		(counts.failed ? `, ${counts.failed} failed` : "") +
		` (${scan.requests} ss.lv requests)`;
	return {
		log,
		short: short + (counts.failed ? `, ${counts.failed} alerts failed to send` : ""),
		...(counts.failed && !counts.sent && { undelivered: `Alerts can't be delivered. ${sendError}` }),
	};
}

/**
 * Keeps count of checks that went wrong in a row; tells the owner once when it's more
 * than a hiccup, and once when it's over. Without this, silence looks like "no new ads".
 */
async function trackTrouble(
	search: Search,
	before: Trouble | undefined,
	problem: string | undefined,
	tell: (html: string) => Promise<boolean>,
): Promise<Trouble | null | undefined> {
	const name = `<b>${escapeHtml(search.id)}</b>`;
	if (!problem) {
		if (!before) return undefined;
		if (before.told && !(await tell(`✅ ${name} is working again.`))) return before;
		return null;
	}
	const checks = (before?.checks ?? 0) + 1;
	let told = before?.told ?? false;
	if (!told && checks >= TROUBLE_CHECKS_BEFORE_TELLING) {
		told = await tell(
			`⚠️ ${name} hasn't worked for ${checks} checks in a row, so you may be missing alerts.\n\n${escapeHtml(problem.slice(0, 500))}\n\nI'll keep trying and tell you when it works again.`,
		);
	}
	// Once told, there is nothing more to count.
	return before?.told ? undefined : { checks, told };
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

	// Problems go to the owner's own chat: the alert channel may be what's broken.
	const tell = async (text: string): Promise<boolean> => {
		const r = await call(env.TELEGRAM_BOT_TOKEN, "sendMessage", { chat_id: settings.get("owner") ?? chatId, text, parse_mode: "HTML" }).catch(
			(err: Error) => ({ ok: false, description: err.message }),
		);
		if (!r.ok) console.error(`telling the owner: ${r.description}`);
		return r.ok;
	};

	const scans: ScanRecord[] = [];
	const budget: Budget = { sends: 0, adPages: 0 };
	let failures = 0;
	for (const item of due) {
		const { num, search } = item;
		let ok = true;
		let short: string;
		let problem: string | undefined;
		try {
			const result = await runSearch(item, store, env.TELEGRAM_BOT_TOKEN, chatId, budget);
			console.log(`[${search.id}] ${result.log}`);
			short = result.short;
			problem = result.undelivered;
			if (problem) ok = false;
		} catch (err) {
			// Retried on this search's next turn.
			failures++;
			ok = false;
			short = problem = (err as Error).message;
			console.error(`[${search.id}] ${short}`);
		}
		const before = settings.get(troubleKey(num));
		const trouble = await trackTrouble(search, before ? (JSON.parse(before) as Trouble) : undefined, problem, tell);
		scans.push({ num, at: Date.now(), ok, result: short, trouble });
	}
	await store.recordScans(scans).catch((err: Error) => console.error(`saving the scan times: ${err.message}`));
	// Only housekeeping: the next run does it again.
	await store.prune(settings).catch((err: Error) => console.error(`cleanup: ${err.message}`));
	if (failures === due.length && due.length > 0) {
		throw new Error("no search could be checked in this run");
	}
}

/** Telegram calls this for every message and button tap. */
async function webhook(request: Request, env: MonitorEnv): Promise<Response> {
	if (!(await isFromTelegram(request, env.TELEGRAM_BOT_TOKEN))) return new Response("Forbidden", { status: 403 });
	// Always answer 200: otherwise Telegram keeps resending the same update.
	const logError = (err: Error) => console.error(`bot: ${err.message}`);
	const update = (await request.json()) as Update;
	try {
		await handleUpdate(update, await openStore(env), env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID);
	} catch (err) {
		logError(err as Error);
		await replyDatabaseDown(update, env.TELEGRAM_BOT_TOKEN).catch(logError);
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
