import type { Listing } from "./listing.ts";

export interface Range {
	min?: number;
	max?: number;
}

/** A numeric range, or text that the value must contain (case-insensitive). */
export type FieldFilter = Range | string;

export interface Search {
	/** Stable identifier; changing it makes the search start fresh. */
	id: string;
	/** ss.lv category URL (the page you see in the browser). */
	url: string;
	/**
	 * Filters keyed by field label as ss.lv shows it, e.g. "Ist.", "Cena", "Gads"
	 * (list columns) or "Motors", "Ātrumkārba" (ad page only; fetched when needed).
	 */
	filters?: Record<string, FieldFilter>;
	/** Every keyword must appear in the title or fields (case-insensitive). */
	include?: string[];
	/** None of these keywords may appear in the title or fields (case-insensitive). */
	exclude?: string[];
}

/** Search-form labels that the ad page shows under a different name. */
const LABEL_ALIASES: Record<string, string> = {
	Dzinējs: "Motors",
};

export function resolveLabel(label: string): string {
	return LABEL_ALIASES[label] ?? label;
}

/** First number in a value: "48,000 €" → 48000, "2/4" → 2, "2.0D" → 2, "285 tūkst." → 285. */
export function parseNumber(value: string | undefined): number | null {
	if (!value) return null;
	const m = value.match(/\d[\d\s,]*(?:\.\d+)?/);
	if (!m) return null;
	const n = Number(m[0].replace(/[\s,]/g, ""));
	return Number.isFinite(n) ? n : null;
}

export function fieldPasses(value: string, filter: FieldFilter): boolean {
	if (typeof filter === "string") return value.toLowerCase().includes(filter.toLowerCase());
	const n = parseNumber(value);
	if (n === null) return false;
	if (filter.min !== undefined && n < filter.min) return false;
	if (filter.max !== undefined && n > filter.max) return false;
	return true;
}

export function describeFilter(filter: FieldFilter): string {
	if (typeof filter === "string") return `wanted "${filter}"`;
	if (filter.min !== undefined && filter.max !== undefined) return `wanted ${filter.min}–${filter.max}`;
	return filter.min !== undefined ? `min ${filter.min}` : `max ${filter.max}`;
}

/**
 * The first filter that the given fields clearly fail, as "Cena 14,500 € (max 12000)",
 * or null if none of the fields that are present fails.
 */
export function failingFilter(fields: Record<string, string>, search: Search): string | null {
	for (const [label, filter] of Object.entries(search.filters ?? {})) {
		const value = fields[resolveLabel(label)] ?? fields[label];
		if (value !== undefined && !fieldPasses(value, filter)) return `${label} ${value} (${describeFilter(filter)})`;
	}
	return null;
}

function haystack(l: Listing): string {
	return [l.title, ...Object.values(l.fields)].join(" ").toLowerCase();
}

/** Labels (after aliasing) that the search filters on. */
export function filterLabels(search: Search): string[] {
	return Object.keys(search.filters ?? {}).map(resolveLabel);
}

/**
 * true / false, or "details" when every field the listing has passes but some
 * filtered field is missing and the ad page has not been read yet.
 */
export function evaluate(
	listing: Listing,
	search: Search,
	detailsLoaded = false,
	/** Filter keys already enforced by ss.lv's own filter. */
	skip: ReadonlySet<string> = new Set(),
): boolean | "details" {
	const text = haystack(listing);
	for (const kw of search.include ?? []) if (!text.includes(kw.toLowerCase())) return false;
	for (const kw of search.exclude ?? []) if (text.includes(kw.toLowerCase())) return false;

	let missing = false;
	for (const [label, filter] of Object.entries(search.filters ?? {})) {
		if (skip.has(label)) continue;
		const value = listing.fields[resolveLabel(label)];
		if (value === undefined) {
			missing = true;
			continue;
		}
		if (!fieldPasses(value, filter)) return false;
	}
	if (missing) return detailsLoaded ? false : "details";
	return true;
}

/** Feed-only check (no ad page). Missing fields count as a failure. */
export function matches(listing: Listing, search: Search): boolean {
	return evaluate(listing, search, true) === true;
}

export function validateSearches(input: unknown): Search[] {
	if (!Array.isArray(input)) throw new Error("searches.json must be an array");
	const ids = new Set<string>();
	return input.map((s, i) => {
		if (!s || typeof s.id !== "string" || !s.id) throw new Error(`search #${i}: missing "id"`);
		if (ids.has(s.id)) throw new Error(`search "${s.id}": duplicate id`);
		ids.add(s.id);
		if (typeof s.url !== "string") throw new Error(`search "${s.id}": missing "url"`);
		const u = new URL(s.url);
		if (!/(^|\.)ss\.(lv|com)$/.test(u.hostname)) throw new Error(`search "${s.id}": url must be on ss.lv`);
		for (const [label, f] of Object.entries(s.filters ?? {})) {
			const ok =
				(typeof f === "string" && f.length > 0) ||
				(f !== null &&
					typeof f === "object" &&
					Object.keys(f).every((k) => (k === "min" || k === "max") && typeof (f as Record<string, unknown>)[k] === "number"));
			if (!ok) throw new Error(`search "${s.id}": filter "${label}" must be text or { "min": n, "max": n }`);
		}
		return s as Search;
	});
}
