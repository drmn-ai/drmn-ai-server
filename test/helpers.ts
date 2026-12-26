/** Test helpers: a local Postgres, a fake Personal Agent that signs Sessions, and a fake AI provider. */
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { connect, DbCache, migrate, PgDb } from '../src/store.ts';
import { b64urlEncode, thumbprint, type Json } from '../src/core/jose.ts';
import type { HttpResponse } from '../src/http.ts';
import { createApp } from '../src/app.ts';
import { SITES, type SiteConfig } from '../src/sites.ts';

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgres://doorman:doorman@localhost:5432/doorman_test';

export async function freshDb(): Promise<{ db: PgDb; cache: DbCache; end: () => Promise<void> }> {
	const sql = connect(DATABASE_URL);
	const db = new PgDb(sql);
	await migrate(db);
	await db.run('TRUNCATE sessions, jtis, conversations, events, requests, kv, pages, leads, doorman_daily, doorman_settings, doorman_wp_links');
	return { db, cache: new DbCache(db), end: async () => {} };
}

function jwt(header: Json, payload: Json, key: KeyObject): string {
	const signed = `${b64urlEncode(Buffer.from(JSON.stringify(header)))}.${b64urlEncode(Buffer.from(JSON.stringify(payload)))}`;
	const signature = sign('sha256', Buffer.from(signed), { key, dsaEncoding: 'ieee-p1363' });
	return `${signed}.${b64urlEncode(signature)}`;
}

/** A Personal Agent at https://agent.test with one signing key, and the documents it publishes. */
export class FakeAgent {
	readonly clientId = 'https://agent.test/client.json';
	readonly jwksUri = 'https://agent.test/jwks.json';
	private agentKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
	private sessionKey = generateKeyPairSync('ec', { namedCurve: 'P-256' });
	readonly sid = b64urlEncode(randomBytes(24));

	documents(): Record<string, Json> {
		const pub = this.agentKey.publicKey.export({ format: 'jwk' }) as Json;
		return {
			[this.clientId]: { client_id: this.clientId, client_name: 'Test Agent', jwks_uri: this.jwksUri },
			[this.jwksUri]: { keys: [{ ...pub, kid: 'agent-1', alg: 'ES256', use: 'sig' }] },
		};
	}

	/** A `Poppy-Session` header for one request. */
	session(audience: string, method: string, url: string, overrides: Json = {}): string {
		const now = Math.floor(Date.now() / 1000);
		const cnf = this.sessionKey.publicKey.export({ format: 'jwk' }) as Json;
		const delegation = jwt({ typ: 'poppy-delegation+jwt', alg: 'ES256', kid: 'agent-1' }, { iss: this.clientId, iat: now, exp: now + 3600, cnf: { jwk: cnf } }, this.agentKey.privateKey);
		return jwt(
			{ typ: 'poppy-session+jwt', alg: 'ES256', kid: thumbprint(cnf), poppy_dlg: delegation },
			{ iss: this.clientId, aud: audience, sid: this.sid, sub: 'user-1', htm: method, htu: url, iat: now, jti: b64urlEncode(randomBytes(16)), ...overrides },
			this.sessionKey.privateKey,
		);
	}
}

/** Serves fixed documents in place of the network. */
export function fakeGet(pages: Record<string, unknown>) {
	return async (url: string): Promise<HttpResponse | null> => {
		const page = pages[url];
		if (page === undefined) {
			return { status: 404, body: '', headers: new Headers() };
		}
		return { status: 200, body: typeof page === 'string' ? page : JSON.stringify(page), headers: new Headers() };
	};
}

/** An AI provider that records each request and answers with a fixed reply. */
export function fakeProvider(reply = 'Here is what the site says.') {
	const calls: { url: string; json: Json }[] = [];
	const post = async (url: string, _headers: Record<string, string>, json: unknown): Promise<HttpResponse | null> => {
		calls.push({ url, json: json as Json });
		if (url.endsWith('/realtime/client_secrets')) {
			return { status: 200, body: JSON.stringify({ value: 'ephemeral-token' }), headers: new Headers() };
		}
		return { status: 200, body: JSON.stringify({ choices: [{ message: { content: reply }, finish_reason: 'stop' }] }), headers: new Headers() };
	};
	return { calls, post };
}

export const SITE: SiteConfig = { ...SITES[0], domain: 'agent.example.test', origins: ['https://www.example.test'] };

export async function testApp(extra: Record<string, unknown> = {}) {
	const { db, cache } = await freshDb();
	const agent = new FakeAgent();
	const provider = fakeProvider();
	const jobs: Promise<void>[] = [];
	const app = createApp({
		db,
		cache,
		sites: (extra.sites as SiteConfig[] | undefined) ?? [SITE],
		defer: (job) => void jobs.push(job()),
		env: { XAI_API_KEY: 'test-key', ...(extra.env as Record<string, string | undefined> | undefined) },
		get: fakeGet({ ...agent.documents(), ...(extra.pages as Record<string, unknown> ?? {}) }),
		sampleFetch: extra.sampleFetch as typeof fetch | undefined,
		sampleSocket: extra.sampleSocket as import('../src/voice/samples.ts').OpenAISampleSocket | undefined,
		post: (extra.post as typeof provider.post | undefined) ?? provider.post,
	});
	const base = `https://${SITE.domain}`;
	async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: Json; headers: Headers }> {
		const url = base + path;
		const pathOnly = url.split('?')[0];
		const res = await app.fetch(new Request(url, {
			method,
			headers: { 'Poppy-Session': agent.session(base, method, pathOnly), 'Poppy-Version': '1.0', 'Content-Type': 'application/json', Host: SITE.domain, ...headers },
			body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
		}));
		const text = await res.text();
		let json: Json = {};
		try {
			json = JSON.parse(text) as Json;
		} catch {
			json = { text };
		}
		return { status: res.status, json, headers: res.headers };
	}
	return { app, db, agent, provider, jobs, call, base };
}
