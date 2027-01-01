import type { FieldFilter, Search } from "./filter.ts";
import { adIdFromLink, cleanText, decodeEntities, largePhoto, USER_AGENT, type Listing } from "./listing.ts";

// ─── Filter form ─────────────────────────────────────────────────────────────

export interface FormControl {
	name: string;
	/** Label text shown before the control, without the colon, e.g. "Gads". */
	label: string;
	kind: "min" | "max" | "single";
	type: "select" | "text";
	options: { value: string; text: string }[];
}

/** Controls of the category's filter form (`#filter_frm`) that have a label. */
export function parseFilterForm(html: string): FormControl[] {
	const start = html.indexOf('<form id="filter_frm"');
	if (start < 0) return [];
	const headLine = html.indexOf('id="head_line"', start);
	const formEnd = html.indexOf("</form>", start);
	const end = [headLine, formEnd].filter((i) => i > start).reduce((a, b) => Math.min(a, b), html.length);
	const form = html.slice(start, end);

	const controls: FormControl[] = [];
	let label = "";
	for (const t of form.matchAll(/<select\b[^>]*>[\s\S]*?<\/select>|<input\b[^>]*>|<[^>]+>|[^<]+/g)) {
		const tok = t[0];
		if (tok.startsWith("<select") || tok.startsWith("<input")) {
			const name = tok.match(/name="([^"]+)"/)?.[1];
			if (!name || !label || name === "mid[]") continue;
			if (tok.startsWith("<input") && !/type=["']?text/i.test(tok)) continue;
			const kind = name.endsWith("[min]") ? "min" : name.endsWith("[max]") ? "max" : "single";
			const options = [...tok.matchAll(/<option\b([^>]*)>([^<]*)/g)].map((o) => ({
				value: decodeEntities(o[1].match(/value="([^"]*)"/)?.[1] ?? ""),
				text: cleanText(o[2]),
			}));
			controls.push({ name, label, kind, type: tok.startsWith("<select") ? "select" : "text", options });
		} else if (!tok.startsWith("<")) {
			const text = cleanText(tok);
			const m = text.match(/^(.+?):$/);
			if (m) label = m[1].trim();
			// "-" between min and max keeps the current label.
		}
	}
	return controls;
}

const norm = (s: string) =>
	s
		.toLowerCase()
		.replace(/[:.,]+$/g, "")
		.replace(/\s+/g, " ")
		.trim();

/** List column / ad page labels → filter form labels where they differ. */
const FORM_LABEL_ALIASES: Record<string, string> = {
	"m²": "platība",
	motors: "dzinējs",
	"virsbūves tips": "virsbuve",
	virsbūve: "virsbuve",
};

/** Does a filter key (as written in searches.json) refer to this form label? */
export function labelMatches(key: string, formLabel: string): boolean {
	const k = norm(key);
	const l = norm(formLabel);
	if (k === l || FORM_LABEL_ALIASES[k] === l) return true;
	// "Ist." → "Istabas"
	return key.trim().endsWith(".") && k.length >= 3 && l.startsWith(k);
}

export interface SiteFilter {
	/** Form fields to POST, e.g. { "topt[18][min]": "2016", "opt[34]": "494" }. */
	data: Record<string, string>;
	/** Filter keys fully handled by ss.lv (no need to check them locally). */
	handled: Set<string>;
	/** Filter keys ss.lv has no field for; they are checked locally on each ad. */
	local: string[];
}

function pickOption(control: FormControl, wanted: number, side: "min" | "max"): { value: string; exact: boolean } | null {
	const numeric = control.options
		.map((o) => ({ value: o.value, n: Number(o.value.replace(",", ".")) }))
		.filter((o) => o.value !== "" && Number.isFinite(o.n));
	const exact = numeric.find((o) => o.n === wanted);
	if (exact) return { value: exact.value, exact: true };
	// Not offered: pick the closest looser option; the exact limit is then checked locally.
	const looser =
		side === "min"
			? numeric.filter((o) => o.n < wanted).sort((a, b) => b.n - a.n)[0]
			: numeric.filter((o) => o.n > wanted).sort((a, b) => a.n - b.n)[0];
	return looser ? { value: looser.value, exact: false } : null;
}

/**
 * Translate a search's filters into the category's form fields. A filter whose label
 * exists in the form but whose value can't be expressed there throws: dropping it
 * silently would widen the results.
 */
export function buildSiteFilter(controls: FormControl[], filters: Record<string, FieldFilter>): SiteFilter {
	const data: Record<string, string> = {};
	const handled = new Set<string>();
	const local: string[] = [];

	for (const [key, filter] of Object.entries(filters)) {
		const group = controls.filter((c) => labelMatches(key, c.label));
		if (group.length === 0) {
			local.push(key);
			continue;
		}
		if (typeof filter === "string") {
			const single = group.find((c) => c.kind === "single");
			if (!single) throw new Error(`filter "${key}": ss.lv expects a range here, not text`);
			if (single.type === "text") {
				data[single.name] = filter;
				handled.add(key);
				continue;
			}
			const offeredOptions = single.options.filter((o) => o.value !== "");
			const opt =
				offeredOptions.find((o) => norm(o.text) === norm(filter)) ??
				offeredOptions.find((o) => norm(o.text).includes(norm(filter)));
			if (!opt) {
				const offered = single.options.filter((o) => o.value).map((o) => o.text).join(", ");
				throw new Error(`filter "${key}": "${filter}" is not one of ss.lv's choices (${offered})`);
			}
			data[single.name] = opt.value;
			handled.add(key);
			continue;
		}
		let exact = true;
		for (const side of ["min", "max"] as const) {
			const wanted = filter[side];
			if (wanted === undefined) continue;
			const control = group.find((c) => c.kind === side);
			if (!control) throw new Error(`filter "${key}": ss.lv has no ${side} field for it`);
			if (control.type === "text") {
				data[control.name] = String(wanted);
				continue;
			}
			const opt = pickOption(control, wanted, side);
			if (!opt) throw new Error(`filter "${key}": ${side} ${wanted} is outside ss.lv's choices`);
			data[control.name] = opt.value;
			exact &&= opt.exact;
		}
		if (exact) handled.add(key);
		else local.push(key);
	}
	return { data, handled, local };
}

/** The values the results page shows as active, by field name. */
export function activeFilterValues(html: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const c of html.matchAll(/<select\b[^>]*name="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
		const sel = c[2].match(/<option\b[^>]*\bselected\b[^>]*>/);
		const value = sel?.[0].match(/value="([^"]*)"/)?.[1];
		if (value) out[c[1]] = decodeEntities(value);
	}
	for (const c of html.matchAll(/<input\b[^>]*>/g)) {
		const name = c[0].match(/name="([^"]+)"/)?.[1];
		const value = c[0].match(/value="([^"]*)"/)?.[1];
		if (name && value && /type=["']?text/i.test(c[0])) out[name] = decodeEntities(value);
	}
	return out;
}

