import { validateSearches, type FieldFilter, type Range, type Search } from "./filter.ts";
import { cleanText, USER_AGENT } from "./listing.ts";
import { buildSiteFilter, categoryUrl, labelMatches, parseFilterForm, type FormControl } from "./sslv.ts";
import type { Store, StoredSearch } from "./store.ts";
import { COMMANDS } from "./setup.ts";
import { call, escapeHtml } from "./telegram.ts";

/** More would leave each search waiting too long between scans (see SEARCHES_PER_RUN). */
export const MAX_SEARCHES = 5;
const MAX_NAME_LENGTH = 40;
/** Longest typed filter text or word list, so every menu fits in one message. */
const MAX_TYPED_LENGTH = 400;
/** Telegram allows 4096 characters per message. */
const MAX_LIST_LENGTH = 4000;
/** Telegram allows 100 buttons per message. */
const OPTIONS_PER_PAGE = 40;

// ─── Telegram updates ────────────────────────────────────────────────────────

interface Chat {
	id: number;
	type: string;
}
interface Message {
	message_id: number;
	chat: Chat;
	from?: { id: number };
	text?: string;
}
export interface Update {
	message?: Message;
	callback_query?: { id: string; from: { id: number }; message?: Message; data?: string };
}

type Button = { text: string; callback_data: string };
type Keyboard = Button[][];

/** A problem to explain to the user in the chat. */
class UserError extends Error {}

class Chatter {
	constructor(
		private token: string,
		readonly chatId: string,
		/** Where alerts go, if not to this chat. */
		readonly channel?: string,
	) {}

	/** Sends a test alert where real ones go; returns Telegram's reason if that fails. */
	async testAlert(): Promise<string | null> {
		const r = await call(this.token, "sendMessage", {
			chat_id: this.channel ?? this.chatId,
			text: "🔔 <b>Test alert</b>\nIt works. New ads and price changes from ss.lv will arrive here.",
			parse_mode: "HTML",
		});
		return r.ok ? null : (r.description ?? "unknown reason");
	}

	/** Keeps the bot's command menu current after an update. */
	async refreshCommands(): Promise<void> {
		await call(this.token, "setMyCommands", { commands: COMMANDS });
	}

	async send(text: string, keyboard?: Keyboard): Promise<void> {
		await this.post("sendMessage", { text }, keyboard);
	}

	/** Replace the tapped message. Telegram refuses edits that change nothing; that's fine. */
	async edit(messageId: number, text: string, keyboard?: Keyboard): Promise<void> {
		await this.post("editMessageText", { message_id: messageId, text }, keyboard);
	}

	async answer(callbackId: string, text?: string): Promise<void> {
		await call(this.token, "answerCallbackQuery", { callback_query_id: callbackId, text });
	}

	private async post(method: string, payload: Record<string, unknown>, keyboard: Keyboard = []): Promise<void> {
		const r = await call(this.token, method, {
			chat_id: this.chatId,
			parse_mode: "HTML",
			link_preview_options: { is_disabled: true },
			reply_markup: { inline_keyboard: keyboard },
			...payload,
		});
		if (!r.ok && !/message is not modified/.test(r.description ?? "")) throw new Error(`Telegram ${method} failed: ${r.description}`);
	}
}

// ─── Drafts ──────────────────────────────────────────────────────────────────

/** One filter of the category's form, as offered in the menu. */
export interface Field {
	label: string;
	/** Key to store in `filters`. */
	key: string;
	kind: "range" | "choice" | "text";
	/** Values to tap; empty when the value is typed. */
	options: string[];
}

type Waiting = { for: "field"; field: number } | { for: "include" | "exclude" | "name" };

export interface Draft {
	/** Part of every button's data, so buttons of an older menu are recognised. */
	token: string;
	/** Set when an existing search is being edited. */
	editing?: { num: number; id: string };
	search: Search;
	controls: FormControl[];
	/** What the next typed message is for. */
	waiting?: Waiting;
}

/** Form labels → the list column names, so the fallback scan can check them without opening every ad. */
const COLUMN_NAMES: Record<string, string> = { Istabas: "Ist.", Platība: "m²" };

