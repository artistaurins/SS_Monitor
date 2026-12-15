import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluate, matches, parseNumber, validateSearches, type Search } from "../src/filter.ts";
import { adIdFromLink, decodeEntities, parseAdPage, parseFeed, rssUrl } from "../src/rss.ts";
import { formatCaption, formatPriceChange } from "../src/telegram.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

describe("parseFeed", () => {
	const flats = parseFeed(fixture("flats.xml"));
	const cars = parseFeed(fixture("cars.xml"));

	it("reads every item", () => {
		expect(flats).toHaveLength(20);
		expect(cars).toHaveLength(20);
	});

	it("extracts id, link, photo and flat fields", () => {
		const ad = flats.find((l) => l.id === "cheef");
		expect(ad).toBeDefined();
		expect(ad!.link).toBe("https://www.ss.lv/msg/lv/real-estate/flats/valmiera-and-reg/valmiera/cheef.html");
		expect(ad!.thumb).toMatch(/\.t\.jpg$/);
		expect(ad!.photo).toBe("https://i.ss.lv/gallery/8/1579/394698/78939450.800.jpg");
		expect(ad!.fields).toMatchObject({ Iela: "K. Baumaņa 9", "Ist.": "2", "m²": "41", Stāvs: "2/4", Cena: "48,000 €" });
		expect(ad!.title).toMatch(/^Pārdodu saulainu divistabu/);
	});

	it("extracts car fields", () => {
		const ad = cars.find((l) => l.id === "bpdldf");
		expect(ad!.fields).toMatchObject({ Gads: "2015", Tilpums: "2.0D", Nobraukums: "285 tūkst.", Cena: "9,300 €" });
	});

	it("gives every listing a unique id and a Cena", () => {
		for (const list of [flats, cars]) {
			expect(new Set(list.map((l) => l.id)).size).toBe(list.length);
			for (const l of list) expect(parseNumber(l.fields.Cena)).not.toBeNull();
		}
	});
});

describe("helpers", () => {
	it("parses numbers", () => {
		expect(parseNumber("48,000 €")).toBe(48000);
		expect(parseNumber("2/4")).toBe(2);
		expect(parseNumber("2.0D")).toBe(2);
		expect(parseNumber("285 tūkst.")).toBe(285);
		expect(parseNumber("—")).toBeNull();
		expect(parseNumber(undefined)).toBeNull();
	});

	it("builds rss urls", () => {
		const base = "https://www.ss.lv/lv/real-estate/flats/valmiera-and-reg/valmiera/sell/";
		expect(rssUrl(base)).toBe(base + "rss/");
		expect(rssUrl(base.slice(0, -1))).toBe(base + "rss/");
		expect(rssUrl(base + "rss/")).toBe(base + "rss/");
		expect(rssUrl(base + "page2.html")).toBe(base + "rss/");
	});

	it("extracts ad ids and decodes entities", () => {
		expect(adIdFromLink("https://www.ss.lv/msg/lv/x/y/abc.html")).toBe("abc");
		expect(decodeEntities("a &amp; b &quot;c&quot; &#8364;")).toBe('a & b "c" €');
	});
});

describe("matches", () => {
	const flats = parseFeed(fixture("flats.xml"));
	const ad = flats.find((l) => l.id === "cheef")!;
	const s = (extra: Partial<Search>): Search => ({ id: "t", url: "https://www.ss.lv/", ...extra });

	it("applies numeric ranges", () => {
		expect(matches(ad, s({ filters: { "Ist.": { min: 2, max: 2 } } }))).toBe(true);
		expect(matches(ad, s({ filters: { "Ist.": { min: 3 } } }))).toBe(false);
		expect(matches(ad, s({ filters: { Cena: { max: 40000 } } }))).toBe(false);
		expect(matches(ad, s({ filters: { Stāvs: { min: 2, max: 2 } } }))).toBe(true);
	});

	it("fails when a filtered field is missing", () => {
		expect(matches(ad, s({ filters: { Gads: { min: 2000 } } }))).toBe(false);
	});

	it("applies keywords case-insensitively", () => {
		expect(matches(ad, s({ include: ["baumaņa"] }))).toBe(true);
		expect(matches(ad, s({ exclude: ["RENOV"] }))).toBe(false);
	});
});