/** Throws unless every submitted filter field shows as active on the results page. */
export function assertFilterApplied(html: string, data: Record<string, string>): void {
	const active = activeFilterValues(html);
	const wrong = Object.entries(data).filter(([name, value]) => active[name] !== value);
	if (wrong.length > 0) {
		throw new Error(`ss.lv did not apply the filter (${wrong.map(([n, v]) => `${n}=${v} shows ${active[n] ?? "nothing"}`).join(", ")})`);
	}
}

// ─── Listing rows ────────────────────────────────────────────────────────────

const tds = (row: string) => [...row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/g)].map((m) => m[1]);

/** Ads in a list page, in page order (newest or most recently renewed first). */
export function parseListingRows(html: string, pageUrl: string): Listing[] {
	const head = html.match(/<tr id="head_line"[\s\S]*?<\/tr>/);
	if (!head) throw new Error("list page has no header row");
	// First header cell spans checkbox, photo and title.
	const columns = tds(head[0]).slice(1).map(cleanText);

	const out: Listing[] = [];
	for (const m of html.matchAll(/<tr id="tr_(\d+)"[^>]*>([\s\S]*?)<\/tr>/g)) {
		const cells = tds(m[2]);
		const href = m[2].match(/href="(\/msg\/[^"]+\.html)"/)?.[1];
		if (!href || cells.length < 3) continue;
		const link = new URL(href, pageUrl).toString();
		const thumb = m[2].match(/<img[^>]+src="([^"]+)"/)?.[1] ?? null;
		const fields: Record<string, string> = {};
		cells.slice(3).forEach((cell, i) => {
			const value = cleanText(cell);
			const label = columns[i];
			if (label && value && value !== "-") fields[label] = value;
		});
		out.push({
			id: adIdFromLink(link),
			numId: m[1],
			title: cleanText(cells[2]),
			link,
			photo: thumb && !/\/img\//.test(thumb) ? largePhoto(thumb) : null,
			fields,
		});
	}
	return out;
}

