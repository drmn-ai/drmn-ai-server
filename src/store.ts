/**
 * The database and cache. Postgres, through a pooled connection string (Neon from the Vercel
 * Marketplace, or any Postgres). Statements use `?` placeholders, as in the plugin's core.
 */
import postgres from 'postgres';

export type Row = Record<string, unknown>;
export type Param = string | number | null;

export interface Db {
	/**
	 * Runs a write statement and returns the number of rows it changed. A unique key conflict
	 * returns 0, so callers can tell "someone got there first" from success, as the plugin does.
	 */
	run(sql: string, params?: Param[]): Promise<number>;
	all(sql: string, params?: Param[]): Promise<Row[]>;
	/**
	 * Runs `fn` in one transaction that first takes a transaction-level advisory lock on `key`, so
	 * concurrent callers run one at a time. The lock ends with the transaction, which keeps it safe
	 * behind a transaction pooler. A Db without it runs `fn` directly.
	 */
	locked?<T>(key: number, fn: (db: Db) => Promise<T>): Promise<T>;
}

export interface Cache {
	get<T = unknown>(key: string): Promise<T | null>;
	set(key: string, value: unknown, ttl: number): Promise<void>;
	/** Adds one to a counter that expires after `ttl` seconds, and returns the new count. */
	incr(key: string, ttl: number): Promise<number>;
}

