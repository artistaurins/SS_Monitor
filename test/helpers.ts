import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { vi } from "vitest";

export const fixture = (name: string) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
export const FLATS_URL = "https://www.ss.lv/lv/real-estate/flats/valmiera-and-reg/valmiera/sell/";
export const AUDI_URL = "https://www.ss.lv/lv/transport/cars/audi/a4/sell/";
export const TOKEN = "1:test";

/** The parts of D1 that Store uses, on an in-memory SQLite database. */
export class FakeD1 {
	sqlite = new DatabaseSync(":memory:");
	/** Called before every statement or batch; throw here to simulate a fault. */
	before: (sql: string[]) => void = () => {};
	calls = 0;

	prepare(sql: string) {
		const statement = (args: unknown[]) => ({
			sql,
			args,
			bind: (...a: unknown[]) => statement(a),
			run: async () => this.exec([{ sql, args }])[0],
			all: async () => this.exec([{ sql, args }])[0],
		});
		return statement([]);
	}

	async batch(statements: { sql: string; args: unknown[] }[]) {
		this.sqlite.exec("BEGIN");
		try {
			const out = this.exec(statements);
			this.sqlite.exec("COMMIT");
			return out;
		} catch (err) {
			this.sqlite.exec("ROLLBACK");
			throw err;
		}
	}

	private exec(statements: { sql: string; args: unknown[] }[]) {
		this.calls++;
		this.before(statements.map((s) => s.sql));
		return statements.map(({ sql, args }) => ({ results: this.sqlite.prepare(sql).all(...(args as never[])) }));
	}

	rows(sql: string): Record<string, unknown>[] {
		return this.sqlite.prepare(sql).all() as Record<string, unknown>[];
	}
}

export interface Sent {
	method: string;
	payload: any;
}

/** Fake internet: Telegram accepts everything; ss.lv serves the saved pages and applies filters. */
export function fakeInternet() {
	const sent: Sent[] = [];
	const ssRequests: string[] = [];
	const pages = {
		[FLATS_URL]: fixture("flats-category.html"),
		[AUDI_URL]: fixture("audi-category.html"),
		[FLATS_URL + "filter/"]: fixture("flats-filtered.html"),
		[AUDI_URL + "filter/"]: fixture("audi-filtered.html"),
	};
	const telegram = { reply: (_m: string, _p: any): any => ({ ok: true, result: { username: "my_test_bot" } }) };
	vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
		const url = String(input);
		const tg = url.match(/^https:\/\/api\.telegram\.org\/bot[^/]+\/(\w+)$/);
		if (tg) {
			const payload = JSON.parse(String(init.body));
			sent.push({ method: tg[1], payload });
			return Response.json(telegram.reply(tg[1], payload));
		}
		ssRequests.push(`${init.method ?? "GET"} ${url}`);
		if (init.method === "POST") return new Response(null, { status: 302 });
		return url in pages ? new Response(pages[url]) : new Response("gone", { status: 404 });
	});
	return { sent, ssRequests, pages, telegram };
}