/**
 * How many result pages there are, and their URLs (page 2 onwards). ss.lv links only a
 * window of pages (e.g. 2–9 and 19), so URLs are built from the highest page number.
 */
export function resultPages(html: string, pageUrl: string): { total: number; urls: string[] } {
	if (!/page\d+\.html"/.test(html)) return { total: 1, urls: [] };
	const base = new URL(pageUrl);
	const dir = base.pathname.replace(/[^/]*$/, "");
	let total = 1;
	for (const m of html.matchAll(/href="([^"]*?page(\d+)\.html)"/g)) {
		const u = new URL(decodeEntities(m[1]), base);
		if (u.pathname === `${dir}page${m[2]}.html`) total = Math.max(total, Number(m[2]));
	}
	const urls = Array.from({ length: total - 1 }, (_, i) => new URL(`${dir}page${i + 2}.html`, base).toString());
	return { total, urls };
}

// ─── Session ─────────────────────────────────────────────────────────────────

/** Minimal cookie-keeping client: Workers' fetch has no cookie jar. */
export class Session {
	private cookies = new Map<string, string>();
	requests = 0;

	async request(url: string, init: { method?: string; body?: string; referer?: string } = {}): Promise<Response> {
		this.requests++;
		const headers: Record<string, string> = {
			"User-Agent": USER_AGENT,
			Accept: "text/html,application/xhtml+xml",
			"Accept-Language": "lv,en;q=0.8",
		};
		if (this.cookies.size) headers.Cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
		if (init.referer) headers.Referer = init.referer;
		if (init.body) headers["Content-Type"] = "application/x-www-form-urlencoded";
		const res = await fetch(url, { method: init.method ?? "GET", body: init.body, headers, redirect: "manual" });
		for (const c of res.headers.getSetCookie()) {
			const [pair] = c.split(";");
			const eq = pair.indexOf("=");
			if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
		}
		return res;
	}
}

export interface Scan {
	/** Every ad in the results (all fetched pages), in site order. */
	listings: Listing[];
	/** False when more pages existed than were fetched; then absences mean nothing. */
	complete: boolean;
	siteFilter: SiteFilter;
	requests: number;
	/**
	 * Set when ss.lv would not apply the filter and the newest category pages were
	 * read instead, with every filter checked locally. Then the scan never counts as
	 * complete, so no ad is treated as having left the results.
	 */
	fallback?: string;
	/** The filter was worked out from the category's form in this scan, so it is worth saving. */
	formRead: boolean;
}

export function categoryUrl(url: string): string {
	const u = new URL(url);
	u.hash = "";
	u.search = "";
	u.pathname = u.pathname.replace(/(?:filter\/(?:[^/]+\.html)?|rss\/?|[^/]+\.html)$/, "");
	if (!u.pathname.endsWith("/")) u.pathname += "/";
	return u.toString();
}

const encodeForm = (data: Record<string, string>) =>
	Object.entries(data)
		.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
		.join("&");

