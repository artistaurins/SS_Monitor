import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { categoryFromText, describeFilter, fieldsOf, parseRange, suggestName, type Update } from "../src/bot.ts";
import worker, { type MonitorEnv } from "../src/index.ts";
import { webhookSecret } from "../src/setup.ts";
import { parseFilterForm } from "../src/sslv.ts";
import { AUDI_URL, FakeD1, fakeInternet, fixture, FLATS_URL, TOKEN } from "./helpers.ts";

const OWNER = 42;
let db: FakeD1;
let net: ReturnType<typeof fakeInternet>;
let env: MonitorEnv;

const get = (path = "/") => (worker as any).fetch(new Request(`https://ssmonitor.example.workers.dev${path}`), env) as Promise<Response>;
const post = async (update: Update, secret?: string) =>
	(worker as any).fetch(
		new Request("https://ssmonitor.example.workers.dev/telegram", {
			method: "POST",
			headers: { "X-Telegram-Bot-Api-Secret-Token": secret ?? (await webhookSecret(TOKEN)) },
			body: JSON.stringify(update),
		}),
		env,
	) as Promise<Response>;

const say = (text: string, from = OWNER, chat = { id: from, type: "private" }) =>
	post({ message: { message_id: 1, chat, from: { id: from }, text } });
const lastScreen = () => net.sent.filter((s) => s.method === "sendMessage" || s.method === "editMessageText").at(-1)!.payload;
const buttons = () => lastScreen().reply_markup.inline_keyboard.flat() as { text: string; callback_data: string }[];
const tapData = (data: string, from = OWNER) =>
	post({ callback_query: { id: "cb", from: { id: from }, message: { message_id: 9, chat: { id: from, type: "private" } }, data } });
const tap = (text: string) => {
	const b = buttons().find((x) => x.text === text || x.text === `✓ ${text}`);
	if (!b) throw new Error(`no button "${text}" in: ${buttons().map((x) => x.text).join(" | ")}`);
	return tapData(b.callback_data);
};
const stored = () => db.rows("SELECT search FROM searches ORDER BY num").map((r) => JSON.parse(r.search as string));
const claim = async () => {
	const code = (await (await get()).text()).match(/start=(\w+)/)![1];
	await say(`/start ${code}`);
	net.sent.length = 0;
};

