import type { Listing } from "./listing.ts";

const CAPTION_LIMIT = 1024;

export function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Fields shown in the summary line, in order; everything else is listed below it. */
const PRICE_LABELS = ["Cena"];

export interface PriceChange {
	from: number;
	to: number;
}

export const fmtPrice = (n: number) => `${n.toLocaleString("en-US")} €`;

export function formatPriceChange(change: PriceChange): string {
	const down = change.to < change.from;
	const pct = Math.round((Math.abs(change.to - change.from) / change.from) * 100);
	return `${down ? "📉 Price drop" : "📈 Price increase"}: ${fmtPrice(change.from)} → ${fmtPrice(change.to)}` +
		(pct ? ` (${down ? "−" : "+"}${pct}%)` : "");
}

/**
 * Caption: optional headline lines (what happened, in bold), price and fields,
 * title, search name and link.
 */
export function formatCaption(listing: Listing, searchId: string, headlines: string[] = []): string {
	const price = PRICE_LABELS.map((k) => listing.fields[k]).find(Boolean);
	const details = Object.entries(listing.fields)
		.filter(([k]) => !PRICE_LABELS.includes(k))
		.map(([k, v]) => `${k} ${v}`)
		.join(" · ");

	const summary = [price ? `<b>${escapeHtml(price)}</b>` : null, details ? escapeHtml(details) : null]
		.filter(Boolean)
		.join(" — ");
	const head = [...headlines.map((h) => `<b>${escapeHtml(h)}</b>`), summary].filter(Boolean).join("\n");
	const tail = `🔎 ${escapeHtml(searchId)}\n${escapeHtml(listing.link)}`;

	// Trim the title so the whole caption fits Telegram's limit.
	const budget = CAPTION_LIMIT - head.length - tail.length - 4;
	let title = escapeHtml(listing.title);
	if (title.length > budget) {
		let raw = listing.title;
		while (raw && escapeHtml(raw).length + 1 > budget) raw = raw.slice(0, -Math.max(1, Math.ceil(raw.length / 20)));
		title = raw ? escapeHtml(raw.trimEnd()) + "…" : "";
	}

	return [head, title, tail].filter(Boolean).join("\n");
}

export interface TgResponse {
	ok: boolean;
	result?: unknown;
	description?: string;
	parameters?: { retry_after?: number };
}

export async function call(token: string, method: string, payload: Record<string, unknown>): Promise<TgResponse> {
	for (let attempt = 0; attempt < 2; attempt++) {
		const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		const data = (await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))) as TgResponse;
		if (res.status === 429 && attempt === 0) {
			const wait = Math.min(data.parameters?.retry_after ?? 5, 30);
			await new Promise((r) => setTimeout(r, wait * 1000));
			continue;
		}
		return data;
	}
	return { ok: false, description: "rate limited" };
}

export async function sendListing(
	token: string,
	chatId: string,
	listing: Listing,
	searchId: string,
	headlines: string[] = [],
): Promise<void> {
	const caption = formatCaption(listing, searchId, headlines);
	if (listing.photo) {
		const r = await call(token, "sendPhoto", { chat_id: chatId, photo: listing.photo, caption, parse_mode: "HTML" });
		if (r.ok) return;
		console.warn(`sendPhoto failed for ${listing.id}: ${r.description}; falling back to text`);
	}
	const r = await call(token, "sendMessage", {
		chat_id: chatId,
		text: caption,
		parse_mode: "HTML",
		link_preview_options: { url: listing.link, prefer_large_media: true },
	});
	if (!r.ok) throw new Error(`Telegram sendMessage failed: ${r.description}`);
}
