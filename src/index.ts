import searchesJson from "../searches.json";
import { evaluate, filterLabels, parseNumber, validateSearches, type Search } from "./filter.ts";
import { fetchAdDetails, fetchFeed, type Listing } from "./rss.ts";
import { Store } from "./store.ts";
import { sendListing, type PriceChange } from "./telegram.ts";

/**
 * Free-plan Workers allow 50 outgoing requests per run. Each search costs one
 * RSS fetch, each ad page read (only for filters on ad-page fields) one, and
 * each notification one or two Telegram calls. Work over these caps stays
 * unseen and is picked up on the next run.
 */
const MAX_SENDS_PER_RUN = 15;
const MAX_AD_PAGES_PER_RUN = 10;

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

type Outcome = "sent" | "filtered" | "deferred" | "failed";

export function priceOf(listing: Listing): number | null {
	return parseNumber(listing.fields.Cena);
}

async function handleListing(
	listing: Listing,
	change: PriceChange | undefined,
	search: Search,
	store: Store,
	env: MonitorEnv,
	budget: Budget,
): Promise<Outcome> {
	const entry = { id: listing.id, price: priceOf(listing) };
	let verdict = evaluate(listing, search);

	if (verdict === "details") {
		if (budget.adPages >= MAX_AD_PAGES_PER_RUN) return "deferred";
		budget.adPages++;
		const details = await fetchAdDetails(listing.link);
		if (details === null) verdict = false; // ad already removed
		else {
			// Add only the filtered fields, so captions stay short.
			for (const label of filterLabels(search)) {
				if (!(label in listing.fields) && details[label] !== undefined) listing.fields[label] = details[label];
			}
			verdict = evaluate(listing, search, true);
		}
	}

	if (verdict !== true) {
		await store.remember(search.id, [entry]);
		return "filtered";
	}
	if (budget.sends >= MAX_SENDS_PER_RUN) return "deferred";
	budget.sends++;
	await sendListing(env.TELEGRAM_BOT_TOKEN, env.TELEGRAM_CHAT_ID, listing, search.id, change);
	await store.remember(search.id, [entry]);
	return "sent";
}

async function runSearch(search: Search, store: Store, env: MonitorEnv, budget: Budget): Promise<string> {
	const listings = await fetchFeed(search.url);
	const entries = listings.map((l) => ({ id: l.id, price: priceOf(l) }));

	if (!(await store.isInitialized(search.id))) {
		// First run: remember what is already listed, notify nothing.
		await store.remember(search.id, entries);
		await store.markInitialized(search.id);
		return `seeded ${entries.length} existing ads`;
	}

	const known = await store.knownPrices(search.id, entries.map((e) => e.id));
	const work: { listing: Listing; change?: PriceChange }[] = [];
	const backfill: typeof entries = [];
	// Feed is newest first; handle oldest first so the channel reads in order.
	for (const listing of [...listings].reverse()) {
		const price = priceOf(listing);
		if (!known.has(listing.id)) {
			work.push({ listing });
			continue;
		}
		const old = known.get(listing.id) ?? null;
		if (old === null) {
			// Seen before price tracking existed: store the price, nothing to compare yet.
			if (price !== null) backfill.push({ id: listing.id, price });
		} else if (price !== null && price !== old) {
			work.push({ listing, change: { from: old, to: price } });
		}
	}
	await store.remember(search.id, backfill);

	const counts: Record<Outcome, number> = { sent: 0, filtered: 0, deferred: 0, failed: 0 };
	for (const { listing, change } of work) {
		try {
			counts[await handleListing(listing, change, search, store, env, budget)]++;
		} catch (err) {
			// Not recorded, so it is retried on the next run.
			counts.failed++;
			console.error(`[${search.id}] ${listing.id}: ${(err as Error).message}`);
		}
	}
	const changed = work.filter((w) => w.change).length;
	return `${listings.length} in feed, ${work.length - changed} new, ${changed} price changes, ` +
		`${counts.sent} sent, ${counts.filtered} filtered out` +
		(counts.deferred ? `, ${counts.deferred} deferred` : "") +
		(counts.failed ? `, ${counts.failed} failed` : "");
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
			failures++;
			console.error(`[${search.id}] ${(err as Error).message}`);
		}
	}
	await store.prune();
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