/** ss.lv's own filter flow failed (as opposed to a config error). */
export class FilterUnavailable extends Error {}

/**
 * Load every ad matching the search, using ss.lv's own filter: open the category
 * (session + form), POST the filter, then open /filter/ until it answers 200 (the
 * first visit only sets a cookie and redirects). Verifies the filter was applied.
 * If ss.lv won't apply it, falls back to the newest category pages, filtered locally.
 *
 * With `saved` (the filter from an earlier scan) the category page is skipped and the
 * filter is posted straight away. If that isn't applied, the form is read again.
 */
export async function scanSearch(search: Search, maxPages: number, saved?: SiteFilter): Promise<Scan> {
	const session = new Session();
	const base = categoryUrl(search.url);
	const isEmpty = (f: SiteFilter) => Object.keys(f.data).length === 0;

	let siteFilter = saved;
	let formRead = false;
	let resultsUrl = base;
	let html: string | undefined;
	let fallback: string | undefined;
	const tryFilter = async (f: SiteFilter) => {
		try {
			html = await applySiteFilter(session, base, f.data);
			resultsUrl = base + "filter/";
			fallback = undefined;
		} catch (err) {
			if (!(err instanceof FilterUnavailable)) throw err;
			fallback = err.message;
		}
	};

	if (saved && !isEmpty(saved)) await tryFilter(saved);
	if (html === undefined) {
		const first = await session.request(base);
		const categoryHtml = await first.text();
		if (!first.ok) throw new Error(`category page: HTTP ${first.status}`);
		if (!saved || fallback) {
			siteFilter = buildSiteFilter(parseFilterForm(categoryHtml), search.filters ?? {});
			formRead = true;
			// Posting the very same filter again would only be refused again.
			const refused = saved && JSON.stringify(saved.data) === JSON.stringify(siteFilter.data);
			if (isEmpty(siteFilter)) fallback = undefined;
			else if (!refused) await tryFilter(siteFilter);
		}
		html ??= categoryHtml;
	}

	const listings = parseListingRows(html, resultsUrl);
	const pages = resultPages(html, resultsUrl);
	for (const pageUrl of pages.urls.slice(0, Math.max(0, maxPages - 1))) {
		const res = await session.request(pageUrl, { referer: resultsUrl });
		const pageHtml = await res.text();
		if (!res.ok) throw new Error(`results page: HTTP ${res.status}`);
		listings.push(...parseListingRows(pageHtml, pageUrl));
	}
	// The same ad can show on two pages if the list shifts while paging.
	const unique = [...new Map(listings.map((l) => [l.id, l])).values()];
	if (fallback) {
		return {
			listings: unique,
			complete: false,
			siteFilter: { data: {}, handled: new Set(), local: Object.keys(search.filters ?? {}) },
			requests: session.requests,
			fallback,
			formRead: false,
		};
	}
	return { listings: unique, complete: pages.total <= maxPages, siteFilter: siteFilter!, requests: session.requests, formRead };
}

/** POST the filter and read the results page; throws FilterUnavailable if ss.lv won't apply it. */
async function applySiteFilter(session: Session, base: string, data: Record<string, string>): Promise<string> {
	const resultsUrl = base + "filter/";
	const post = await session.request(resultsUrl, { method: "POST", body: encodeForm(data), referer: base });
	await post.body?.cancel();
	if (post.status !== 302 && post.status !== 200) throw new FilterUnavailable(`filter POST: HTTP ${post.status}`);
	let res: Response | null = null;
	let html = "";
	for (let i = 0; i < 3; i++) {
		res = await session.request(resultsUrl, { referer: resultsUrl });
		if (res.status === 200) {
			html = await res.text();
			break;
		}
		await res.body?.cancel();
	}
	if (!res || res.status !== 200) throw new FilterUnavailable(`filter results: HTTP ${res?.status}`);
	try {
		assertFilterApplied(html, data);
	} catch (err) {
		throw new FilterUnavailable((err as Error).message);
	}
	return html;
}
