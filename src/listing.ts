export interface Listing {
	/** Short ad code from the link, e.g. "cheef" in .../valmiera/cheef.html */
	id: string;
	/** ss.lv's numeric ad id (from the list row), used to recognise the ad's own page. */
	numId: string | null;
	title: string;
	link: string;
	/** Large photo (.800.jpg), if the ad has one. */
	photo: string | null;
	/** Column label → value, e.g. { "Ist.": "2", "Cena": "48,000 €" }. */
	fields: Record<string, string>;
	/** Everything on the ad's own page, once read. Only for keywords; never posted. */
	pageText?: string;
}

const ENTITIES: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
};

export function decodeEntities(s: string): string {
	if (!s.includes("&")) return s;
	return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
		if (code[0] === "#") {
			const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
			return Number.isFinite(n) ? String.fromCodePoint(n) : m;
		}
		return ENTITIES[code.toLowerCase()] ?? m;
	});
}

export function cleanText(html: string): string {
	return decodeEntities(html.replace(/<[^>]*>/g, " "))
		.replace(/\s+/g, " ")
		.trim();
}

export function adIdFromLink(link: string): string {
	const m = link.match(/\/([^/]+)\.html(?:[?#].*)?$/);
	return m ? m[1] : link;
}

/** Thumbnail (.th2.jpg / .t.jpg) → large photo (.800.jpg). */
export function largePhoto(thumb: string): string {
	return thumb.replace(/\.(?:th2|t)\.jpg$/i, ".800.jpg");
}

export const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

/** Option rows from an ad page, e.g. { "Motors": "3.0 dīzelis", "Ātrumkārba": "Automāts 7 ātrumi", "Cena": "10 990 €" }. */
export function parseAdPage(html: string): Record<string, string> {
	const fields: Record<string, string> = {};
	const re = /class="ads_opt_name"[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*class="ads_opt"[^>]*>([\s\S]*?)<\/td>/gi;
	for (const m of html.matchAll(re)) {
		const label = cleanText(m[1]).replace(/:$/, "").trim();
		const value = cleanText(m[2]);
		if (!label || !value || /^Parādīt\b/i.test(value)) continue;
		if (!(label in fields)) fields[label] = value;
	}
	const price = html.match(/id="tdo_8"[^>]*>([\s\S]*?)<\/(?:span|td)>/i);
	if (price && !fields.Cena) fields.Cena = cleanText(price[1]);
	return fields;
}

/**
 * The ad's own words: the seller's text, which sits in #msg_div_msg before the table of
 * fields, and the equipment ticked on a car (ss.lv prints the unticked items too, not bold).
 */
export function parseAdText(html: string): string {
	const parts: string[] = [];
	const open = html.match(/<div\b[^>]*\bid="msg_div_msg"[^>]*>/i);
	if (open) {
		const rest = html.slice(open.index! + open[0].length);
		const end = rest.search(/<table\b/i);
		parts.push((end < 0 ? rest : rest.slice(0, end)).replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " "));
	}
	for (const m of html.matchAll(/<b class="auto_c">([^<]*)<\/b>/g)) parts.push(m[1]);
	return cleanText(parts.join(" , "));
}

/** Where the ad text is kept among an ad page's fields; no ss.lv label looks like this. */
export const AD_TEXT = "_text";

/**
 * Ad page labels → the list column labels that filters use. Mileage is left out on
 * purpose: the ad page gives km, the list gives thousands of km.
 */
const AD_PAGE_TO_COLUMN: Record<string, string> = {
	"Izlaiduma gads": "Gads",
	Motors: "Tilpums",
	Istabas: "Ist.",
	Platība: "m²",
};

/** Ad page fields under both their own labels and the matching list column labels. */
export function adPageFields(details: Record<string, string>): Record<string, string> {
	const out = { ...details };
	for (const [from, to] of Object.entries(AD_PAGE_TO_COLUMN)) {
		if (details[from] !== undefined && out[to] === undefined) out[to] = details[from];
	}
	return out;
}

/**
 * Ad page fields, or null if the ad is gone. ss.lv answers 200 even for removed ads
 * (it may show some other or archived ad), so a page only counts as this ad's live
 * page if it carries the ad's numeric id in its favourites button and a price.
 */
export async function fetchAdDetails(link: string, numId: string | null): Promise<Record<string, string> | null> {
	const res = await fetch(link, { headers: { "User-Agent": USER_AGENT, Accept: "text/html" }, redirect: "manual" });
	const body = await res.text();
	if (res.status === 404 || res.status === 410 || (res.status >= 300 && res.status < 400)) return null;
	if (!res.ok) throw new Error(`ad page fetch failed: HTTP ${res.status}`);
	if (!isLiveAdPage(body, numId)) return null;
	return { ...parseAdPage(body), [AD_TEXT]: parseAdText(body) };
}

export function isLiveAdPage(html: string, numId: string | null): boolean {
	const hasPrice = /id="tdo_8"/.test(html);
	if (!numId) return hasPrice;
	return hasPrice && html.includes(`af('${numId}'`);
}
