export interface Listing {
	/** Short ad code from the link, e.g. "cheef" in .../valmiera/cheef.html */
	id: string;
	title: string;
	link: string;
	pubDate: string;
	/** Small thumbnail (.t.jpg), if the ad has a photo. */
	thumb: string | null;
	/** Large photo (.800.jpg) derived from the thumbnail. */
	photo: string | null;
	/** Label → value pairs from the description, e.g. { "Ist.": "2", "Cena": "48,000 €" }. */
	fields: Record<string, string>;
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
	return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
		if (code[0] === "#") {
			const n = code[1] === "x" || code[1] === "X" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
			return Number.isFinite(n) ? String.fromCodePoint(n) : m;
		}
		return ENTITIES[code.toLowerCase()] ?? m;
	});
}

function stripCdata(s: string): string {
	const m = s.match(/^\s*<!\[CDATA\[([\s\S]*?)\]\]>\s*$/);
	return m ? m[1] : s;
}

function tag(xml: string, name: string): string {
	const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"));
	return m ? stripCdata(m[1]) : "";
}

function cleanText(html: string): string {
	return decodeEntities(html.replace(/<[^>]*>/g, " "))
		.replace(/\s+/g, " ")
		.trim();
}

export function adIdFromLink(link: string): string {
	const m = link.match(/\/([^/]+)\.html(?:[?#].*)?$/);
	return m ? m[1] : link;
}

export function parseFields(descriptionHtml: string): Record<string, string> {
	// Drop the leading thumbnail link and the trailing "Apskatīt sludinājumu" link.
	const body = descriptionHtml.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, "");
	const fields: Record<string, string> = {};
	for (const segment of body.split(/<br\s*\/?>/i)) {
		const text = cleanText(segment);
		const idx = text.indexOf(":");
		if (idx <= 0) continue; // no label (e.g. the unlabelled €/m² row)
		const label = text.slice(0, idx).trim();
		const value = text.slice(idx + 1).trim();
		if (label && value && !(label in fields)) fields[label] = value;
	}
	return fields;
}

export function parseFeed(xml: string): Listing[] {
	const items = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
	const out: Listing[] = [];
	for (const item of items) {
		const link = cleanText(tag(item, "link"));
		if (!link) continue;
		const description = tag(item, "description");
		const thumb = description.match(/<img[^>]+src="([^"]+)"/i)?.[1] ?? null;
		out.push({
			id: adIdFromLink(link),
			title: cleanText(tag(item, "title")),
			link,
			pubDate: cleanText(tag(item, "pubDate")),
			thumb,
			photo: thumb ? thumb.replace(/\.t\.jpg$/i, ".800.jpg") : null,
			fields: parseFields(description),
		});
	}
	return out;
}

/** Turn a pasted ss.lv category URL into its RSS feed URL. */
export function rssUrl(url: string): string {
	const u = new URL(url);
	u.hash = "";
	u.search = "";
	let path = u.pathname;
	if (/\/rss\/?$/.test(path)) return u.toString();
	path = path.replace(/[^/]+\.html$/, ""); // sort/page links like .../sell/page2.html
	if (!path.endsWith("/")) path += "/";
	u.pathname = path + "rss/";
	return u.toString();
}

export const USER_AGENT =
	"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

/** Option rows from an ad page, e.g. { "Motors": "3.0 dīzelis", "Ātrumkārba": "Automāts 7 ātrumi" }. */
export function parseAdPage(html: string): Record<string, string> {
	const fields: Record<string, string> = {};
	const re = /class="ads_opt_name"[^>]*>([\s\S]*?)<\/td>\s*<td[^>]*class="ads_opt"[^>]*>([\s\S]*?)<\/td>/gi;
	for (const m of html.matchAll(re)) {
		const label = cleanText(m[1]).replace(/:$/, "").trim();
		const value = cleanText(m[2]);
		if (!label || !value || /^Parādīt\b/i.test(value)) continue;
		if (!(label in fields)) fields[label] = value;
	}
	return fields;
}

/** Ad page fields, or null if the ad is gone (removed or expired). */
export async function fetchAdDetails(link: string): Promise<Record<string, string> | null> {
	const res = await fetch(link, { headers: { "User-Agent": USER_AGENT, Accept: "text/html" } });
	const body = await res.text();
	if (res.status === 404 || res.status === 410) return null;
	if (!res.ok) throw new Error(`ad page fetch failed: HTTP ${res.status}`);
	return parseAdPage(body);
}

export async function fetchFeed(url: string): Promise<Listing[]> {
	const res = await fetch(rssUrl(url), {
		headers: { "User-Agent": USER_AGENT, Accept: "application/rss+xml, text/xml;q=0.9, */*;q=0.8" },
	});
	const body = await res.text();
	if (!res.ok) throw new Error(`RSS fetch failed: HTTP ${res.status}`);
	if (!/<rss\b/i.test(body)) throw new Error(`RSS fetch returned non-RSS content (${res.headers.get("content-type")})`);
	return parseFeed(body);
}
