const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS seen (
		search_id TEXT NOT NULL,
		ad_id TEXT NOT NULL,
		first_seen INTEGER NOT NULL,
		PRIMARY KEY (search_id, ad_id)
	)`,
	`CREATE TABLE IF NOT EXISTS search_state (
		search_id TEXT PRIMARY KEY,
		initialized_at INTEGER NOT NULL
	)`,
];

/** Rows older than this are dropped; ads that old have long left the feed. */
const RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

export class Store {
	constructor(private db: D1Database) {}

	async init(): Promise<void> {
		await this.db.batch(SCHEMA.map((sql) => this.db.prepare(sql)));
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

	async seenIds(searchId: string, adIds: string[]): Promise<Set<string>> {
		if (adIds.length === 0) return new Set();
		const placeholders = adIds.map(() => "?").join(",");
		const { results } = await this.db
			.prepare(`SELECT ad_id FROM seen WHERE search_id = ? AND ad_id IN (${placeholders})`)
			.bind(searchId, ...adIds)
			.all<{ ad_id: string }>();
		return new Set(results.map((r) => r.ad_id));
	}

	async markSeen(searchId: string, adIds: string[]): Promise<void> {
		if (adIds.length === 0) return;
		const now = Date.now();
		const stmt = this.db.prepare("INSERT OR IGNORE INTO seen (search_id, ad_id, first_seen) VALUES (?, ?, ?)");
		await this.db.batch(adIds.map((id) => stmt.bind(searchId, id, now)));
	}

	async prune(): Promise<void> {
		await this.db.prepare("DELETE FROM seen WHERE first_seen < ?").bind(Date.now() - RETENTION_MS).run();
	}
}
