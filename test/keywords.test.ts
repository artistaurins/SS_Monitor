import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Search } from "../src/filter.ts";
import { runAll, type MonitorEnv } from "../src/index.ts";
import { parseListingRows } from "../src/sslv.ts";
import { Store } from "../src/store.ts";
import { FakeD1, fakeInternet, fixture, FLATS_URL, TOKEN } from "./helpers.ts";

const ADS = parseListingRows(fixture("flats-filtered.html"), FLATS_URL + "filter/");
const WORD = "zzbalkons"; // in no list row
const MAX_PAGES = 6;

let db: FakeD1;
let net: ReturnType<typeof fakeInternet>;
let env: MonitorEnv;
let store: Store;
let logs: string[];
const posts = () => net.sent.filter((s) => s.method.startsWith("send"));
const pageReads = () => net.ssRequests.filter((r) => r.includes("/msg/"));
const adPage = (numId: string | null, text: string) =>
	`<div id="msg_div_msg">${text}<br><table></table></div><span id="tdo_8">1 €</span><a onclick="af('${numId}','lv')">`;
const add = (id: string, words: Partial<Search>) => store.addSearch({ id, url: FLATS_URL, filters: { "Ist.": { min: 2 } }, ...words });
const ads = (where = "1") => db.rows(`SELECT ad_id, gone FROM ads WHERE ${where} ORDER BY rank`);
const runs = async (n: number) => {
	for (let i = 0; i < n; i++) await runAll(env);
};
/** Enough runs for one search to read every ad. */
const ALL = Math.ceil(ADS.length / MAX_PAGES);

beforeEach(async () => {
	db = new FakeD1();
	net = fakeInternet();
	env = { DB: db as unknown as D1Database, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "-100" };
	store = new Store(env.DB);
	await store.init();
	await store.seedSearches([]);
	logs = [];
	for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((s) => void logs.push(String(s)));
	// Every other ad has the word, in its full text only.
	ADS.forEach((a, i) => ((net.pages as Record<string, string>)[a.link] = adPage(a.numId, i % 2 ? "cits" : `ar ${WORD}`)));
});
afterEach(() => vi.unstubAllGlobals());

describe("keywords in the full ad text", () => {
	it("reads at most 6 pages a run, each page once, and never posts ads that were already there", async () => {
		await add("s", { include: [WORD] });
		for (let i = 0; i < ALL + 2; i++) {
			const before = pageReads().length;
			await runAll(env);
			expect(pageReads().length - before).toBeLessThanOrEqual(MAX_PAGES);
		}
		expect(pageReads()).toHaveLength(ADS.length);
		expect(new Set(pageReads()).size).toBe(ADS.length);
		expect(posts()).toEqual([]);
		expect(ads().map((r) => r.ad_id)).toEqual(ADS.filter((_, i) => i % 2 === 0).map((a) => a.id));
		expect(ads("gone <> 0")).toEqual([]);
	});

	it("leaves out ads with an unwanted word in the full text", async () => {
		await add("s", { exclude: [WORD] });
		await runs(ALL + 1);
		expect(ads().map((r) => r.ad_id)).toEqual(ADS.filter((_, i) => i % 2 === 1).map((a) => a.id));
		expect(posts()).toEqual([]);
	});

	it("posts a new ad at once, even while older ones are still being read", async () => {
		await add("s", { include: [WORD] });
		const html = net.pages[FLATS_URL + "filter/"];
		const row = html.match(/<tr id="tr_\d+"[\s\S]*?<\/tr>/)![0];
		net.pages[FLATS_URL + "filter/"] = html.replace(row, "");
		await runAll(env);
		net.pages[FLATS_URL + "filter/"] = html;
		await runAll(env);
		expect(posts()).toHaveLength(1);
		expect(JSON.stringify(posts()[0].payload)).toContain(ADS[0].link);
		expect(JSON.stringify(posts()[0].payload)).not.toContain(WORD); // the full text isn't posted
		await runs(ALL);
		expect(posts()).toHaveLength(1);
	});

	it("shares the page reads between searches", async () => {
		await add("a", { include: [WORD] });
		await add("b", { include: ["zzcits"] });
		await runAll(env);
		const result = db.rows("SELECT last_result FROM searches").map((r) => r.last_result);
		// 3 each; b finds a's 3 in the cache and reads the next 3.
		expect(result).toEqual([`2 ads match, ${ADS.length - 3} still to be read`, `0 ads match, ${ADS.length - 6} still to be read`]);
	});

	it("a failing page doesn't stop the search; a page it can't recognise is tried again a day later", async () => {
		await add("s", { include: [WORD] });
		delete (net.pages as Record<string, string>)[ADS[0].link]; // 404
		const real = fetch;
		vi.stubGlobal("fetch", async (u: string, init?: RequestInit) =>
			u === ADS[2].link ? new Response("busy", { status: 503 }) : real(u, init),
		);
		await runs(ALL + 2);
		expect(pageReads().filter((r) => r.endsWith(ADS[0].link))).toHaveLength(1);
		expect(ads(`ad_id = '${ADS[2].id}'`)).toEqual([{ ad_id: ADS[2].id, gone: 2 }]);
		vi.stubGlobal("fetch", real);
		db.sqlite.exec("UPDATE ad_details SET fetched_at = 1 WHERE fields = 'null'");
		await runs(1);
		expect(pageReads().filter((r) => r.endsWith(ADS[0].link))).toHaveLength(2);
		expect(ads(`ad_id = '${ADS[2].id}'`)).toEqual([{ ad_id: ADS[2].id, gone: 0 }]);
		expect(posts()).toEqual([]);
	});

	it("upgrades a search from the previous version quietly, and re-reads pages cached without the text", async () => {
		await add("s", { include: [WORD] });
		await store.baseline("s", JSON.stringify({ url: FLATS_URL, filters: { "Ist.": { min: 2 } }, include: [WORD], exclude: [] }), [], false);
		await store.saveDetails(ADS[0].id, { Istabas: "2" });
		await runs(ALL + 1);
		expect(posts()).toEqual([]);
		expect(ads()).toHaveLength(Math.ceil(ADS.length / 2));
	});

	it("opens no ad pages for a search without words", async () => {
		await add("s", {});
		await runs(2);
		expect(pageReads()).toEqual([]);
	});
});