beforeEach(() => {
	db = new FakeD1();
	net = fakeInternet();
	env = { DB: db as unknown as D1Database, TELEGRAM_BOT_TOKEN: TOKEN };
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.unstubAllGlobals());

describe("setup and access", () => {
	it("registers the webhook and links to the bot", async () => {
		const html = await (await get()).text();
		expect(html).toMatch(/https:\/\/t\.me\/my_test_bot\?start=[0-9a-f]{32}/);
		const hook = net.sent.find((s) => s.method === "setWebhook")!.payload;
		expect(hook.url).toBe("https://ssmonitor.example.workers.dev/telegram");
		expect(hook.secret_token).toMatch(/^[0-9a-f]{64}$/);
	});

	it("waits for Telegram to find a new address, then connects", async () => {
		net.telegram.reply = (m) =>
			m === "setWebhook"
				? { ok: false, description: "Bad Request: bad webhook: Failed to resolve host: Temporary failure in name resolution" }
				: { ok: true, result: { username: "my_test_bot" } };
		const waiting = await get();
		expect(waiting.status).toBe(503);
		expect(waiting.headers.get("Refresh")).toBe("30");
		const html = await waiting.text();
		expect(html).toContain("Your bot token works");
		expect(html).not.toContain("start=");
		net.telegram.reply = () => ({ ok: true, result: { username: "my_test_bot" } });
		const done = await get();
		expect(done.headers.has("Refresh")).toBe(false);
		expect(await done.text()).toContain("Open my bot");
	});

	it("says when the token is wrong, and otherwise shows Telegram's reason", async () => {
		net.telegram.reply = () => ({ ok: false, description: "Not Found" });
		expect(await (await get()).text()).toContain("token isn't right");
		net.telegram.reply = (m) => (m === "setWebhook" ? { ok: false, description: "Bad Request: <odd>" } : { ok: true, result: { username: "b" } });
		const html = await (await get()).text();
		expect(html).toContain("Bad Request: &lt;odd&gt;");
		expect(html).not.toContain("token isn't right");
	});

	it("shows a message to send when the button can't open the app", async () => {
		const message = (await (await get()).text()).match(/<code class="copy">(.+?)<\/code>/)![1];
		await say(message);
		expect(lastScreen().text).toContain("all set");
	});

	it("makes the first person with the code the owner, then reveals nothing", async () => {
		const code = (await (await get()).text()).match(/start=(\w+)/)![1];
		await say("/start");
		await say("/start wrong");
		expect(db.rows("SELECT * FROM settings WHERE key = 'owner'")).toEqual([]);
		// Both got directions instead of silence, and nothing secret.
		expect(net.sent.filter((s) => s.payload.text?.includes("isn't connected yet"))).toHaveLength(2);
		expect(lastScreen().text).not.toContain(code);
		await say(`/start ${code}`);
		expect(lastScreen().text).toContain("all set");
		net.sent.length = 0;
		await say(`/start ${code}`, 666);
		expect(net.sent).toEqual([]);
		expect(db.rows("SELECT value FROM settings WHERE key = 'owner'")).toEqual([{ value: "42" }]);
		const html = await (await get()).text();
		expect(html).toContain("Already set up");
		expect(html).not.toContain(code);
		expect(html).not.toContain("t.me");
		expect(net.sent).toEqual([]);
	});

	it("reconnects when the bot token was replaced", async () => {
		await claim();
		env.TELEGRAM_BOT_TOKEN = "2:new";
		await get();
		expect(net.sent.map((s) => s.method)).toContain("setWebhook");
	});

	it("rejects calls without the secret and ignores strangers and groups", async () => {
		await claim();
		expect((await post({ message: { message_id: 1, chat: { id: OWNER, type: "private" }, from: { id: OWNER }, text: "/list" } }, "nope")).status).toBe(403);
		await say("/list", 666);
		await tapData("delyes:1", 666);
		await say("/list", OWNER, { id: -5, type: "group" });
		expect(net.sent).toEqual([]);
		expect(stored()).toHaveLength(2);
	});

	it("explains a missing or wrong token without leaking it", async () => {
		net.telegram.reply = () => ({ ok: false, description: "Unauthorized" });
		const res = await get();
		expect(res.status).toBe(500);
		expect(await res.text()).not.toContain(TOKEN);
		env.TELEGRAM_BOT_TOKEN = "";
		expect(await (await get()).text()).toContain("TELEGRAM_BOT_TOKEN");
		expect((await post({}, "")).status).toBe(403);
	});
});

describe("adding a search", () => {
	beforeEach(claim);

	it("adds a flat search by tapping and typing", async () => {
		await say(`look at ${FLATS_URL}`);
		expect(buttons().map((b) => b.text)).toEqual(expect.arrayContaining(["Cena", "Istabas", "Platība", "Stāvs", "Sērija", "💾 Save"]));
		await tap("Istabas");
		await tap("2");
		expect(buttons().map((b) => b.text)).not.toContain("1"); // "up to" can't be below "from"
		await tap("3");
		await tap("Cena");
		await say("50 000 - 70,000 €");
		await tap("Must not include…");
		await say("bojāt, maiņa");
		await tap("✏️ Name");
		await say("Mans dzīvoklis");
		await tap("💾 Save");
		expect(lastScreen().text).toContain("Saved");
		expect(stored()[2]).toEqual({
			id: "Mans dzīvoklis",
			url: FLATS_URL,
			filters: { "Ist.": { min: 2, max: 3 }, Cena: { min: 50000, max: 70000 } },
			exclude: ["bojāt", "maiņa"],
		});
		expect(db.rows("SELECT * FROM drafts")).toEqual([]);
		expect(net.ssRequests).toEqual([`GET ${FLATS_URL}`]); // ss.lv is read once
	});

	it("adds a car search with a choice, and can undo it", async () => {
		await say(AUDI_URL.replace("https://www.ss.lv/lv/", "ss.lv/ru/"));
		await tap("Dzinējs");
		await tap("Dīzelis");
		await tap("Gads");
		await tap("2016");
		await tap("Any");
		expect(lastScreen().text).toContain("Dzinējs: <b>Dīzelis</b>");
		expect(lastScreen().text).toContain("Gads: <b>from 2016</b>");
		await tap("Dzinējs");
		await tap("Any");
		await tap("💾 Save");
		expect(stored()[2]).toEqual({ id: "audi-a4", url: AUDI_URL, filters: { Gads: { min: 2016 } } });
	});

	it("asks what a single number means", async () => {
		await say(FLATS_URL);
		for (const [answer, shown] of [["Up to 70,000", "up to 70,000"], ["From 70,000", "from 70,000"], ["Exactly 70,000", "70,000"]]) {
			await tap("Cena");
			await say("70 000 €");
			expect(lastScreen().text).toContain("what does 70,000 mean?");
			await tap(answer);
			expect(lastScreen().text).toContain(`Cena: <b>${shown}</b>`);
		}
		await tap("Istabas");
		await say("50"); // more than ss.lv offers, so it is checked here
		await tap("From 50");
		expect(lastScreen().text).toContain("<b>from 50</b>");
	});

	it("explains bad input and keeps waiting", async () => {
		await say(FLATS_URL);
		await tap("Cena");
		await say("cheap");
		expect(lastScreen().text).toContain("didn't understand");
		await say("-70000");
		expect(lastScreen().text).toContain("Cena: <b>up to 70,000</b>");
	});

	it("refuses other sites, single ads and pages without a list", async () => {
		for (const [text, reply] of [
			["https://example.com/lv/x/", "isn't from ss.lv"],
			["https://ss.lv.example.com/lv/x/", "isn't from ss.lv"],
			["https://evil.ss.lv@example.com/x/", "isn't from ss.lv"],
			["https://www.ss.lv/msg/lv/real-estate/flats/valmiera/cheef.html", "single ad"],
			["https://www.ss.lv/lv/real-estate/", "can't find a list"],
			["hello", "Open a category"],
		]) {
			await say(text);
			expect(lastScreen().text, text).toContain(reply);
		}
		expect(net.ssRequests).toEqual(["GET https://www.ss.lv/lv/real-estate/"]);
	});

	it("stops at five searches and ignores outdated menus", async () => {
		for (let i = 0; i < 3; i++) {
			await say(FLATS_URL);
			await tap("💾 Save");
		}
		expect(stored().map((s) => s.id).slice(2)).toEqual(["flats-valmiera", "flats-valmiera-2", "flats-valmiera-3"]);
		await say(FLATS_URL);
		expect(lastScreen().text).toContain("limit");
		await tapData("deadbeef:save");
		expect(lastScreen().text).toContain("out of date");
		expect(stored()).toHaveLength(5);
	});

	it("cancels without saving", async () => {
		await say(FLATS_URL);
		await tap("✖️ Cancel");
		expect(stored()).toHaveLength(2);
		expect(db.rows("SELECT * FROM drafts")).toEqual([]);
	});

	it("keeps every button within Telegram's limits", async () => {
		await say(AUDI_URL);
		for (const field of ["Gads", "Krāsa", "Tilpums"]) {
			await tap(field);
			expect(buttons().length).toBeLessThanOrEqual(100);
			for (const b of buttons()) expect(new TextEncoder().encode(b.callback_data).length).toBeLessThanOrEqual(64);
			await tap("‹ Back");
		}
	});
});

describe("managing searches", () => {
	beforeEach(claim);

	it("lists the imported searches", async () => {
		await say("/list");
		expect(lastScreen().text).toContain("Valmiera-2istabu-dzivokli");
		expect(lastScreen().text).toContain("Tilpums: <b>from 3</b>");
	});

	it("deletes only after confirming, and it stays deleted", async () => {
		await say("/list");
		await tapData("del:2");
		expect(stored()).toHaveLength(2);
		await tap("Keep it");
		await tapData("del:2");
		await tap("🗑 Yes, delete");
		expect(stored().map((s) => s.id)).toEqual(["Valmiera-2istabu-dzivokli"]);
		await say("/list");
		expect(stored()).toHaveLength(1);
	});

	it("edits a search; renaming alone keeps filters and tracked ads", async () => {
		const before = stored()[1];
		db.sqlite.exec("INSERT INTO tracked_searches VALUES ('Audi-A4-2016', 'cfg', 1, 0)");
		await say("/list");
		await tap("✏️ Audi-A4-2016");
		expect(lastScreen().text).toContain("Ātrumkārba: <b>Automāt</b>");
		await tap("✏️ Name");
		await say("A4");
		await tap("💾 Save");
		expect(JSON.stringify(stored()[1])).toBe(JSON.stringify({ ...before, id: "A4" }));
		expect(db.rows("SELECT search_id FROM tracked_searches")).toEqual([{ search_id: "A4" }]);
	});

	it("refuses a name that is taken", async () => {
		await say(FLATS_URL);
		await tap("✏️ Name");
		await say("Audi-A4-2016");
		await tap("💾 Save");
		expect(lastScreen().text).toContain("already has that name");
		expect(stored()).toHaveLength(2);
	});
});

describe("test alert", () => {
	beforeEach(claim);
	const texts = () => net.sent.filter((s) => s.method === "sendMessage").map((s) => [String(s.payload.chat_id), s.payload.text.split("\n")[0]]);

	it("goes to the channel, and the owner gets a confirmation", async () => {
		env.TELEGRAM_CHAT_ID = "-100";
		await say("/help");
		net.sent.length = 0;
		await tapData("test");
		expect(texts()).toEqual([["-100", "🔔 <b>Test alert</b>"], ["42", "✅ Test alert sent. Look for it in your channel."]]);
	});

	it("goes to the chat when there's no channel", async () => {
		await say("/test");
		expect(texts()).toEqual([["42", "🔔 <b>Test alert</b>"]]);
	});

	it("explains why it can't be delivered", async () => {
		env.TELEGRAM_CHAT_ID = "-100";
		net.telegram.reply = (_m, p) => (p.chat_id === "-100" ? { ok: false, description: "Bad Request: chat not found" } : { ok: true });
		await say("/test");
		expect(lastScreen().chat_id).toBe("42");
		expect(lastScreen().text).toContain("chat not found");
	});

	it("is offered after setup and in /help, and updates the command menu", async () => {
		await say("/start");
		expect(buttons().map((b) => b.callback_data)).toEqual(["test"]);
		const commands = net.sent.find((s) => s.method === "setMyCommands")!.payload.commands.map((c: any) => c.command);
		expect(commands).toEqual(["add", "list", "test", "help"]);
	});

	it("is for the owner only", async () => {
		await say("/test", 666);
		await tapData("test", 666);
		expect(net.sent).toEqual([]);
	});
});

describe("always answers", () => {
	beforeEach(claim);

	it("says so when the database is down", async () => {
		db.before = () => {
			throw new Error("D1_ERROR: internal error");
		};
		expect((await say("/list")).status).toBe(200);
		expect(lastScreen().text).toContain("can't reach my database");
		await tapData("edit:1");
		expect(net.sent.at(-1)!.method).toBe("answerCallbackQuery");
		net.sent.length = 0;
		await say("/list", OWNER, { id: -5, type: "group" });
		expect(net.sent).toEqual([]);
	});

	it("fits /list in one message, whatever the searches contain", async () => {
		const words = Array.from({ length: 60 }, (_, i) => `<vārds ${i} & garš>`);
		for (let n = 3; n <= 5; n++) {
			db.sqlite.prepare("INSERT INTO searches (id, search, created_at) VALUES (?, ?, 1)").run(`s${n}`, JSON.stringify({ id: `s${n}`, url: FLATS_URL, include: words, exclude: words }));
		}
		await say("/list");
		expect(lastScreen().text.length).toBeLessThanOrEqual(4096);
		expect(lastScreen().text).toContain("…</b>");
		for (const s of stored()) expect(lastScreen().text).toContain(`<b>${s.id}</b>`);
		expect(buttons()).toHaveLength(10);
	});

	it("refuses overlong word lists", async () => {
		await say(FLATS_URL);
		await tap("Must not include…");
		await say("x".repeat(401));
		expect(lastScreen().text).toContain("too long");
		await say("bojāt");
		expect(lastScreen().text).toContain("bojāt");
	});
});

describe("bot helpers", () => {
	it("parses ranges", () => {
		expect(parseRange("50000-70000")).toEqual({ min: 50000, max: 70000 });
		expect(parseRange("50.000 – 70.000")).toEqual({ min: 50000, max: 70000 });
		expect(parseRange("2,5-")).toEqual({ min: 2.5 });
		expect(parseRange("-70 000 EUR")).toEqual({ max: 70000 });
		for (const max of ["līdz 70000", "Up to 70,000", "<70000", "max 70000 €", "≤ 70 000"]) expect(parseRange(max), max).toEqual({ max: 70000 });
		for (const min of ["no 50000", "From 50,000", ">50000", "50000+", "vismaz 50000"]) expect(parseRange(min), min).toEqual({ min: 50000 });
		for (const both of ["no 2 līdz 4", "2 to 4", "2..4", "from 2 to 4", "no 2-4"]) expect(parseRange(both), both).toEqual({ min: 2, max: 4 });
		for (const bad of ["", "-", "70000", "a-b", "5-2", "1-2-3", "no", "līdz", "no 5 līdz 2", "<a"]) expect(parseRange(bad), bad).toBeNull();
	});

	it("reads category links", () => {
		expect(categoryFromText("https://m.ss.lv/lv/transport/cars/audi/a4/sell/page3.html?x=1")).toBe(AUDI_URL);
		expect(categoryFromText("no link")).toBeNull();
	});

	it("names and describes searches", () => {
		expect(suggestName(FLATS_URL, [])).toBe("flats-valmiera");
		expect(describeFilter({ min: 2016, max: 2019 })).toBe("2016–2019");
		expect(describeFilter({ max: 70000 })).toBe("up to 70,000");
	});

	it("offers every labelled form field", () => {
		const fields = fieldsOf(parseFilterForm(fixture("audi-category.html")));
		expect(fields.map((f) => `${f.label}:${f.kind}`)).toEqual([
			"Cena:range", "Gads:range", "Tilpums:range", "Dzinējs:choice", "Ātrumkārba:choice", "Virsbuve:choice", "Krāsa:choice",
		]);
	});
});