export const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS doorman_wp_links (
		link text PRIMARY KEY, member text NOT NULL, created bigint NOT NULL, confirmed boolean NOT NULL DEFAULT false)`,
	`CREATE INDEX IF NOT EXISTS doorman_wp_links_member ON doorman_wp_links (member)`,
	`CREATE TABLE IF NOT EXISTS doorman_settings (
		site text PRIMARY KEY, revision integer NOT NULL, changes jsonb NOT NULL, updated bigint NOT NULL)`,
	// Keep sealed keys separate from public settings. Only take the DDL lock on the first migration.
	`DO $$ BEGIN
		IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid='doorman_settings'::regclass
			AND attname='provider_keys' AND NOT attisdropped) THEN
			ALTER TABLE doorman_settings ADD COLUMN IF NOT EXISTS provider_keys jsonb NOT NULL DEFAULT '[]';
		END IF;
	END $$`,
	`CREATE TABLE IF NOT EXISTS doorman_daily (
		site text NOT NULL, day integer NOT NULL, kind text NOT NULL, total integer NOT NULL,
		PRIMARY KEY (site, day, kind))`,
	`CREATE TABLE IF NOT EXISTS sessions (
		skey text PRIMARY KEY, site text NOT NULL, client_id text NOT NULL, sub text NOT NULL,
		agent_id text NOT NULL DEFAULT '', ended smallint NOT NULL DEFAULT 0, created_at bigint NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS jtis (jkey text PRIMARY KEY, expires bigint NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS conversations (
		id text PRIMARY KEY, site text NOT NULL, owner_key text NOT NULL, client_id text NOT NULL,
		client_name text NOT NULL, version text NOT NULL, parent_id text NOT NULL DEFAULT '',
		working smallint NOT NULL DEFAULT 0, handoff text NOT NULL DEFAULT 'none',
		responder text NOT NULL DEFAULT 'agent', closed smallint NOT NULL DEFAULT 0,
		context text NOT NULL DEFAULT '{}', lock_until bigint NOT NULL DEFAULT 0,
		created_at bigint NOT NULL, updated_at bigint NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS conversations_parent ON conversations (parent_id)`,
	`CREATE INDEX IF NOT EXISTS conversations_idle ON conversations (closed, updated_at)`,
	`CREATE TABLE IF NOT EXISTS events (
		seq bigserial PRIMARY KEY, conversation_id text NOT NULL, event_id text NOT NULL UNIQUE,
		type text NOT NULL, body text NOT NULL, created_at bigint NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS events_conversation ON events (conversation_id, seq)`,
	`CREATE TABLE IF NOT EXISTS requests (
		seq bigserial PRIMARY KEY, rkey text NOT NULL UNIQUE, conversation_id text NOT NULL,
		path text NOT NULL, body_hash text NOT NULL, kind text NOT NULL, status integer NOT NULL,
		acted smallint NOT NULL DEFAULT 0)`,
	`CREATE INDEX IF NOT EXISTS requests_pending ON requests (conversation_id, acted, seq)`,
	`CREATE TABLE IF NOT EXISTS kv (k text PRIMARY KEY, v jsonb NOT NULL, expires bigint NOT NULL)`,
	`CREATE TABLE IF NOT EXISTS pages (
		site text NOT NULL, url text NOT NULL, title text NOT NULL DEFAULT '',
		description text NOT NULL DEFAULT '', body text NOT NULL DEFAULT '', lang text NOT NULL DEFAULT '',
		fetched_at bigint NOT NULL, PRIMARY KEY (site, url))`,
	`CREATE TABLE IF NOT EXISTS leads (
		id bigserial PRIMARY KEY, site text NOT NULL, email text NOT NULL,
		name text NOT NULL DEFAULT '', phone text NOT NULL DEFAULT '', summary text NOT NULL,
		page_url text NOT NULL DEFAULT '', channel text NOT NULL,
		delivered smallint NOT NULL DEFAULT 0, created_at bigint NOT NULL)`,
	`CREATE INDEX IF NOT EXISTS leads_site ON leads (site, created_at)`,
	// Existing saved leads start open, including leads already forwarded by email.
	`DO $$ BEGIN
		IF (SELECT count(*) FROM pg_attribute WHERE attrelid='leads'::regclass
			AND attname IN ('resolved_at','inbox_version') AND NOT attisdropped) < 2 THEN
			ALTER TABLE leads ADD COLUMN IF NOT EXISTS resolved_at bigint NOT NULL DEFAULT 0,
				ADD COLUMN IF NOT EXISTS inbox_version integer NOT NULL DEFAULT 0;
		END IF;
	END $$`,
	`CREATE INDEX IF NOT EXISTS leads_open ON leads (site, created_at, id) WHERE resolved_at=0`,
];

type Sql = ReturnType<typeof postgres>;

let shared: Sql | null = null;

export function connect(url = process.env.DATABASE_URL ?? process.env.POSTGRES_URL ?? ''): Sql {
	if (shared) {
		return shared;
	}
	if (url === '') {
		throw new Error('DATABASE_URL is not set.');
	}
	shared = postgres(url, {
		max: 5,
		idle_timeout: 20,
		prepare: false, // Pooled connections (PgBouncer, Neon's pooler) don't keep prepared statements.
		onnotice: () => {},
		types: {
			bigint: { to: 20, from: [20], serialize: (x: number) => String(x), parse: (x: string) => Number(x) },
		},
	});
	return shared;
}

function placeholders(sql: string): string {
	let n = 0;
	return sql.replace(/\?/g, () => `$${++n}`);
}

export class PgDb implements Db {
	private sql: Sql;

	constructor(sql: Sql) {
		this.sql = sql;
	}

	async run(sql: string, params: Param[] = []): Promise<number> {
		try {
			const result = await this.sql.unsafe(placeholders(sql), params as never[]);
			return result.count;
		} catch (e) {
			if ((e as { code?: string }).code === '23505') {
				return 0; // Unique key conflict.
			}
			throw e;
		}
	}

	async all(sql: string, params: Param[] = []): Promise<Row[]> {
		const rows = await this.sql.unsafe(placeholders(sql), params as never[]);
		return rows as unknown as Row[];
	}

	async locked<T>(key: number, fn: (db: Db) => Promise<T>): Promise<T> {
		return (await this.sql.begin(async (tx) => {
			await tx.unsafe('SELECT pg_advisory_xact_lock($1)', [key]);
			return fn(new PgDb(tx as unknown as Sql));
		})) as T;
	}
}

export class DbCache implements Cache {
	private db: Db;

	constructor(db: Db) {
		this.db = db;
	}

	async get<T = unknown>(key: string): Promise<T | null> {
		const rows = await this.db.all('SELECT v FROM kv WHERE k = ? AND expires > ?', [key, now()]);
		return rows.length ? (rows[0].v as T) : null;
	}

	async set(key: string, value: unknown, ttl: number): Promise<void> {
		await this.db.run(
			'INSERT INTO kv (k, v, expires) VALUES (?, (?::text)::jsonb, ?) ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, expires = EXCLUDED.expires',
			[key, JSON.stringify(value), now() + ttl],
		);
	}

	async incr(key: string, ttl: number): Promise<number> {
		const t = now();
		const rows = await this.db.all(
			`INSERT INTO kv (k, v, expires) VALUES (?, '1'::jsonb, ?)
			 ON CONFLICT (k) DO UPDATE SET
			   v = CASE WHEN kv.expires > ? THEN to_jsonb((kv.v #>> '{}')::bigint + 1) ELSE '1'::jsonb END,
			   expires = CASE WHEN kv.expires > ? THEN kv.expires ELSE EXCLUDED.expires END
			 RETURNING v`,
			[key, t + ttl, t, t],
		);
		return Number(rows[0]?.v ?? 1);
	}

	/** Drops expired entries. */
	async sweep(): Promise<void> {
		await this.db.run('DELETE FROM kv WHERE expires <= ?', [now()]);
		await this.db.run('DELETE FROM jtis WHERE expires < ?', [now()]);
	}
}

/** Fixed advisory lock key for schema changes. */
const MIGRATE_LOCK = 0x646f6f72;

/**
 * Creates or updates the tables. Instances that start together take turns, because two sessions
 * running the same `IF NOT EXISTS` statement at once can both pass the check and one then fails.
 */
export async function migrate(db: Db): Promise<void> {
	const run = async (d: Db) => {
		for (const statement of SCHEMA) {
			// Preserve DDL errors, including a unique violation that run() would translate to 0.
			await d.all(statement);
		}
	};
	await (db.locked ? db.locked(MIGRATE_LOCK, run) : run(db));
}

export function now(): number {
	return Math.floor(Date.now() / 1000);
}