const numbers = (c: FormControl) =>
	c.options
		.filter((o) => o.value !== "" && Number.isFinite(Number(o.value.replace(",", "."))))
		.map((o) => o.value)
		.sort((a, b) => Number(a.replace(",", ".")) - Number(b.replace(",", ".")));

export function fieldsOf(controls: FormControl[], filters: Record<string, FieldFilter> = {}): Field[] {
	const fields: Field[] = [];
	for (const label of new Set(controls.map((c) => c.label))) {
		const group = controls.filter((c) => c.label === label);
		// Keep the name an existing filter already uses, so editing doesn't duplicate it.
		const key = Object.keys(filters).find((k) => labelMatches(k, label)) ?? COLUMN_NAMES[label] ?? label;
		const single = group.find((c) => c.kind === "single");
		if (single) {
			const options = single.options.filter((o) => o.value !== "" && o.text).map((o) => o.text);
			if (single.type === "text") fields.push({ label, key, kind: "text", options: [] });
			else if (options.length) fields.push({ label, key, kind: "choice", options });
			continue;
		}
		const min = group.find((c) => c.kind === "min");
		const max = group.find((c) => c.kind === "max");
		if (!min || !max) continue;
		const options = min.type === "select" ? numbers(min) : [];
		if (min.type === "select" && options.length === 0) continue;
		fields.push({ label, key, kind: "range", options });
	}
	return fields;
}

// ─── Reading what the user typed ─────────────────────────────────────────────

