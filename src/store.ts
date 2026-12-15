const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS seen (
		search_id TEXT NOT NULL,
		ad_id TEXT NOT NULL,
		first_seen INTEGER NOT NULL,
		price INTEGER,
		PRIMARY KEY (search_id, ad_id)
	)`,
	`CREATE TABLE IF NOT EXISTS search_state (
		search_id TEXT PRIMARY KEY,
		initialized_at INTEGER NOT NULL
	)`,
];

/** Rows older than this are dropped; ads that old have long left the feed. */
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export interface SeenEntry {
	id: string;
	/** Last known price; null when the ad shows none. */
	price: number | null;
}

export class Store {
	constructor(private db: D1Database) {}

	async init(): Promise<void> {
		await this.db.batch(SCHEMA.map((sql) => this.db.prepare(sql)));
		// Databases created before price tracking lack the column.
		const { results } = await this.db.prepare("PRAGMA table_info(seen)").all<{ name: string }>();
		if (!results.some((c) => c.name === "price")) {
			try {
				await this.db.prepare("ALTER TABLE seen ADD COLUMN price INTEGER").run();
			} catch (err) {
				if (!/duplicate column/i.test((err as Error).message)) throw err;
			}
		}
	}

	async isInitialized(searchId: string): Promise<boolean> {
		const row = await this.db.prepare("SELECT 1 FROM search_state WHERE search_id = ?").bind(searchId).first();
		return row !== null;
	}

	async markInitialized(searchId: string): Promise<void> {
		await this.db
			.prepare("INSERT OR IGNORE INTO search_state (search_id, initialized_at) VALUES (?, ?)")
			.bind(searchId, Date.now())
			.run();
	}

	/** Known ads among adIds, with their last stored price (null if none stored yet). */
	async knownPrices(searchId: string, adIds: string[]): Promise<Map<string, number | null>> {
		if (adIds.length === 0) return new Map();
		const placeholders = adIds.map(() => "?").join(",");
		const { results } = await this.db
			.prepare(`SELECT ad_id, price FROM seen WHERE search_id = ? AND ad_id IN (${placeholders})`)
			.bind(searchId, ...adIds)
			.all<{ ad_id: string; price: number | null }>();
		return new Map(results.map((r) => [r.ad_id, r.price]));
	}

	/** Record ads as handled at their current price (insert, or update the price). */
	async remember(searchId: string, entries: SeenEntry[]): Promise<void> {
		if (entries.length === 0) return;
		const now = Date.now();
		const stmt = this.db.prepare(
			`INSERT INTO seen (search_id, ad_id, first_seen, price) VALUES (?, ?, ?, ?)
			 ON CONFLICT (search_id, ad_id) DO UPDATE SET price = excluded.price`,
		);
		await this.db.batch(entries.map((e) => stmt.bind(searchId, e.id, now, e.price)));
	}

	async prune(): Promise<void> {
		await this.db.prepare("DELETE FROM seen WHERE first_seen < ?").bind(Date.now() - RETENTION_MS).run();
	}
}
