import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluate, parseNumber, validateSearches, type Search } from "../src/filter.ts";
import { renewedIndexes } from "../src/index.ts";
import { adIdFromLink, adPageFields, decodeEntities, isLiveAdPage, largePhoto, parseAdPage, parseAdText } from "../src/listing.ts";
import {
	activeFilterValues,
	assertFilterApplied,
	buildSiteFilter,
	categoryUrl,
	labelMatches,
	parseFilterForm,
	parseListingRows,
	resultPages,
} from "../src/sslv.ts";
import { formatCaption, formatPriceChange } from "../src/telegram.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const FLATS_URL = "https://www.ss.lv/lv/real-estate/flats/valmiera-and-reg/valmiera/sell/";
const AUDI_URL = "https://www.ss.lv/lv/transport/cars/audi/a4/sell/";
const AUDI_FILTERS = {
	Gads: { min: 2016, max: 2019 },
	Tilpums: { min: 3.0 },
	Dzinējs: "dīzel",
	Ātrumkārba: "Automāt",
};
const AUDI_DATA = {
	"topt[18][min]": "2016",
	"topt[18][max]": "2019",
	"topt[15][min]": "3.0",
	"opt[34]": "494",
	"opt[35]": "497",
};
const search = (extra: Partial<Search>): Search => ({ id: "t", url: "https://www.ss.lv/", ...extra });

