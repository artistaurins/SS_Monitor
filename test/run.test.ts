import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import searchesJson from "../searches.json";
import { runAll, type MonitorEnv } from "../src/index.ts";
import { Store, withRetry } from "../src/store.ts";
import { FakeD1, fakeInternet, FLATS_URL, TOKEN } from "./helpers.ts";

let db: FakeD1;
let net: ReturnType<typeof fakeInternet>;
let env: MonitorEnv;
let logs: string[];
const posts = () => net.sent.filter((s) => s.method.startsWith("send"));
const D1_FAULT = "D1_ERROR: internal error; reference = e_test";

beforeEach(() => {
	db = new FakeD1();
	net = fakeInternet();
	env = { DB: db as unknown as D1Database, TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: "-100" };
	logs = [];
	for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation((s) => void logs.push(String(s)));
});
afterEach(() => vi.unstubAllGlobals());

describe("scheduled run", () => {
	it("imports searches.json once, baselines quietly, then stays quiet", async () => {
		await runAll(env);
		expect(logs.filter((l) => l.includes("baseline saved"))).toHaveLength(2);
		logs.length = 0;
		await runAll(env);
		expect(logs).toHaveLength(2);
		for (const l of logs) expect(l).toContain("0 new, 0 changed, 0 sent, 0 left quietly");
		expect(posts()).toEqual([]);
	});

	it("keeps the state written by the previous version: same config, nothing reposted", async () => {
		await runAll(env);
		// Exactly how the previous version stored a search's config.
		for (const s of searchesJson) {
			const config = JSON.stringify({ url: s.url, filters: s.filters, include: [], exclude: [] });
			expect(db.sqlite.prepare("SELECT config FROM tracked_searches WHERE search_id = ?").get(s.id)).toEqual({ config });
		}
	});

	it("posts new ads, price changes and returning ads to the channel", async () => {
		await runAll(env);
		const [a, b, c] = db.rows("SELECT ad_id FROM ads WHERE search_id = 'Valmiera-2istabu-dzivokli' AND price > 0 ORDER BY rank").map((r) => r.ad_id);
		db.sqlite.exec(`DELETE FROM ads WHERE ad_id = '${a}'; UPDATE ads SET price = price * 2 WHERE ad_id = '${b}'; UPDATE ads SET gone = 1 WHERE ad_id = '${c}'`);
		await runAll(env);
		const text = posts().map((p) => p.payload.caption ?? p.payload.text).join("\n");
		expect(posts()).toHaveLength(3);
		expect(posts().every((p) => p.payload.chat_id === "-100")).toBe(true);
		expect(text).toContain("New listing");
		expect(text).toContain("Price drop");
		expect(text).toContain("Matches your filters again");
	});

	it("counts an ad as gone after two scans without it", async () => {
		await runAll(env);
		db.sqlite.exec("INSERT INTO ads SELECT search_id, 'sold', num_id, title, link, photo, price, 999, first_seen, last_seen, 0, 0 FROM ads WHERE search_id LIKE 'Valm%' LIMIT 1");
		const sold = () => db.rows("SELECT missing, gone FROM ads WHERE ad_id = 'sold'")[0];
		await runAll(env);
		expect(sold()).toEqual({ missing: 1, gone: 0 });
		await runAll(env);
		expect(sold()).toEqual({ missing: 0, gone: 1 });
		expect(posts()).toEqual([]);
	});

	it("takes turns when there are more searches than fit in a run", async () => {
		const store = new Store(env.DB);
		await store.init();
		await store.seedSearches([]);
		for (let i = 1; i <= 5; i++) await store.addSearch({ id: `s${i}`, url: FLATS_URL, filters: { "Ist.": { min: 2 } } });
		vi.useFakeTimers({ toFake: ["Date"] });
		const scanned: string[][] = [];
		for (let run = 0; run < 9; run++) {
			logs.length = 0;
			vi.setSystemTime(Date.now() + 300_000);
			await runAll(env);
			scanned.push(logs.map((l) => l.slice(1, 3)));
		}
		vi.useRealTimers();
		for (const run of scanned) expect(new Set(run).size).toBe(2);
		// Every search is seen at least once in any three runs in a row (15 minutes).
		for (let i = 0; i + 3 <= scanned.length; i++) expect(new Set(scanned.slice(i, i + 3).flat()).size).toBe(5);
	});

	it("does nothing until someone owns the bot, if there's no channel", async () => {
		delete env.TELEGRAM_CHAT_ID;
		await runAll(env);
		expect(net.ssRequests).toEqual([]);
		await new Store(env.DB).setSetting("owner", "42");
		await runAll(env);
		db.sqlite.exec("DELETE FROM ads WHERE rank = 0");
		await runAll(env);
		expect(posts().map((p) => p.payload.chat_id)).toEqual(["42", "42"]);
	});

	it("needs only two database calls and three ss.lv requests per search when nothing changed", async () => {
		await runAll(env);
		db.calls = 0;
		net.ssRequests.length = 0;
		await runAll(env);
		expect(db.calls).toBe(2);
		// No category page: the saved filter is posted straight away.
		expect(net.ssRequests).toHaveLength(4); // the fake site skips the extra redirect
		expect(net.ssRequests.every((r) => r.endsWith("/filter/"))).toBe(true);
	});

	it("adds the new table to a database from the previous version, without a new baseline", async () => {
		await runAll(env);
		db.sqlite.exec("DROP TABLE site_filters");
		logs.length = 0;
		await runAll(env);
		expect(logs).toHaveLength(2);
		for (const l of logs) expect(l).toContain("0 new, 0 changed, 0 sent, 0 left quietly");
		expect(db.rows("SELECT * FROM site_filters")).toHaveLength(2);
	});

	it("reads the form again when a saved filter no longer applies, or is a day old", async () => {
		await runAll(env);
		const saved = () => db.rows("SELECT filter, saved_at FROM site_filters WHERE search_id LIKE 'Valm%'")[0];
		const good = saved().filter;
		db.sqlite.exec(`UPDATE site_filters SET filter = replace(filter, 'topt[1][min]', 'topt[99][min]')`);
		logs.length = 0;
		await runAll(env);
		expect(logs.join()).not.toContain("FALLBACK");
		expect(logs.join()).not.toContain("baseline");
		expect(saved().filter).toBe(good);
		db.sqlite.exec("UPDATE site_filters SET saved_at = 1");
		await runAll(env);
		expect(saved().saved_at).toBeGreaterThan(1);
	});

	it("doesn't post a refused filter twice before falling back", async () => {
		await runAll(env);
		net.pages[FLATS_URL + "filter/"] = net.pages[FLATS_URL];
		net.ssRequests.length = 0;
		logs.length = 0;
		await runAll(env);
		expect(logs.find((l) => l.startsWith("[Valmiera"))).toContain("FALLBACK");
		expect(net.ssRequests.filter((r) => r === `POST ${FLATS_URL}filter/`)).toHaveLength(1);
		expect(posts()).toEqual([]);
	});

	it("uses a changed filter at once, not the saved one", async () => {
		await runAll(env);
		db.sqlite.exec(`UPDATE searches SET search = replace(search, '"min":2}', '"min":3}') WHERE id LIKE 'Valm%'`);
		net.ssRequests.length = 0;
		await runAll(env);
		expect(net.ssRequests).toContain(`GET ${FLATS_URL}`);
		expect(net.ssRequests).not.toContain(`GET ${FLATS_URL.replace(/lv\/real.*/, "lv/transport/cars/audi/a4/sell/")}`);
	});
});

