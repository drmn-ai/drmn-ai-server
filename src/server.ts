/**
 * Runs the service on your own computer, for testing: `npm run dev`. Set DATABASE_URL, and
 * DOORMAN_DOMAIN to the host and port you'll open (for example `localhost:8443`) to serve the
 * first site there, and DOORMAN_AI_BASE_URL to try chat, and xAI voice, against a stand-in provider.
 * That stand-in leaves a Deepgram voice endpoint as it is. With TLS_CERT and TLS_KEY set, it serves
 * HTTPS, which the protocol needs.
 */
import { createServer as createHttp, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttps } from 'node:https';
import { readFileSync } from 'node:fs';
import { ASSET_CACHE, createApp, VERSIONED_ASSET_CACHE } from './app.ts';
import { connect, DbCache, migrate, PgDb } from './store.ts';
import { insecureUrl, localHttpAllowed, SITES, withServedDomain, type SiteConfig } from './sites.ts';

const sql = connect();
const db = new PgDb(sql);
await migrate(db);

const domain = process.env.DOORMAN_DOMAIN ?? '';
const aiBase = process.env.DOORMAN_AI_BASE_URL ?? ''; // A local stand-in for the AI provider, for testing.
if (aiBase !== '') {
	const insecure = insecureUrl(aiBase, localHttpAllowed());
	if (insecure !== null) {
		throw new Error(`DOORMAN_AI_BASE_URL ${insecure}. It receives the provider key.`);
	}
}
const sites: SiteConfig[] = withServedDomain(SITES, domain).map((s) => ({
	...s,
	...(aiBase !== '' ? { ai: { ...s.ai, base_url: aiBase } } : {}),
}));
const app = createApp({ db, cache: new DbCache(db), sites, defer: (job) => void job().catch((e: unknown) => console.error(e)) });

const types: Record<string, string> = { js: 'text/javascript; charset=utf-8', html: 'text/html; charset=utf-8' };

async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
	const url = new URL(req.url ?? '/', `https://${req.headers.host ?? 'localhost'}`);
	if (url.pathname.startsWith('/assets/') && /^\/assets\/[a-z0-9-]+\.(js|html)$/.test(url.pathname)) {
		try {
			const body = readFileSync(new URL(`../public${url.pathname}`, import.meta.url));
			res.writeHead(200, {
				'Content-Type': types[url.pathname.split('.').pop() ?? ''] ?? 'application/octet-stream',
				'Access-Control-Allow-Origin': '*',
				'Cache-Control': url.searchParams.has('v') ? VERSIONED_ASSET_CACHE : ASSET_CACHE,
			});
			res.end(body);
		} catch {
			res.writeHead(404).end();
		}
		return;
	}
	const chunks: Buffer[] = [];
	for await (const chunk of req) {
		chunks.push(chunk as Buffer);
	}
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		if (typeof value === 'string') {
			headers.set(name, value);
		} else if (Array.isArray(value)) {
			headers.set(name, value.join(', '));
		}
	}
	headers.set('x-forwarded-for', req.socket.remoteAddress ?? '');
	const method = req.method ?? 'GET';
	const response = await app.fetch(new Request(url, { method, headers, body: method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks) }));
	res.writeHead(response.status, Object.fromEntries(response.headers));
	res.end(Buffer.from(await response.arrayBuffer()));
}

const handler = (req: IncomingMessage, res: ServerResponse) => {
	serve(req, res).catch((e: unknown) => {
		console.error(e);
		res.writeHead(500).end();
	});
};
const port = Number(process.env.PORT ?? 8443);
const cert = process.env.TLS_CERT;
const key = process.env.TLS_KEY;
const server = cert && key ? createHttps({ cert: readFileSync(cert), key: readFileSync(key) }, handler) : createHttp(handler);
server.listen(port, () => console.log(`Listening on ${cert && key ? 'https' : 'http'}://localhost:${port} for ${sites.map((s) => s.domain).join(', ')}`));
