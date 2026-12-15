import searchesJson from "../searches.json";
import { evaluate, failingFilter, parseNumber, resolveLabel, validateSearches, type Search } from "./filter.ts";
import { adPageFields, fetchAdDetails, type Listing } from "./listing.ts";
import { categoryUrl, scanSearch } from "./sslv.ts";
import { Store, type ActiveAd, type AdRow } from "./store.ts";
import { fmtPrice, formatPriceChange, sendListing } from "./telegram.ts";

/**
 * Free-plan Workers allow 50 outgoing requests per run. Each search costs about 4
 * (ss.lv session + filter) plus 1 per extra results page; ad page checks and
 * Telegram posts (1–2 calls each) share the rest. Work over the caps is left for
 * the next run.
 */
const MAX_PAGES_PER_SEARCH = 5;
const MAX_SENDS_PER_RUN = 10;
const MAX_AD_PAGES_PER_RUN = 6;
/** Complete scans an ad must be absent from before its ad page is checked. */
const MISSING_SCANS_BEFORE_CHECK = 2;

export interface MonitorEnv {
	DB: D1Database;
	TELEGRAM_BOT_TOKEN: string;
	TELEGRAM_CHAT_ID: string;
	/** Set only in local dev (see cloudflare.config.ts). */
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

/** Listing rebuilt from a stored row, for messages about ads no longer in the results. */
const fromRow = (row: AdRow, fields: Record<string, string> = {}): Listing => ({
	id: row.ad_id,
	numId: row.num_id,
	title: row.title,
	link: row.link,
	photo: row.photo,
	fields,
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

/** Checks filters ss.lv could not apply; may read the ad page for fields the list lacks. */
async function passesLocal(l: Listing, search: Search, skip: ReadonlySet<string>, budget: Budget): Promise<boolean | "deferred"> {
	let verdict = evaluate(l, search, false, skip);
	if (verdict !== "details") return verdict;
	if (budget.adPages >= MAX_AD_PAGES_PER_RUN) return "deferred";
	budget.adPages++;
	const details = await fetchAdDetails(l.link, l.numId);
	if (!details) return false;
	const extra = adPageFields(details);
	for (const key of Object.keys(search.filters ?? {})) {
		const label = resolveLabel(key);
		if (l.fields[label] === undefined && extra[label] !== undefined) l.fields[label] = extra[label];
	}
	verdict = evaluate(l, search, true, skip);
	return verdict === true;
}

interface Counts {
	new: number;
	changed: number;
	gone: number;
	sent: number;
	deferred: number;
	failed: number;
}

async function runSearch(search: Search, store: Store, env: MonitorEnv, budget: Budget): Promise<string> {
	const scan = await scanSearch(search, MAX_PAGES_PER_SEARCH);
	const skip = scan.siteFilter.handled;

	const matching: Listing[] = [];
	const nonMatching = new Map<string, Listing>();
	const undecided = new Set<string>();
	for (const l of scan.listings) {
		const r = await passesLocal(l, search, skip, budget);
		if (r === true) matching.push(l);
		else if (r === "deferred") undecided.add(l.id);
		else nonMatching.set(l.id, l);
	}
	const scanInfo = `${scan.listings.length} results${scan.complete ? "" : " (incomplete)"}, ${matching.length} matching`;

	// A new search, or changed filters: remember the current matches without posting.
	const config = JSON.stringify({
		url: categoryUrl(search.url),
		filters: search.filters ?? {},
		include: search.include ?? [],
		exclude: search.exclude ?? [],
	});
	if ((await store.searchConfig(search.id)) !== config) {
		await store.baseline(search.id, config, matching.map(toActive));
		return `${scanInfo}; baseline saved, nothing posted`;
	}

	const known = await store.loadAds(search.id);
	const counts: Counts = { new: 0, changed: 0, gone: 0, sent: 0, deferred: 0, failed: 0 };
	const send = async (listing: Listing, headlines: string[], onSent: () => Promise<void>) => {
		if (budget.sends >= MAX_SENDS_PER_RUN) {
			counts.deferred++; // state untouched, so it is detected again next run
			return;
		}
		budget.sends++;
		try {
			await sendListing(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, listing, search.id, headlines);
			await onSent();
			counts.sent++;
		} catch (err) {
			counts.failed++;
			console.error(`[${search.id}] ${listing.id}: ${(err as Error).message}`);
		}
	};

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
		else quiet.push(active);
	});
	await store.saveActive(search.id, quiet);
	// Page order is newest first; post oldest first so the channel reads in order.
	for (const e of events.reverse()) {
		await send(e.listing, e.headlines, () => store.saveActive(search.id, [e.active]));
	}

	// ── Ads that left the results (only judged on a complete scan) ──
	if (scan.complete) {
		const present = new Set(matching.map((l) => l.id));
		for (const row of known.values()) {
			if (row.gone || present.has(row.ad_id) || undecided.has(row.ad_id)) continue;

			const stillListed = nonMatching.get(row.ad_id);
			if (stillListed) {
				const reason = failingFilter(stillListed.fields, search) ?? "filters";
				counts.gone++;
				await send(stillListed, [`🚫 No longer matches: ${reason}`], () =>
					store.markGone(search.id, row.ad_id, priceOf(stillListed)),
				);
				continue;
			}

			const missing = row.missing + 1;
			if (missing < MISSING_SCANS_BEFORE_CHECK || budget.adPages >= MAX_AD_PAGES_PER_RUN) {
				await store.setMissing(search.id, row.ad_id, missing);
				continue;
			}
			budget.adPages++;
			const details = await fetchAdDetails(row.link, row.num_id);
			if (details === null) {
				counts.gone++;
				const last = row.price !== null ? ` (last price ${fmtPrice(row.price)})` : "";
				await send(fromRow(row), [`❌ Removed or sold${last}`], () => store.markGone(search.id, row.ad_id));
				continue;
			}
			const fields = adPageFields(details);
			const reason = failingFilter(fields, search);
			if (reason) {
				counts.gone++;
				await send(fromRow(row, details.Cena ? { Cena: details.Cena } : {}), [`🚫 No longer matches: ${reason}`], () =>
					store.markGone(search.id, row.ad_id, parseNumber(details.Cena)),
				);
			} else {
				// Live and, as far as its page shows, still matching: most likely a glitch
				// in the results. Drop it quietly; if it returns it is posted as matching again.
				console.warn(`[${search.id}] ${row.ad_id} left the results but its page still matches; dropped quietly`);
				await store.markGone(search.id, row.ad_id);
			}
		}
	}

	return `${scanInfo}; ${counts.new} new, ${counts.changed} changed, ${counts.gone} gone, ${counts.sent} sent` +
		(counts.deferred ? `, ${counts.deferred} deferred` : "") +
		(counts.failed ? `, ${counts.failed} failed` : "") +
		` (${scan.requests} ss.lv requests)`;
}

export async function runAll(env: MonitorEnv): Promise<void> {
	if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) {
		throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID secrets must be set");
	}
	const searches = validateSearches(searchesJson);
	const store = new Store(env.DB);
	await store.init();

	const budget: Budget = { sends: 0, adPages: 0 };
	let failures = 0;
	for (const search of searches) {
		try {
			console.log(`[${search.id}] ${await runSearch(search, store, env, budget)}`);
		} catch (err) {
			// Nothing was changed for this search; it is retried next run.
			failures++;
			console.error(`[${search.id}] ${(err as Error).message}`);
		}
	}
	await store.prune(searches.map((s) => s.id));
	if (failures === searches.length && searches.length > 0) {
		throw new Error(`all ${failures} searches failed`);
	}
}

export default {
	async scheduled(_controller, env) {
		// Awaited (not waitUntil) so a failed run shows as a failed invocation in logs.
		await runAll(env);
	},
	async fetch(request, env) {
		if (env.DEV_TRIGGER && new URL(request.url).pathname === "/__scheduled") {
			await runAll(env);
			return new Response("ran\n");
		}
		return new Response("Not found", { status: 404, headers: { "X-Robots-Tag": "noindex" } });
	},
} satisfies ExportedHandler<MonitorEnv>;
