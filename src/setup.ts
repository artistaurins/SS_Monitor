import type { Store } from "./store.ts";
import { call, escapeHtml } from "./telegram.ts";

export const WEBHOOK_PATH = "/telegram";

/** Shared secret Telegram sends back with every update; derived, so there is nothing extra to configure. */
export async function webhookSecret(token: string): Promise<string> {
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`ssmonitor-webhook:${token}`));
	return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function isFromTelegram(request: Request, token: string | undefined): Promise<boolean> {
	if (!token) return false;
	const given = request.headers.get("X-Telegram-Bot-Api-Secret-Token") ?? "";
	const expected = await webhookSecret(token);
	if (given.length !== expected.length) return false;
	let diff = 0;
	for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
	return diff === 0;
}

export const COMMANDS = [
	{ command: "add", description: "Add a search" },
	{ command: "list", description: "Show, edit or delete searches" },
	{ command: "test", description: "Send a test alert" },
	{ command: "help", description: "How this works" },
];

/** Telegram refused a setup step. */
class TelegramError extends Error {
	constructor(
		readonly method: string,
		readonly reason: string,
	) {
		super(`Telegram ${method} failed: ${reason}`);
	}
}

async function connect(origin: string, token: string): Promise<string> {
	const steps: [string, Record<string, unknown>][] = [
		["getMe", {}],
		[
			"setWebhook",
			{
				url: origin + WEBHOOK_PATH,
				secret_token: await webhookSecret(token),
				allowed_updates: ["message", "callback_query"],
				drop_pending_updates: true,
			},
		],
		["setMyCommands", { commands: COMMANDS }],
	];
	let username = "";
	for (const [method, payload] of steps) {
		const r = await call(token, method, payload);
		if (!r.ok) throw new TelegramError(method, r.description ?? "unknown reason");
		if (method === "getMe") username = (r.result as { username: string }).username;
	}
	return username;
}

function page(title: string, body: string, status = 200, reloadSeconds?: number): Response {
	const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><style>
body{font:17px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto 0;padding:0 1.25rem;color:#1b1f24;background:#fff}
h2{font-size:1.15rem;margin-top:2rem}li{margin:.5rem 0}
.copy{display:block;margin-top:.4rem;padding:.6rem .8rem;border-radius:.4rem;background:#eef1f4;overflow-wrap:anywhere;user-select:all}
a.button{display:inline-block;margin-top:.5rem;padding:.7rem 1.2rem;border-radius:.5rem;background:#1769aa;color:#fff;text-decoration:none}
@media (prefers-color-scheme:dark){body{color:#e8eaed;background:#17191c}.copy{background:#2a2e33}a:not(.button){color:#8ab8e6}}
</style></head><body><h1>${title}</h1>${body}</body></html>`;
	return new Response(html, {
		status,
		headers: {
			...(reloadSeconds && { Refresh: String(reloadSeconds) }),
			"Content-Type": "text/html; charset=utf-8",
			"Cache-Control": "no-store",
			"Referrer-Policy": "no-referrer",
			"X-Robots-Tag": "noindex",
		},
	});
}

function failedPage(err: unknown): Response {
	if (err instanceof TelegramError && err.method === "setWebhook" && /resolve host/i.test(err.reason)) {
		// Right after the first deploy, Telegram may not find the new workers.dev name yet.
		return page(
			"Almost there",
			`<p>Your bot token works. Telegram just can't find this new address yet, which is normal right after setting up. It can take up to half an hour.</p>
<p>Keep this page open: it tries again every 30 seconds. You can also close it and come back later.</p>`,
			503,
			30,
		);
	}
	if (err instanceof TelegramError && err.method === "getMe" && /unauthorized|not found/i.test(err.reason)) {
		return page(
			"The bot token isn't right",
			`<p>Copy the whole token from <a href="https://t.me/BotFather">@BotFather</a> again, including the numbers and the colon at the start. In Cloudflare, open this Worker's <b>Settings</b> → <b>Variables and Secrets</b>, replace <code>TELEGRAM_BOT_TOKEN</code> and deploy the change. Then reload this page.</p>`,
			500,
		);
	}
	const reason = err instanceof TelegramError ? `<p>Telegram's answer: ${escapeHtml(err.reason)}</p>` : "";
	return page("Setup didn't work", `${reason}<p>Reload this page in a minute. If it keeps failing, the Worker's logs show the details.</p>`, 500);
}

/**
 * Connects the bot to this Worker and links to it with a one-time code. Whoever uses
 * the code first owns the bot; from then on the page gives nothing away.
 */
export async function setupPage(origin: string, token: string | undefined, openStore: () => Promise<Store>): Promise<Response> {
	if (!token) {
		return page("Bot token missing", "<p>Add the <code>TELEGRAM_BOT_TOKEN</code> secret to this Worker, then reload this page.</p>", 500);
	}
	try {
		const store = await openStore();
		const settings = await store.settings();
		const secret = await webhookSecret(token);
		if (settings.has("owner")) {
			// Reconnect only after the bot token was replaced.
			if (settings.get("webhook") !== secret) {
				await connect(origin, token);
				await store.setSetting("webhook", secret);
			}
			return page("Already set up", "<p>This monitor is connected. Manage your searches in your Telegram chat with the bot.</p>");
		}
		const username = await connect(origin, token);
		await store.setSetting("webhook", secret);
		const code = await store.claimSetting("setup_code", crypto.randomUUID().replaceAll("-", ""));
		return page(
			"Almost done",
			`<p>Open your bot in Telegram and press <b>Start</b>. The first person to do this controls the monitor, so do it now.</p>
<p><a class="button" href="https://t.me/${escapeHtml(username)}?start=${code}">Open my bot</a></p>
<h2>Nothing happens?</h2>
<p>The button needs the Telegram app. Without it, do one of these:</p>
<ul>
<li>Open this page on a phone that has Telegram.</li>
<li>Or open <a href="https://web.telegram.org/" target="_blank" rel="noreferrer">Telegram Web</a>, find <b>@${escapeHtml(username)}</b> and send it this message:
<code class="copy">/start ${code}</code></li>
</ul>
<p>The code makes you the owner, so don't share it.</p>`,
		);
	} catch (err) {
		console.error(`setup: ${(err as Error).message}`);
		return failedPage(err);
	}
}