/** The category address in a message, normalised to the Latvian desktop site; null if there's no link. */
export function categoryFromText(text: string): string | null {
	const m = text.match(/(?:https?:\/\/)?(?:[\w-]+\.)*[\w-]+\.[a-z]{2,}(?::\d+)?\/[^\s]*/i);
	if (!m) return null;
	let u: URL;
	try {
		u = new URL(/^https?:/i.test(m[0]) ? m[0] : `https://${m[0]}`);
	} catch {
		return null;
	}
	const site = u.hostname.match(/^(?:www\.|m\.)?(ss\.(?:lv|com))$/)?.[1];
	if (!site) throw new UserError("That link isn't from ss.lv. Open a category on ss.lv and send me its address.");
	if (u.pathname.startsWith("/msg/")) {
		throw new UserError("That's a link to a single ad. Go back to the list of ads and send me that page's address.");
	}
	const path = u.pathname.replace(/^\/(?:ru|en)\//, "/lv/");
	return categoryUrl(`https://www.${site}${path}`);
}

function parseAmount(s: string): number | undefined {
	const t = s.replace(/[\s€]|eur/gi, "");
	if (t === "") return undefined;
	// 50,000 and 50.000 are thousands; 2,5 and 2.5 are decimals.
	const plain = /^\d{1,3}([.,]\d{3})+$/.test(t) ? t.replace(/[.,]/g, "") : t.replace(",", ".");
	return /^\d+(\.\d+)?$/.test(plain) ? Number(plain) : NaN;
}

/** One number on its own, which could be meant as a minimum or a maximum. */
export function parseSingle(text: string): number | null {
	const n = parseAmount(text);
	return n === undefined || Number.isNaN(n) ? null : n;
}

/**
 * "50000-70000", "50000-" (at least) or "-70000" (at most). Also understands "70000+",
 * "<70000", ">50000" and the words up to / from / to, in English and Latvian.
 */
export function parseRange(text: string): Range | null {
	const plain = text
		.trim()
		.toLowerCase()
		.replace(/^(?:up to|max\.?|līdz|lidz|ne vairāk kā|<=?|≤)\s*(?=\d)/, "-")
		.replace(/^(?:from|min\.?|no|vismaz|at least|>=?|≥)\s*(\d.*)$/, (_, rest: string) => (/[-–—]|\d\s*(?:to|līdz|lidz)\s*\d/.test(rest) ? rest : `${rest}-`))
		.replace(/(\d)\s*\+$/, "$1-")
		.replace(/(\d\s*€?)\s*(?:to|līdz|lidz|\.\.+)\s*(?=\d)/, "$1-");
	const parts = plain.split(/\s*[-–—]\s*/);
	if (parts.length !== 2) return null;
	const [min, max] = parts.map(parseAmount);
	if (Number.isNaN(min) || Number.isNaN(max) || (min === undefined && max === undefined)) return null;
	if (min !== undefined && max !== undefined && min > max) return null;
	return { ...(min !== undefined && { min }), ...(max !== undefined && { max }) };
}

const parseWords = (text: string) => [...new Set(text.split(",").map((w) => w.trim()).filter(Boolean))];

/** "…/flats/valmiera-and-reg/valmiera/sell/" → "flats-valmiera". */
export function suggestName(url: string, taken: string[]): string {
	const parts = new URL(url).pathname
		.split("/")
		.filter((p) => p && p !== "lv" && p !== "sell" && !p.endsWith("-and-reg"));
	const base = parts.slice(-2).join("-").slice(0, MAX_NAME_LENGTH - 3) || "search";
	let name = base;
	for (let n = 2; taken.includes(name); n++) name = `${base}-${n}`;
	return name;
}

// ─── Texts and menus ─────────────────────────────────────────────────────────

// Years must not become "2,016".
const fmt = (n: number) => (n >= 10000 ? n.toLocaleString("en-US") : String(n));

export function describeFilter(f: FieldFilter): string {
	if (typeof f === "string") return f;
	if (f.min !== undefined && f.max !== undefined) return f.min === f.max ? fmt(f.min) : `${fmt(f.min)}–${fmt(f.max)}`;
	if (f.min !== undefined) return `from ${fmt(f.min)}`;
	return f.max !== undefined ? `up to ${fmt(f.max)}` : "any";
}

const shorten = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function describeSearch(s: Search, maxValue = Infinity): string[] {
	const line = (label: string, value: string) => `• ${escapeHtml(label)}: <b>${escapeHtml(shorten(value, maxValue))}</b>`;
	const lines = Object.entries(s.filters ?? {}).map(([k, f]) => line(k, describeFilter(f)));
	if (s.include?.length) lines.push(line("Must include", s.include.join(", ")));
	if (s.exclude?.length) lines.push(line("Must not include", s.exclude.join(", ")));
	return lines;
}

const HELP = `I watch ss.lv and tell you about new ads, price changes and renewed ads.

<b>Add a search:</b> open a category on ss.lv, such as flats for sale in your town, and send me its address. Then choose filters with the buttons.

/list – show, edit or delete your searches
/test – send a test alert
/help – show this message`;

const TEST_BUTTON: Keyboard = [[{ text: "🔔 Send a test alert", callback_data: "test" }]];

const NOT_CONNECTED = `This monitor isn't connected yet, so I can't do anything here.

If it's yours, open your Worker's address in a browser (Cloudflare dashboard → Workers & Pages → ssmonitor, or the name you chose → Visit) and use the button or the message shown there.`;

const ASK_FOR_LINK = "Open a category on ss.lv, such as flats for sale in your town, and send me its address.";

const rowsOf = (buttons: Button[], perRow: number): Keyboard =>
	Array.from({ length: Math.ceil(buttons.length / perRow) }, (_, i) => buttons.slice(i * perRow, (i + 1) * perRow));

type Screen = [text: string, keyboard: Keyboard];

function menu(d: Draft): Screen {
	const b = (text: string, action: string): Button => ({ text, callback_data: `${d.token}:${action}` });
	const filters = d.search.filters ?? {};
	const lines = describeSearch(d.search);
	const text = [
		`🔎 <b>${escapeHtml(d.search.id)}</b>`,
		escapeHtml(d.search.url),
		"",
		...(lines.length ? lines : ["No filters yet: every ad in this category matches."]),
		"",
		"Tap a filter to change it, then tap Save.",
	].join("\n");
	const fields = fieldsOf(d.controls, filters).map((f, i) => b(`${filters[f.key] === undefined ? "" : "✓ "}${f.label}`, `f:${i}`));
	return [
		text,
		[
			...rowsOf(fields, 2),
			[b("Must include…", "include"), b("Must not include…", "exclude")],
			[b("✏️ Name", "name"), b("✖️ Cancel", "cancel"), b("💾 Save", "save")],
		],
	];
}

function choices(d: Draft, fieldIndex: number, side: "min" | "max" | "pick", page = 0): Screen {
	const b = (text: string, action: string): Button => ({ text, callback_data: `${d.token}:${action}` });
	const field = fieldsOf(d.controls, d.search.filters)[fieldIndex];
	const current = d.search.filters?.[field.key];
	const min = side === "max" && current && typeof current === "object" ? current.min : undefined;
	const all = field.options
		.map((text, i) => ({ text, i }))
		.filter((o) => min === undefined || Number(o.text.replace(",", ".")) >= min);
	const shown = all.slice(page * OPTIONS_PER_PAGE, (page + 1) * OPTIONS_PER_PAGE);
	const nav: Button[] = [];
	if (page > 0) nav.push(b("‹ Previous", `p:${fieldIndex}:${side}:${page - 1}`));
	if (all.length > (page + 1) * OPTIONS_PER_PAGE) nav.push(b("More ›", `p:${fieldIndex}:${side}:${page + 1}`));
	const title = { min: "from", max: "up to", pick: "choose one" }[side];
	const hint = side === "pick" ? "" : "\n\nOr type a range, such as <code>2-4</code>, <code>2-</code> or <code>-4</code>.";
	return [
		`<b>${escapeHtml(field.label)}</b>: ${title}${hint}`,
		[
			...rowsOf(shown.map((o) => b(o.text, `v:${fieldIndex}:${side}:${o.i}`)), side === "pick" ? 2 : 4),
			...(nav.length ? [nav] : []),
			[b("Any", `v:${fieldIndex}:${side}:any`), b("‹ Back", "menu")],
		],
	];
}

function askFor(d: Draft, what: Waiting): Screen {
	const b = (text: string, action: string): Button => ({ text, callback_data: `${d.token}:${action}` });
	const back = b("‹ Back", "menu");
	if (what.for === "field") {
		const field = fieldsOf(d.controls, d.search.filters)[what.field];
		const text =
			field.kind === "range"
				? `<b>${escapeHtml(field.label)}</b>: type a range.\n\n<code>50-70</code> is from 50 to 70, <code>50-</code> is 50 or more, <code>-70</code> is 70 or less.`
				: `<b>${escapeHtml(field.label)}</b>: type the text to look for.`;
		return [text, [[b("Any", `v:${what.field}:pick:any`), back]]];
	}
	if (what.for === "name") return ["Type a name for this search. It is shown in every alert.", [[back]]];
	const kind = what.for === "include" ? "that <b>must all</b> appear in an ad" : "that must <b>not</b> appear in an ad";
	return [`Type the words ${kind}, separated by commas.`, [[b("No words", `clear:${what.for}`), back]]];
}

const ago = (t: number, now: number) => {
	const min = Math.round((now - t) / 60000);
	return min < 1 ? "just now" : min < 120 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
};

function listScreen(searches: StoredSearch[]): Screen {
	if (searches.length === 0) return [`You have no searches yet.\n\n${ASK_FOR_LINK}`, []];
	const now = Date.now();
	const render = (maxValue: number) => searches.map(({ search, lastScan, lastOk, lastResult }) => {
		const status = lastScan === null ? "⏳ First check is within a few minutes" : `${lastOk ? "✅" : "⚠️"} ${ago(lastScan, now)}: ${escapeHtml((lastResult ?? "").slice(0, 200))}`;
		const details = maxValue > 0 ? [escapeHtml(search.url), ...describeSearch(search, maxValue)] : [];
		return [`🔎 <b>${escapeHtml(search.id)}</b>`, ...details, status].join("\n");
	}).join("\n\n");
	// Shorten long word lists, then leave the details out, until it fits in one message.
	const text = [Infinity, 80, 0].map(render).find((t) => t.length <= MAX_LIST_LENGTH) ?? render(0);
	return [
		text,
		searches.map(({ num, search }) => [
			{ text: `✏️ ${search.id}`, callback_data: `edit:${num}` },
			{ text: "🗑 Delete", callback_data: `del:${num}` },
		]),
	];
}

// ─── Conversation ────────────────────────────────────────────────────────────

/** Reads the category's filter form; the draft keeps it, so ss.lv is asked once per search. */
async function loadControls(url: string): Promise<FormControl[]> {
	const res = await fetch(url, {
		headers: { "User-Agent": USER_AGENT, Accept: "text/html", "Accept-Language": "lv,en;q=0.8" },
		redirect: "manual",
	});
	const html = await res.text();
	if (res.status >= 500 || res.status === 429) throw new UserError("ss.lv isn't answering right now. Try again in a few minutes.");
	if (!res.ok || !html.includes('id="head_line"')) {
		throw new UserError(
			"I can't find a list of ads on that page. Go further into the category, until you see the ads themselves, and send me that address.",
		);
	}
	// Labels and choices are all that's needed later.
	return parseFilterForm(html).map((c) => ({ ...c, label: cleanText(c.label) }));
}

const newToken = () => crypto.randomUUID().slice(0, 8);

function setFilter(search: Search, key: string, filter: FieldFilter | undefined): void {
	const filters = { ...search.filters };
	if (filter === undefined) delete filters[key];
	else filters[key] = filter;
	search.filters = filters;
}

/** Throws a UserError if ss.lv's form can't express the draft's filters. */
function check(d: Draft): void {
	try {
		validateSearches([d.search]);
		buildSiteFilter(d.controls, d.search.filters ?? {});
	} catch (err) {
		throw new UserError(`That doesn't work: ${(err as Error).message}`);
	}
}

async function startDraft(url: string, store: Store, chat: Chatter): Promise<void> {
	const searches = await store.listSearches();
	if (searches.length >= MAX_SEARCHES) {
		throw new UserError(`You already have ${MAX_SEARCHES} searches, which is the limit. Delete one with /list first.`);
	}
	const draft: Draft = {
		token: newToken(),
		search: { id: suggestName(url, searches.map((s) => s.search.id)), url, filters: {} },
		controls: await loadControls(url),
	};
	await store.saveDraft(chat.chatId, draft);
	await chat.send(...menu(draft));
}

async function save(d: Draft, store: Store, chat: Chatter, messageId: number): Promise<void> {
	check(d);
	const others = (await store.listSearches()).filter((s) => s.num !== d.editing?.num);
	if (others.some((s) => s.search.id === d.search.id)) throw new UserError("Another search already has that name. Change the name, then save.");
	if (d.editing) {
		await store.updateSearch(d.editing.num, d.editing.id, d.search);
	} else {
		if (others.length >= MAX_SEARCHES) throw new UserError(`You already have ${MAX_SEARCHES} searches, which is the limit.`);
		await store.addSearch(d.search);
	}
	await store.deleteDraft(chat.chatId);
	const next = d.editing
		? "If you changed the filters, the next check quietly remembers the ads that match now. After that I'll post what's new."
		: "The first check, within a few minutes, quietly remembers the ads that are already there. After that I'll post what's new.";
	await chat.edit(messageId, [`✅ Saved <b>${escapeHtml(d.search.id)}</b>`, ...describeSearch(d.search), "", next].join("\n"));
}

/** Buttons under /list: "edit:7", "del:7", "delyes:7", "list". Returns false for any other button. */
async function listButton(data: string, messageId: number, store: Store, chat: Chatter): Promise<boolean> {
	const [action, arg] = data.split(":");
	if (!["edit", "del", "delyes", "list"].includes(action)) return false;
	const searches = await store.listSearches();
	const target = searches.find((s) => s.num === Number(arg));
	if (action === "list" || !target) {
		await chat.edit(messageId, ...listScreen(searches));
	} else if (action === "del") {
		await chat.edit(messageId, `Delete <b>${escapeHtml(target.search.id)}</b>? I'll stop watching it and forget its ads.`, [
			[
				{ text: "🗑 Yes, delete", callback_data: `delyes:${target.num}` },
				{ text: "Keep it", callback_data: "list" },
			],
		]);
	} else if (action === "delyes") {
		await store.deleteSearch(target.num, target.search.id);
		await chat.edit(messageId, ...listScreen(searches.filter((s) => s !== target)));
	} else {
		const draft: Draft = {
			token: newToken(),
			editing: { num: target.num, id: target.search.id },
			search: target.search,
			controls: await loadControls(categoryUrl(target.search.url)),
		};
		await store.saveDraft(chat.chatId, draft);
		await chat.send(...menu(draft));
	}
	return true;
}

/** Buttons of the add/edit menu. */
async function draftButton(d: Draft, action: string, args: string[], messageId: number, store: Store, chat: Chatter): Promise<void> {
	const show = async (screen: Screen) => {
		await store.saveDraft(chat.chatId, d);
		await chat.edit(messageId, ...screen);
	};
	delete d.waiting;
	if (action === "cancel") {
		await store.deleteDraft(chat.chatId);
		return chat.edit(messageId, "Cancelled. Nothing was changed.");
	}
	if (action === "save") return save(d, store, chat, messageId);
	if (action === "include" || action === "exclude" || action === "name") {
		d.waiting = { for: action };
		return show(askFor(d, d.waiting));
	}
	if (action === "clear" && (args[0] === "include" || args[0] === "exclude")) {
		delete d.search[args[0]];
		return show(menu(d));
	}
	const index = Number(args[0]);
	const field = fieldsOf(d.controls, d.search.filters)[index];
	if (!field || !["f", "p", "v", "n"].includes(action)) return show(menu(d));

	if (action === "n") {
		// The answer to "up to or from?" after a single number was typed.
		const value = Number(args[2]);
		if (!Number.isFinite(value)) return show(menu(d));
		setFilter(d.search, field.key, { ...(args[1] !== "max" && { min: value }), ...(args[1] !== "min" && { max: value }) });
		check(d);
		return show(menu(d));
	}

	if (action === "f") {
		// Typing works for every range; buttons are offered as well when ss.lv has a list.
		if (field.kind !== "choice") d.waiting = { for: "field", field: index };
		if (field.options.length === 0) return show(askFor(d, d.waiting!));
		return show(choices(d, index, field.kind === "choice" ? "pick" : "min"));
	}
	const side = args[1] as "min" | "max" | "pick";
	if (field.kind === "range") d.waiting = { for: "field", field: index };
	if (action === "p") return show(choices(d, index, side, Number(args[2])));

	const option = args[2] === "any" ? undefined : field.options[Number(args[2])];
	if (side === "pick") {
		setFilter(d.search, field.key, option);
	} else {
		const value = option === undefined ? undefined : Number(option.replace(",", "."));
		const current = d.search.filters?.[field.key];
		// Choosing "from" starts the range over; "up to" completes it.
		const min = side === "min" ? value : typeof current === "object" ? current.min : undefined;
		const max = side === "max" ? value : undefined;
		const range: Range = { ...(min !== undefined && { min }), ...(max !== undefined && { max }) };
		setFilter(d.search, field.key, min === undefined && max === undefined ? undefined : range);
		if (side === "min") return show(choices(d, index, "max"));
	}
	delete d.waiting;
	return show(menu(d));
}

/** A typed answer to the question the menu asked. */
async function typedAnswer(d: Draft, text: string, store: Store, chat: Chatter): Promise<void> {
	const waiting = d.waiting!;
	if (text.length > MAX_TYPED_LENGTH) throw new UserError(`That's too long. Use at most ${MAX_TYPED_LENGTH} characters.`);
	if (waiting.for === "name") {
		const name = text.trim().replace(/\s+/g, " ");
		if (!name || name.length > MAX_NAME_LENGTH) throw new UserError(`Use a name of 1 to ${MAX_NAME_LENGTH} characters.`);
		d.search.id = name;
	} else if (waiting.for === "field") {
		const field = fieldsOf(d.controls, d.search.filters)[waiting.field];
		const value = field.kind === "range" ? parseRange(text) : text.trim();
		const single = value ? null : parseSingle(text);
		if (single !== null && single <= 1e9) {
			const b = (label: string, side: string): Button => ({ text: label, callback_data: `${d.token}:n:${waiting.field}:${side}:${single}` });
			return chat.send(`<b>${escapeHtml(field.label)}</b>: what does ${fmt(single)} mean?`, [
				[b(`Up to ${fmt(single)}`, "max"), b(`From ${fmt(single)}`, "min")],
				[b(`Exactly ${fmt(single)}`, "both"), { text: "‹ Back", callback_data: `${d.token}:menu` }],
			]);
		}
		if (!value) {
			throw new UserError("I didn't understand that range. Type it like <code>50-70</code>, <code>50-</code> (50 or more) or <code>-70</code> (70 or less).");
		}
		setFilter(d.search, field.key, value);
		check(d);
	} else {
		const words = parseWords(text);
		if (words.length) d.search[waiting.for] = words;
	}
	delete d.waiting;
	await store.saveDraft(chat.chatId, d);
	await chat.send(...menu(d));
}

async function sendTest(chat: Chatter): Promise<void> {
	const problem = await chat.testAlert();
	if (problem) {
		throw new UserError(
			`The test alert couldn't be delivered: ${problem}. Check that the channel still exists and that this bot is its administrator, allowed to post messages.`,
		);
	}
	if (chat.channel) await chat.send("✅ Test alert sent. Look for it in your channel.");
}

async function onMessage(text: string, store: Store, chat: Chatter): Promise<void> {
	const command = text.match(/^\/(\w+)/)?.[1];
	if (command === "list") return chat.send(...listScreen(await store.listSearches()));
	if (command === "add" && !/ss\./.test(text)) return chat.send(ASK_FOR_LINK);
	if (command === "test") return sendTest(chat);
	if (command && command !== "add") {
		await chat.refreshCommands();
		return chat.send(HELP, TEST_BUTTON);
	}

	const draft = await store.getDraft<Draft>(chat.chatId);
	// A name or word can't look like an ss.lv link, so a link always starts a new search.
	if (draft?.waiting && !/\bss\.(?:lv|com)\//i.test(text)) return typedAnswer(draft, text, store, chat);
	const url = categoryFromText(text);
	if (!url) return chat.send(`${ASK_FOR_LINK}\n\n/list shows the searches you have.`);
	return startDraft(url, store, chat);
}

async function onButton(data: string, messageId: number, store: Store, chat: Chatter): Promise<void> {
	if (data === "test") return sendTest(chat);
	if (await listButton(data, messageId, store, chat)) return;
	const [token, action, ...args] = data.split(":");
	const draft = await store.getDraft<Draft>(chat.chatId);
	if (draft?.token !== token) throw new UserError("That menu is out of date. Use /list, or send me a new link.");
	return draftButton(draft, action, args, messageId, store, chat);
}

/**
 * Without the database there's no telling who the owner is, so this answers any private
 * chat, and says nothing beyond "try again".
 */
export async function replyDatabaseDown(update: Update, token: string): Promise<void> {
	const tap = update.callback_query;
	const message = tap?.message ?? update.message;
	if (message?.chat.type !== "private") return;
	await new Chatter(token, String(message.chat.id)).send("I can't reach my database right now. Please try again in a minute.");
	if (tap) await call(token, "answerCallbackQuery", { callback_query_id: tap.id });
}

/** Handles one update. Only the owner's private chat gets an answer; everyone else is ignored. */
export async function handleUpdate(update: Update, store: Store, token: string, channel?: string): Promise<void> {
	const tap = update.callback_query;
	const message = tap?.message ?? update.message;
	const sender = tap?.from.id ?? message?.from?.id;
	if (!message || message.chat.type !== "private" || sender !== message.chat.id) return;
	const chat = new Chatter(token, String(message.chat.id), channel || undefined);
	const text = tap ? "" : (message.text ?? "");

	const settings = await store.settings();
	if (!settings.has("owner")) {
		const code = settings.get("setup_code");
		if (!code || text !== `/start ${code}`) return chat.send(NOT_CONNECTED);
		if ((await store.claimSetting("owner", chat.chatId)) !== chat.chatId) return;
		await chat.send(`You're all set. Alerts will arrive ${chat.channel ? "in your channel" : "in this chat"}.\n\n${HELP}`, TEST_BUTTON);
		return;
	}
	if (settings.get("owner") !== chat.chatId) return;

	try {
		if (tap) await onButton(tap.data ?? "", message.message_id, store, chat);
		else await onMessage(text, store, chat);
	} catch (err) {
		if (err instanceof UserError) await chat.send(err.message.includes("<code>") ? err.message : escapeHtml(err.message));
		else {
			console.error(`bot: ${(err as Error).message}`);
			await chat.send("Something went wrong on my side. Please try again in a minute.");
		}
	} finally {
		if (tap) await chat.answer(tap.id);
	}
}