describe("formatCaption", () => {
	const ad = parseFeed(fixture("flats.xml")).find((l) => l.id === "cheef")!;

	it("puts price, details, title, search and link in the caption", () => {
		const c = formatCaption(ad, "valmiera-2room");
		expect(c.startsWith("<b>48,000 €</b> — Iela K. Baumaņa 9 · Ist. 2")).toBe(true);
		expect(c).toContain("🔎 valmiera-2room");
		expect(c.endsWith(ad.link)).toBe(true);
	});

	it("escapes HTML and respects the 1024 char limit", () => {
		const long = { ...ad, title: "<x> & ".repeat(400) };
		const c = formatCaption(long, "s");
		expect(c.length).toBeLessThanOrEqual(1024);
		expect(c).not.toContain("<x>");
		expect(c.endsWith(ad.link)).toBe(true);
	});
});

describe("validateSearches", () => {
	it("accepts the bundled config", async () => {
		const json = JSON.parse(readFileSync(new URL("../searches.json", import.meta.url), "utf8"));
		expect(validateSearches(json).length).toBeGreaterThan(0);
	});

	it("rejects duplicates and non-ss.lv urls", () => {
		expect(() => validateSearches([{ id: "a", url: "https://www.ss.lv/" }, { id: "a", url: "https://www.ss.lv/" }])).toThrow(/duplicate/);
		expect(() => validateSearches([{ id: "a", url: "https://example.com/" }])).toThrow(/ss\.lv/);
	});
});

describe("ad page filters", () => {
	const car = parseFeed(fixture("cars.xml"))[0];
	const page = parseAdPage(fixture("car-ad.html"));
	const search: Search = {
		id: "a4",
		url: "https://www.ss.lv/",
		filters: { Gads: { min: 2000 }, Dzinējs: "dīzel", Ātrumkārba: "Automāt" },
	};

	it("parses the ad page options table", () => {
		expect(page).toMatchObject({ Motors: "3.0 dīzelis", Ātrumkārba: "Automāts 7 ātrumi", Krāsa: "Melna" });
		expect(Object.values(page).some((v) => v.startsWith("Parādīt"))).toBe(false);
	});

	it("asks for the ad page when a filtered field is not in the feed", () => {
		expect(evaluate(car, search)).toBe("details");
		expect(evaluate(car, search, true)).toBe(false);
	});

	it("does not fetch the ad page when a feed field already fails", () => {
		expect(evaluate(car, { ...search, filters: { ...search.filters, Gads: { min: 2030 } } })).toBe(false);
	});

	it("matches once ad page fields are merged (Dzinējs is an alias of Motors)", () => {
		const merged = { ...car, fields: { ...car.fields, Motors: page.Motors, Ātrumkārba: page.Ātrumkārba } };
		expect(evaluate(merged, search, true)).toBe(true);
		expect(evaluate(merged, { ...search, filters: { Ātrumkārba: "Manuāl" } }, true)).toBe(false);
	});

	it("text filters also work on feed fields", () => {
		expect(evaluate(car, { ...search, filters: { Tilpums: "D" } })).toBe(true);
	});

	it("rejects malformed filters", () => {
		expect(() => validateSearches([{ id: "a", url: "https://www.ss.lv/", filters: { Gads: { from: 1 } } }])).toThrow(/filter "Gads"/);
		expect(() => validateSearches([{ id: "a", url: "https://www.ss.lv/", filters: { Motors: "" } }])).toThrow(/filter "Motors"/);
	});
});

describe("price change captions", () => {
	const ad = parseFeed(fixture("flats.xml")).find((l) => l.id === "cheef")!;

	it("formats drops and increases", () => {
		expect(formatPriceChange({ from: 52000, to: 48000 })).toBe("📉 Price drop: 52,000 € → 48,000 € (−8%)");
		expect(formatPriceChange({ from: 9000, to: 9500 })).toBe("📈 Price increase: 9,000 € → 9,500 € (+6%)");
	});

	it("puts the change line first and keeps the rest", () => {
		const c = formatCaption(ad, "valmiera-2room", { from: 52000, to: 48000 });
		expect(c.split("\n")[0]).toBe("<b>📉 Price drop: 52,000 € → 48,000 € (−8%)</b>");
		expect(c.split("\n")[1].startsWith("<b>48,000 €</b>")).toBe(true);
		expect(c.endsWith(ad.link)).toBe(true);
		expect(formatCaption(ad, "s")).not.toContain("Price");
	});
});