describe("database faults", () => {
	it("gets past a brief fault on every call", async () => {
		let n = 0;
		db.before = () => {
			if (n++ % 2 === 0) throw new Error(D1_FAULT);
		};
		await runAll(env);
		expect(logs.filter((l) => l.includes("baseline saved"))).toHaveLength(2);
	});

	it("gives up after three tries and never retries real mistakes", async () => {
		let n = 0;
		const failing = (msg: string) => async () => {
			n++;
			throw new Error(msg);
		};
		await expect(withRetry(failing(D1_FAULT), [0, 0])).rejects.toThrow("internal error");
		expect(n).toBe(3);
		n = 0;
		await expect(withRetry(failing("D1_ERROR: no such table: x"), [0, 0])).rejects.toThrow("no such table");
		expect(n).toBe(1);
	});

	it("doesn't fail the run when only the cleanup fails", async () => {
		db.before = (sql) => {
			if (sql.some((s) => s.startsWith("DELETE FROM ad_details"))) throw new Error("D1_ERROR: broken");
		};
		await expect(runAll(env)).resolves.toBeUndefined();
		expect(logs.at(-1)).toContain("cleanup:");
	});

	it("never leaves a baseline without its ads", async () => {
		const real = db.sqlite.prepare.bind(db.sqlite);
		db.sqlite.prepare = (sql: string) => {
			if (sql.startsWith("INSERT INTO tracked_searches")) throw new Error("D1_ERROR: broken");
			return real(sql);
		};
		await expect(runAll(env)).rejects.toThrow("all 2 searches failed");
		expect(db.rows("SELECT * FROM ads")).toEqual([]);
		db.sqlite.prepare = real;
		await runAll(env);
		expect(posts()).toEqual([]);
		expect(db.rows("SELECT * FROM ads").length).toBeGreaterThan(0);
	});
});