describe("filter form", () => {
	const audi = parseFilterForm(fixture("audi-category.html"));
	const flats = parseFilterForm(fixture("flats-category.html"));

	it("finds labelled controls", () => {
		expect(audi.map((c) => `${c.label}:${c.name}`)).toEqual(
			expect.arrayContaining(["Gads:topt[18][min]", "Gads:topt[18][max]", "Tilpums:topt[15][min]", "Dzinējs:opt[34]", "Ātrumkārba:opt[35]", "Cena:topt[8][min]"]),
		);
		expect(flats.map((c) => `${c.label}:${c.name}`)).toEqual(expect.arrayContaining(["Istabas:topt[1][min]", "Platība:topt[3][min]"]));
		expect(audi.find((c) => c.name === "opt[34]")!.options).toContainEqual({ value: "494", text: "Dīzelis" });
	});

	it("matches config labels to form labels", () => {
		expect(labelMatches("Ist.", "Istabas")).toBe(true);
		expect(labelMatches("Gads", "Gads")).toBe(true);
		expect(labelMatches("m²", "Platība")).toBe(true);
		expect(labelMatches("Motors", "Dzinējs")).toBe(true);
		expect(labelMatches("Cena", "Cena, m2")).toBe(false);
		expect(labelMatches("Gads", "Gadsimts")).toBe(false);
	});

	it("builds the Audi filter exactly", () => {
		const f = buildSiteFilter(audi, AUDI_FILTERS);
		expect(f.data).toEqual(AUDI_DATA);
		expect([...f.handled].sort()).toEqual(Object.keys(AUDI_FILTERS).sort());
		expect(f.local).toEqual([]);
	});

	it("builds the flats filter", () => {
		const f = buildSiteFilter(flats, { "Ist.": { min: 2 } });
		expect(f.data).toEqual({ "topt[1][min]": "2" });
		expect(f.handled.has("Ist.")).toBe(true);
	});

	it("loosens values ss.lv does not offer and checks them locally", () => {
		const f = buildSiteFilter(audi, { Tilpums: { min: 2.9 } });
		expect(f.data).toEqual({ "topt[15][min]": "2.7" });
		expect(f.local).toEqual(["Tilpums"]);
	});

	it("keeps unknown labels local and fails loudly on impossible values", () => {
		expect(buildSiteFilter(audi, { Nobraukums: { max: 200 } }).local).toEqual(["Nobraukums"]);
		expect(() => buildSiteFilter(audi, { Dzinējs: "elektro" })).toThrow(/not one of ss.lv's choices/);
		expect(() => buildSiteFilter(audi, { Dzinējs: { min: 1 } })).toThrow(/no min field/);
	});

	it("text inputs take numbers as typed", () => {
		expect(buildSiteFilter(audi, { Cena: { max: 12000 } }).data).toEqual({ "topt[8][max]": "12000" });
	});
});

describe("filter applied check", () => {
	it("passes on real filtered results", () => {
		expect(activeFilterValues(fixture("audi-filtered.html"))).toMatchObject(AUDI_DATA);
		expect(() => assertFilterApplied(fixture("audi-filtered.html"), AUDI_DATA)).not.toThrow();
		expect(() => assertFilterApplied(fixture("flats-filtered.html"), { "topt[1][min]": "2" })).not.toThrow();
	});

	it("fails on an unfiltered page", () => {
		expect(() => assertFilterApplied(fixture("flats-category.html"), { "topt[1][min]": "2" })).toThrow(/did not apply/);
		expect(() => assertFilterApplied(fixture("audi-filtered.html"), { ...AUDI_DATA, "opt[35]": "496" })).toThrow(/opt\[35\]/);
	});
});

describe("listing rows", () => {
	const audi = parseListingRows(fixture("audi-filtered.html"), AUDI_URL + "filter/");
	const flats = parseListingRows(fixture("flats-filtered.html"), FLATS_URL + "filter/");

	it("reads every row with header-named fields", () => {
		expect(audi).toHaveLength(12);
		expect(flats).toHaveLength(21);
		for (const a of audi) {
			expect(Object.keys(a.fields)).toEqual(expect.arrayContaining(["Gads", "Tilpums", "Cena"]));
			expect(parseNumber(a.fields.Gads)).toBeGreaterThanOrEqual(2016);
			expect(a.fields.Tilpums).toMatch(/D$/);
		}
		for (const f of flats) expect(parseNumber(f.fields["Ist."])).toBeGreaterThanOrEqual(2);
		expect(Object.keys(flats[0].fields)).toEqual(expect.arrayContaining(["Iela", "Ist.", "m²", "Stāvs", "Cena"]));
	});

	it("extracts id, numeric id, absolute link and large photo", () => {
		const a = audi[0];
		expect(a.link).toMatch(/^https:\/\/www\.ss\.lv\/msg\/lv\/transport\/cars\/audi\/a4\/[a-z]+\.html$/);
		expect(a.id).toBe(adIdFromLink(a.link));
		expect(a.numId).toMatch(/^\d{8}$/);
		expect(a.photo).toMatch(/\.800\.jpg$/);
		expect(a.title.length).toBeGreaterThan(10);
		expect(new Set(audi.map((x) => x.id)).size).toBe(12);
	});

	it("leaves '-' values out", () => {
		expect(Object.values(audi.flatMap((a) => Object.values(a.fields)))).not.toContain("-");
	});

	it("knows how many result pages there are", () => {
		const p = resultPages(fixture("audi-category.html"), AUDI_URL);
		expect(p.total).toBe(19);
		expect(p.urls[0]).toBe(AUDI_URL + "page2.html");
		expect(p.urls).toHaveLength(18);
		expect(resultPages(fixture("audi-filtered.html"), AUDI_URL + "filter/").total).toBe(1);
	});
});

describe("ad pages", () => {
	it("recognises a live ad page and its price", () => {
		const live = fixture("ad-live.html");
		expect(isLiveAdPage(live, "57970786")).toBe(true);
		expect(isLiveAdPage(live, "11111111")).toBe(false);
		expect(parseAdPage(live).Cena).toBe("10 990 €");
	});

	it("treats a page without this ad's id and price as gone", () => {
		expect(isLiveAdPage(fixture("ad-gone.html"), "57970786")).toBe(false);
		expect(isLiveAdPage(fixture("ad-gone.html"), null)).toBe(false);
	});

	it("reads the seller's text and the ticked equipment, and nothing around them", () => {
		const text = parseAdText(fixture("ad-text.html"));
		expect(text).toMatch(/^Auto tikko nomainīts siltummainis, celiņ siksna,/);
		expect(text).toContain("iekodies pārāk dziļi. , Kondicionieris , Klimata kontrole , ");
		expect(text).not.toContain("Autonomais sildītājs"); // listed by ss.lv, not ticked
		expect(text).not.toContain("Marka"); // the fields are read by parseAdPage
		expect(parseAdText("<html></html>")).toBe("");
	});

	it("maps ad page labels to list labels", () => {
		const f = adPageFields(parseAdPage(fixture("car-ad.html")));
		expect(f).toMatchObject({ Gads: "2014 jūnijs", Tilpums: "3.0 dīzelis", Motors: "3.0 dīzelis", Ātrumkārba: "Automāts 7 ātrumi" });
		expect(f.Nobraukums).toBeUndefined(); // km vs thousand km: not mapped
	});
});

describe("renewal detection", () => {
	it("flags only ads that jumped above older neighbours", () => {
		expect([...renewedIndexes([0, 1, 2])]).toEqual([]);
		expect([...renewedIndexes([2, 0, 1])]).toEqual([0]);
		expect([...renewedIndexes([null, 3, 0, 1, 2])]).toEqual([1]); // new ad on top, #3 renewed
		expect([...renewedIndexes([0, 2, 3])]).toEqual([]); // ad 1 disappeared
		expect([...renewedIndexes([4, 2, 0, 1, 3])].sort()).toEqual([0, 1]);
	});
});

describe("local evaluation", () => {
	const ad = parseListingRows(fixture("audi-filtered.html"), AUDI_URL)[0];

	it("skips filters ss.lv already applied", () => {
		const s = search({ filters: AUDI_FILTERS });
		expect(evaluate(ad, s)).toBe("details"); // Dzinējs/Ātrumkārba are not list columns
		expect(evaluate(ad, s, false, new Set(Object.keys(AUDI_FILTERS)))).toBe(true);
	});

	it("still applies local-only filters and keywords", () => {
		const all = new Set(Object.keys(AUDI_FILTERS));
		expect(evaluate(ad, search({ filters: { ...AUDI_FILTERS, Cena: { max: 1 } } }), false, all)).toBe(false);
		expect(evaluate(ad, search({ filters: AUDI_FILTERS, include: ["zzzz"] }), false, all)).toBe("details");
	});

	it("looks for words in the full text, and opens the ad only when that can change the answer", () => {
		const first = ad.title.split(" ")[0];
		const full = { ...ad, pageText: "Jauna zobsiksna, bez rūsas" };
		expect(evaluate(ad, search({ include: [first] }))).toBe(true); // already in the list
		expect(evaluate(ad, search({ exclude: [first] }))).toBe(false);
		expect(evaluate(ad, search({ exclude: ["rūsa"] }))).toBe("details");
		expect(evaluate(ad, search({ include: ["zobsiksna"], filters: { Cena: { max: 1 } } }))).toBe(false);
		expect(evaluate(full, search({ include: ["ZOBSIKSNA", first] }), true)).toBe(true);
		expect(evaluate(full, search({ include: ["zobsiksna", "zzzz"] }), true)).toBe(false);
		expect(evaluate(full, search({ exclude: ["rūsa"] }), true)).toBe(false);
	});
});

describe("helpers", () => {
	it("parses numbers", () => {
		expect(parseNumber("48,000 €")).toBe(48000);
		expect(parseNumber("2/4")).toBe(2);
		expect(parseNumber("2.0D")).toBe(2);
		expect(parseNumber("285 tūkst.")).toBe(285);
		expect(parseNumber("10 990 €")).toBe(10990);
		expect(parseNumber("—")).toBeNull();
	});

	it("normalises category urls", () => {
		expect(categoryUrl(FLATS_URL)).toBe(FLATS_URL);
		expect(categoryUrl(FLATS_URL.slice(0, -1))).toBe(FLATS_URL);
		expect(categoryUrl(FLATS_URL + "rss/")).toBe(FLATS_URL);
		expect(categoryUrl(FLATS_URL + "page2.html")).toBe(FLATS_URL);
		expect(categoryUrl(FLATS_URL + "filter/")).toBe(FLATS_URL);
		expect(categoryUrl(FLATS_URL + "filter/page3.html?x=1")).toBe(FLATS_URL);
	});

	it("photos and entities", () => {
		expect(largePhoto("https://i.ss.lv/gallery/8/1/2/3.th2.jpg")).toBe("https://i.ss.lv/gallery/8/1/2/3.800.jpg");
		expect(largePhoto("https://i.ss.lv/gallery/8/1/2/3.t.jpg")).toBe("https://i.ss.lv/gallery/8/1/2/3.800.jpg");
		expect(decodeEntities("a &amp; b &quot;c&quot; &#8364;")).toBe('a & b "c" €');
	});
});

describe("captions", () => {
	const ad = parseListingRows(fixture("audi-filtered.html"), AUDI_URL)[0];

	it("formats price changes", () => {
		expect(formatPriceChange({ from: 52000, to: 48000 })).toBe("📉 Price drop: 52,000 € → 48,000 € (−8%)");
		expect(formatPriceChange({ from: 9000, to: 9500 })).toBe("📈 Price increase: 9,000 € → 9,500 € (+6%)");
	});

	it("puts headlines first, then price and fields, title, search and link", () => {
		const c = formatCaption(ad, "Audi-A4", ["🔄 Renewed", "📉 Price drop: 1 € → 0 €"]);
		const lines = c.split("\n");
		expect(lines[0]).toBe("<b>🔄 Renewed</b>");
		expect(lines[1]).toBe("<b>📉 Price drop: 1 € → 0 €</b>");
		expect(lines[2]).toMatch(/^<b>[\d,]+ €<\/b> — Gads \d{4}/);
		expect(c).toContain("🔎 Audi-A4");
		expect(c.endsWith(ad.link)).toBe(true);
	});

	it("escapes HTML and respects the 1024 char limit", () => {
		const c = formatCaption({ ...ad, title: "<x> & ".repeat(400) }, "s", ["🆕 New listing"]);
		expect(c.length).toBeLessThanOrEqual(1024);
		expect(c).not.toContain("<x>");
		expect(c.endsWith(ad.link)).toBe(true);
	});
});

describe("validateSearches", () => {
	it("accepts the bundled config", () => {
		const json = JSON.parse(readFileSync(new URL("../searches.json", import.meta.url), "utf8"));
		expect(validateSearches(json).length).toBeGreaterThan(0);
	});

	it("rejects duplicates, non-ss.lv urls and malformed filters", () => {
		expect(() => validateSearches([{ id: "a", url: "https://www.ss.lv/" }, { id: "a", url: "https://www.ss.lv/" }])).toThrow(/duplicate/);
		expect(() => validateSearches([{ id: "a", url: "https://example.com/" }])).toThrow(/ss\.lv/);
		expect(() => validateSearches([{ id: "a", url: "https://www.ss.lv/", filters: { Gads: { from: 1 } } }])).toThrow(/filter "Gads"/);
	});
});

describe("scanSearch against a fake ss.lv", () => {
	type Step = (url: string, init: RequestInit) => Response | undefined;
	const html = (body: string, status = 200) => new Response(body, { status, headers: { "content-type": "text/html" } });
	const redirect = (to: string, cookie?: string) => {
		const h = new Headers({ location: to });
		if (cookie) h.append("set-cookie", `${cookie}; path=/`);
		return new Response(null, { status: 302, headers: h });
	};
	async function withFetch<T>(step: Step, fn: () => Promise<T>): Promise<{ result: T; calls: string[] }> {
		const calls: string[] = [];
		const real = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
			const url = String(input);
			calls.push(`${init.method ?? "GET"} ${url.replace(FLATS_URL, "/")}`);
			const res = step(url, init);
			if (!res) throw new Error(`unexpected request ${url}`);
			return res;
		}) as typeof fetch;
		try {
			return { result: await fn(), calls };
		} finally {
			globalThis.fetch = real;
		}
	}
	const flatsSearch = search({ id: "f", url: FLATS_URL, filters: { "Ist.": { min: 2 } } });

	it("uses ss.lv's filter when it works", async () => {
		let gets = 0;
		const { result, calls } = await withFetch((url, init) => {
			if (url === FLATS_URL) return html(fixture("flats-category.html"));
			if (url === FLATS_URL + "filter/" && init.method === "POST") return redirect(FLATS_URL + "filter/", "PHPSESSID=abc");
			if (url === FLATS_URL + "filter/") {
				expect(String((init.headers as Record<string, string>).Cookie)).toContain("PHPSESSID=abc");
				return ++gets === 1 ? redirect(FLATS_URL, "sid=1") : html(fixture("flats-filtered.html"));
			}
		}, () => import("../src/sslv.ts").then((m) => m.scanSearch(flatsSearch, 5)));
		expect(result.fallback).toBeUndefined();
		expect(result.listings).toHaveLength(21);
		expect(result.complete).toBe(true);
		expect(result.siteFilter.handled.has("Ist.")).toBe(true);
		expect(calls).toEqual(["GET /", "POST /filter/", "GET /filter/", "GET /filter/"]);
	});

	it("falls back to the category pages when /filter/ keeps redirecting", async () => {
		const { result } = await withFetch((url, init) => {
			if (url === FLATS_URL) return html(fixture("flats-category.html"));
			if (url === FLATS_URL + "filter/") return init.method === "POST" ? redirect(FLATS_URL + "filter/") : redirect(FLATS_URL, "sid=x");
		}, () => import("../src/sslv.ts").then((m) => m.scanSearch(flatsSearch, 5)));
		expect(result.fallback).toMatch(/HTTP 302/);
		expect(result.complete).toBe(false); // never judge absences in fallback
		expect(result.siteFilter.handled.size).toBe(0); // every filter checked locally
		expect(result.listings).toHaveLength(25);
	});

	it("falls back when ss.lv answers but ignores the filter", async () => {
		const { result } = await withFetch((url, init) => {
			if (url === FLATS_URL) return html(fixture("flats-category.html"));
			if (url === FLATS_URL + "filter/") return init.method === "POST" ? redirect(FLATS_URL + "filter/") : html(fixture("flats-category.html"));
		}, () => import("../src/sslv.ts").then((m) => m.scanSearch(flatsSearch, 5)));
		expect(result.fallback).toMatch(/did not apply/);
	});

	it("still fails on configuration errors instead of falling back", async () => {
		await expect(
			withFetch((url) => (url === AUDI_URL ? html(fixture("audi-category.html")) : undefined), () =>
				import("../src/sslv.ts").then((m) => m.scanSearch(search({ url: AUDI_URL, filters: { Dzinējs: "elektro" } }), 5)),
			),
		).rejects.toThrow(/not one of ss.lv's choices/);
	});
});
