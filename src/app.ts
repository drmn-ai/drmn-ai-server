/**
 * The HTTP service: for each site, its poppy.json, its Personal Agent Protocol endpoint, and the
 * website widget's chat, voice, and search endpoints, plus the script a site adds to load the widget.
 */
import { agentPage, agentTests } from './agent-test.ts';
import { bridgeRevision, keyDocument, type Transport } from './agent-bridge.ts';
import { createConsole } from './console.ts';
import { comparison } from './comparison.ts';
import { playground } from './playground.ts';
import { siteBrain } from './site-brain.ts';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Hono, type Context } from 'hono';
import { PapError } from './core/errors.ts';
import { AgentDirectory } from './core/agents.ts';
import { SessionVerifier, type Session } from './core/session.ts';
import { ChatBrain, chatWindow, type ChatMessage, type ChatTool } from './core/brain.ts';
import { crawl, SiteKnowledge } from './core/knowledge.ts';
import { Conversations, type Query } from './core/conversations.ts';
import { BudgetedBrain, Limits, visitor } from './limits.ts';
import { siteForHost, WIDGET_POSITIONS, type SiteConfig } from './sites.ts';
import type { Cache, Db } from './store.ts';
import { postJson, safeGet } from './http.ts';
import { CAPTURE_LEAD_TOOL, handoffReminder, submitLead, type LeadDeps } from './leads.ts';
import { readPageActions, showOnPageTool, type ShowAction } from './core/page-actions.ts';
import { LOOKUP_ORDER_TOOL, lookupGuestOrder } from './orders.ts';
import { DEEPGRAM_SAMPLE_RATE, deepgramProtocols, deepgramSettings, grantDeepgramToken } from './voice/deepgram.ts';
import { vapiSession } from './voice/vapi.ts';
import { voiceKey as providerVoiceKey } from './providers.ts';
import { voicePreview } from './voice/preview.ts';
import { hostOf, isRealtimeProvider, realtimeSession, voiceKeyEnv } from './voice/realtime.ts';

export interface AppDeps {
	db: Db;
	cache: Cache;
	sites: SiteConfig[];
	/** Extra hosts that serve a site, such as a preview deployment's: host to site id. */
	aliases?: Record<string, string>;
	/** Runs a job after the response is sent. */
	defer: (job: () => Promise<void>) => void;
	env?: Record<string, string | undefined>;
	get?: typeof safeGet;
	post?: typeof postJson;
	agentFetch?: Transport;
	sampleFetch?: typeof fetch;
	sampleSocket?: import('./voice/samples.ts').OpenAISampleSocket;
}

const MAX_BODY = 262144;
/** Website chat history: up to 16 messages, cut in steps of 6, as the widget's chatWindow() does. */
const CHAT_HISTORY = 16;
const CHAT_STEP = 6;

/**
 * The cache name for one website chat: a keyed hash of the widget's random chat id, so the
 * provider never sees the visitor's own value. Empty when the widget sent no usable id.
 */
export function webConversation(siteId: string, chatId: string, salt: string | undefined): string {
	if (!/^[A-Za-z0-9_-]{8,128}$/.test(chatId)) {
		return '';
	}
	return 'web-' + createHmac('sha256', salt || 'doorman-ai').update(`${siteId}:${chatId}`).digest('hex').slice(0, 32);
}

const ENDPOINT = '/v1/conversations';

/** Where the chat button sits. An empty or unknown value is the bottom-right corner. */
export function widgetPosition(value: string | undefined): (typeof WIDGET_POSITIONS)[number] {
	const v = (value ?? '').trim().toLowerCase();
	return (WIDGET_POSITIONS as readonly string[]).includes(v) ? (v as (typeof WIDGET_POSITIONS)[number]) : 'bottom-right';
}

/** Unversioned static assets. Versioned requests (?v=) are cached for a year. */
export const ASSET_CACHE = 'public, max-age=3600';
export const VERSIONED_ASSET_CACHE = 'public, max-age=31536000, immutable';
/** embed.js must be rechecked so it can point at a new widget hash. */
export const EMBED_CACHE = 'public, max-age=0, must-revalidate';

/**
 * Id for `?v=` on a widget asset. Prefers a hash of the file, then the short
 * Vercel git SHA, then the package version.
 */
export function assetVersionId(content: Buffer | null, env: { VERCEL_GIT_COMMIT_SHA?: string }, packageVersion: string): string {
	if (content !== null) {
		return createHash('sha256').update(content).digest('hex').slice(0, 12);
	}
	const sha = env.VERCEL_GIT_COMMIT_SHA ?? '';
	if (/^[0-9a-f]{7,}$/i.test(sha)) {
		return sha.slice(0, 7).toLowerCase();
	}
	return packageVersion;
}

function readBytes(url: URL): Buffer | null {
	try {
		return readFileSync(url);
	} catch {
		return null;
	}
}

function packageVersion(): string {
	try {
		const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
		return typeof pkg.version === 'string' && pkg.version !== '' ? pkg.version : '0';
	} catch {
		return '0';
	}
}

const VERSION_ENV = { VERCEL_GIT_COMMIT_SHA: process.env.VERCEL_GIT_COMMIT_SHA };
const VERSION_PKG = packageVersion();
/** Hashes are fixed for the life of the process. Literal paths so the files are traced into the function. */
const WIDGET_VERSION = assetVersionId(readBytes(new URL('../public/assets/widget.js', import.meta.url)), VERSION_ENV, VERSION_PKG);
const WORKLET_VERSION = assetVersionId(readBytes(new URL('../public/assets/mic-worklet.js', import.meta.url)), VERSION_ENV, VERSION_PKG);

function versionedAsset(base: string, file: string, version: string): string {
	return `${base}/assets/${file}?v=${encodeURIComponent(version)}`;
}

interface Site {
	revision: number;
	config: SiteConfig;
	knowledge: SiteKnowledge;
	brain: ChatBrain;
	budgeted: BudgetedBrain;
	limits: Limits;
	verifier: SessionVerifier;
	conversations: Conversations;
	apiKey: string;
	voiceOverride?: string;
}

function json(c: Context, status: number, body: unknown, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
	});
}

/**
 * The audiences a site's Session JWTs may name. Its own agent host always, plus the site's main host
 * when that host publishes a poppy.json for this endpoint (PAP 1.0: with no issuer, a Company's
 * identifier is `https://{organization.domain}` of the document the agent read).
 */
function audiences(config: SiteConfig): string[] {
	const list = [`https://${config.domain}`];
	if (config.main_domain !== '' && config.main_domain !== config.domain) {
		list.push(`https://${config.main_domain}`);
	}
	return list;
}

// Public version of the displayed notice. It identifies stale widgets, not a visitor.
function noticeVersion(config: SiteConfig): string {
	const text = config.privacy?.privacy_notice.trim();
	return config.privacy?.require_ack && text
		? createHash('sha256').update(JSON.stringify([config.id, text])).digest('hex') : '';
}

function acknowledged(config: SiteConfig, input: unknown): boolean {
	if (!config.privacy?.require_ack) return true;
	const version = noticeVersion(config);
	return !!version && !!input && typeof input === 'object' && 'notice_ack' in input && input.notice_ack === version;
}

const noticeChanged = 'Please reload this page and agree to the current visitor notice before continuing.';

/**
 * The 409 for a missing or outdated agreement. The message is for widgets that can only show it; the
 * current widget shows `notice` in place and sends `notice_version` once the visitor agrees, with no reload.
 */
function noticeRequired(config: SiteConfig): Record<string, string> {
	return { error: 'notice_required', message: noticeChanged, notice: config.privacy?.privacy_notice.trim() ?? '', notice_version: noticeVersion(config) };
}

export function createApp(deps: AppDeps): Hono {
	const env = deps.env ?? process.env;
	const agents = new AgentDirectory(deps.cache, deps.get);
	const controls = createConsole(deps.db, deps.sites, env, deps.cache, deps.post, deps.sampleFetch);
	const built = new Map<string, { revision: number; site: Site }>();

	async function site(host: string, fresh = false): Promise<Site | null> {
		const h = host.toLowerCase();
		let config = siteForHost(deps.sites, h);
		if (config === null && deps.aliases?.[h] !== undefined) {
			const base = deps.sites.find((s) => s.id === deps.aliases?.[h]);
			config = base ? { ...base, domain: h } : null;
		}
		if (config === null) {
			return null;
		}
		const active = await controls.config(config, fresh);
		config = active.config;
		const cached = built.get(config.domain);
		if (cached?.revision === active.revision) {
			return cached.site;
		}
		const apiKey = active.keys?.chat ?? env[config.ai.api_key_env] ?? '';
		const knowledge = new SiteKnowledge(deps.db, config.id, config.name, config.website, { about: config.about, skip_pages: config.skip_pages });
		const brain = siteBrain(config, knowledge, apiKey, deps.post);
		const limits = new Limits(deps.cache, config.id);
		const budgeted = new BudgetedBrain(brain, limits, config.limits.daily_replies);
		const made: Site = {
			revision: active.revision,
			config,
			knowledge,
			brain,
			budgeted,
			limits,
			apiKey, voiceOverride: active.keys?.voice,
			verifier: new SessionVerifier(deps.db, deps.cache, agents, config.id, audiences(config), { rate: config.limits.agent_rate }),
			conversations: new Conversations(deps.db, budgeted, deps.defer, {
				max_wait: 25,
				no_person: config.text.no_person,
				unavailable: config.text.unavailable,
				assistant_name: config.assistant_name,
				history: 30,
			}),
		};
		built.set(config.domain, { revision: active.revision, site: made });
		return made;
	}

	const app = new Hono();
	const tests = agentTests(deps.db, deps.cache, deps.agentFetch ?? fetch, deps.defer, env, deps.post);
	app.all('/v1/console/agent-test', (c) => controls.handle(c.req.raw, c.req.header('host')?.toLowerCase() ?? '', tests.manage));

	// Only managed canonical hosts serve the browser bridge. Opening the page never starts a conversation.
	app.use('/agent-test/*', async (c, next) => {
		const base = siteForHost(deps.sites, c.req.header('host') ?? '');
		if (!base || !controls.managed.has(base.id)) return c.notFound();
		await next();
	});
	app.get('/agent-test/ask', () => agentPage());
	app.post('/agent-test/ask', async (c) => {
		const s = await site(c.req.header('host') ?? '');
		if (!s) return c.notFound();
		return tests.ask(s.config, s.revision, c.req.raw);
	});
	app.get('/agent-test/keys/:id/:file', async (c) => {
		const doc = await keyDocument(deps.cache, c.req.header('host')?.toLowerCase() ?? '', c.req.param('id'), c.req.param('file'));
		return doc ? json(c, 200, doc) : c.notFound();
	});

	// Manual refresh only reads the configured public site. Like the daily run, it drops pages the
	// sitemap no longer lists, so the count matches the site. Pages that failed to load are kept, and
	// nothing is dropped unless the whole sitemap was read.
	app.post('/v1/console/refresh', (c) => controls.handle(c.req.raw, c.req.header('host')?.toLowerCase() ?? '',
		async (config, input) => {
			const response = (status: number, result: object) => Response.json({ domain: config.domain, ...result },
				{ status, headers: { 'cache-control': 'private, no-store' } });
			if (input.mode !== 'published') return response(400, {});
			if (await deps.cache.incr('manual_crawl_' + config.id, 60) !== 1) return response(429, {});
			const result = await crawl(deps.db, config.id, config.website, deps.get, {
				about: config.about, skip_pages: config.skip_pages,
			});
			const indexed = await deps.db.all('SELECT count(*)::int AS total FROM pages WHERE site = ?', [config.id]);
			return response(200, { pages: result.pages, failed: result.failed.length, indexed: Number(indexed[0]?.total ?? 0) });
		}));
	app.post('/v1/console/shopify', (c) => controls.handle(c.req.raw, c.req.header('host')?.toLowerCase() ?? ''));
	app.post('/v1/console/keys', (c) => controls.handle(c.req.raw, c.req.header('host')?.toLowerCase() ?? ''));
	app.post('/v1/console/records', (c) => controls.handle(c.req.raw, c.req.header('host')?.toLowerCase() ?? ''));
	app.post('/v1/console/wordpress', (c) => controls.handle(c.req.raw, c.req.header('host')?.toLowerCase() ?? ''));
	app.all('/v1/console', (c) => controls.handle(c.req.raw, c.req.header('host')?.toLowerCase() ?? ''));
	app.post('/v1/console/compare', (c) => controls.handle(c.req.raw, c.req.header('host')?.toLowerCase() ?? '',
		(config,input,keys,resolve) => comparison(config,input,keys.chat ?? env[config.ai.api_key_env],resolve,deps)));
	app.post('/v1/console/voice', (c) => controls.handle(c.req.raw, c.req.header('host')?.toLowerCase() ?? '',
		(config, input, keys) => voicePreview(config, input, deps, env, keys.voice)));
	app.all('/v1/console/playground', (c) => controls.handle(c.req.raw, c.req.header('host')?.toLowerCase() ?? '',
		(config, input, keys) => playground(config, input, deps.db, deps.cache, keys.chat ?? env[config.ai.api_key_env] ?? '', deps.post)));

	app.use('*', async (c, next) => {
		// A different instance can publish a new notice while this instance has cached settings.
		const fresh = c.req.path === '/embed.js' || (c.req.method === 'POST'
			&& (c.req.path === '/v1/chat' || c.req.path === '/v1/voice/session' || c.req.path === '/v1/leads'));
		const s = await site(c.req.header('host') ?? '', fresh);
		if (s === null) {
			return c.text('Not found.', 404, { 'Cache-Control': 'no-store' });
		}
		c.set('site' as never, s as never);
		// A new site has no pages yet: read them in the background, at most every 10 minutes, rather than wait for the daily run.
		if (!(await s.knowledge.hasPages()) && (await deps.cache.incr(`crawl_${s.config.id}`, 600)) === 1) {
			deps.defer(async () => {
				await crawl(deps.db, s.config.id, s.config.website, deps.get, { about: s.config.about, skip_pages: s.config.skip_pages });
			});
		}
		await next();
		if (controls.managed.has(s.config.id) && c.req.method === 'POST' && c.res.ok) {
			const kind = c.req.path === '/v1/chat' ? 'chat' : c.req.path === '/v1/voice/session' ? 'voice' : null;
			if (kind) deps.defer(() => controls.record(s.config.id, kind));
		}
	});

	const current = (c: Context): Site => c.get('site' as never) as Site;

	// ------------------------------------------------------------ discovery

	app.get('/.well-known/poppy.json', (c) => {
		const { config } = current(c);
		if (!config.agents) {
			return json(c, 404, { error: 'not_found' });
		}
		const organization: Record<string, string> = { name: config.name, domain: config.domain };
		if (config.logo_uri) {
			organization.logo_uri = config.logo_uri;
		}
		return json(c, 200, {
			protocol_version: '1.0',
			organization,
			auth: { disabled: true },
			agent: { protocols: [{ type: 'poppy', endpoint: `https://${config.domain}${ENDPOINT}`, description: config.description }] },
		}, { 'Cache-Control': 'public, max-age=300', 'Access-Control-Allow-Origin': '*' });
	});

	// ------------------------------------------------------------ Personal Agent Protocol

	async function conversation(c: Context, run: (s: Site, session: Session, body: string, query: Query) => Promise<{ status: number; body: unknown }>): Promise<Response> {
		const s = current(c);
		try {
			if (!s.config.agents) {
				throw PapError.notFound();
			}
			const body = c.req.method === 'POST' ? await c.req.text() : '';
			if (Buffer.byteLength(body) > MAX_BODY) {
				throw new PapError('invalid_request', 413, 'The body is too long.');
			}
			const path = new URL(c.req.url).pathname;
			const session = await s.verifier.verify({
				session: c.req.header('poppy-session') ?? null,
				version: c.req.header('poppy-version') ?? null,
				authorization: c.req.header('authorization') ?? null,
			}, c.req.method, `https://${s.config.domain}${path}`);
			// A verified Playground client uses the same PAP engine and site AI.
			// Keep its rows out of visitor reports and charge only the separate Playground allowance.
			const revision = await bridgeRevision(deps.cache, s.config.domain, session.client_id);
			if (revision !== null) {
				const followup = /^\/v1\/conversations\/[a-zA-Z0-9_-]+\/messages$/.test(path);
				if (revision !== s.revision || (path !== ENDPOINT && !followup) || c.req.method !== 'POST') throw PapError.notFound();
				const trial = new Conversations(deps.db, s.brain, deps.defer, {
					max_wait: 25, no_person: s.config.text.no_person, unavailable: s.config.text.unavailable,
					assistant_name: s.config.assistant_name, history: 30,
				});
				const result = await run({ ...s, conversations: trial }, { ...session, site: 'playground:' + session.site }, body, c.req.query());
				return json(c, result.status, result.body);
			}
			const result = await run(s, session, body, c.req.query());
			return json(c, result.status, result.body);
		} catch (e) {
			if (e instanceof PapError) {
				return json(c, e.status, e.body(), e.headers);
			}
			console.error(e);
			return json(c, 500, { error: 'server_error' });
		}
	}

	app.post(ENDPOINT, (c) => conversation(c, (s, session, body, q) => s.conversations.start(session, body, q)));
	app.post(`${ENDPOINT}/:id/messages`, (c) => conversation(c, (s, session, body, q) => s.conversations.message(session, c.req.param('id'), body, q)));
	app.get(`${ENDPOINT}/:id/events`, (c) => conversation(c, (s, session, _body, q) => s.conversations.events(session, c.req.param('id'), q)));
	app.post(`${ENDPOINT}/:id/handoff`, (c) => conversation(c, (s, session, body, q) => s.conversations.action(session, c.req.param('id'), 'handoff', body, q)));
	app.post(`${ENDPOINT}/:id/handoff/cancel`, (c) => conversation(c, (s, session, body, q) => s.conversations.action(session, c.req.param('id'), 'cancel', body, q)));
	app.post(`${ENDPOINT}/:id/close`, (c) => conversation(c, (s, session, body, q) => s.conversations.action(session, c.req.param('id'), 'close', body, q)));
	app.all(`${ENDPOINT}/*`, (c) => json(c, 404, { error: 'conversation_not_found' }));
	app.all(ENDPOINT, (c) => json(c, 405, { error: 'invalid_request' }, { Allow: 'POST' }));

	// ------------------------------------------------------------ website widget

	/** The widget's origin, when it is one of the site's pages; else null. */
	function allowedOrigin(c: Context): string | null {
		const origin = c.req.header('origin') ?? '';
		return current(c).config.origins.includes(origin) ? origin : null;
	}

	function widgetHeaders(origin: string): Record<string, string> {
		return { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
	}

	function clientIp(c: Context): string {
		return (c.req.header('x-forwarded-for') ?? '').split(',')[0].trim() || c.req.header('x-real-ip') || '';
	}

	function fail(c: Context, status: number, message: string, origin: string | null): Response {
		return json(c, status, { message }, origin ? widgetHeaders(origin) : {});
	}

	app.options('/v1/*', (c) => {
		const origin = allowedOrigin(c);
		if (origin === null) {
			return new Response(null, { status: 403 });
		}
		return new Response(null, {
			status: 204,
			headers: { ...widgetHeaders(origin), 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '600' },
		});
	});

	app.post('/v1/chat', async (c) => {
		const s = current(c);
		const origin = allowedOrigin(c);
		if (!s.config.chat) {
			return fail(c, 404, 'Chat is turned off.', origin);
		}
		if (origin === null) {
			return fail(c, 403, "This endpoint is for this website's own widget.", null);
		}
		// The visitor limit comes before the body is read or decoded, as it did before the notice check.
		if (!(await s.limits.allow(`chat_${visitor(clientIp(c))}`, 20, 300))) {
			return fail(c, 429, "You're sending messages quickly. Please wait a few minutes.", origin);
		}
		const raw = await c.req.text();
		let input: unknown = null;
		try {
			input = Buffer.byteLength(raw) <= MAX_BODY ? JSON.parse(raw) : null;
		} catch {
			input = null;
		}
		if (!acknowledged(s.config, input)) return json(c, 409, noticeRequired(s.config), widgetHeaders(origin));
		const list = input !== null && typeof input === 'object' && Array.isArray((input as { messages?: unknown }).messages) ? (input as { messages: unknown[] }).messages : [];
		const messages: ChatMessage[] = [];
		// What the visitor typed, for the lead and order checks. When the 2,000-character cut falls
		// inside a word, that word is dropped here, so a number or email cut in two can't pass as typed.
		// A word that ends right at the cut is whole and stays.
		const typed: string[] = [];
		// The widget already cuts long chats in steps of 6 up to 16; cut the same way here, so each
		// request repeats the one before it and the provider can read it from its cache.
		// The body is capped at MAX_BODY, so the whole list is bounded; a pre-cut would slide the window.
		const usable = list.filter((m) => {
			const r = m !== null && typeof m === 'object' ? (m as { role?: unknown; content?: unknown }) : {};
			return (r.role === 'user' || r.role === 'assistant') && typeof r.content === 'string' && r.content.trim() !== '';
		});
		for (const m of chatWindow(usable, CHAT_HISTORY, CHAT_STEP)) {
			const role = m !== null && typeof m === 'object' ? (m as { role?: unknown }).role : null;
			const content = m !== null && typeof m === 'object' && typeof (m as { content?: unknown }).content === 'string' ? ((m as { content: string }).content).trim() : '';
			if ((role === 'user' || role === 'assistant') && content !== '') {
				const chars = [...content];
				const kept = chars.slice(0, 2000).join('');
				messages.push({ role, content: kept });
				// A line heard on a voice call stays in the conversation, but it wasn't typed: an email or
				// order number in it can't pass the checks that ask for typed details.
				const spoken = (m as { spoken?: unknown }).spoken === true;
				if (role === 'user' && !spoken) {
					typed.push(chars.length > 2000 && /\S/.test(chars[2000]) ? kept.slice(0, lastSpace(kept) + 1) : kept);
				}
			}
		}
		if (!messages.length || messages[messages.length - 1].role !== 'user') {
			return fail(c, 400, 'Send at least one message from the visitor.', origin);
		}
		const page = input !== null && typeof input === 'object' && typeof (input as { page?: unknown }).page === 'string' ? (input as { page: string }).page : '';
		const sessionId = input !== null && typeof input === 'object' && typeof (input as { conversation?: unknown }).conversation === 'string' ? (input as { conversation: string }).conversation : '';
		const userText = typed.join('\n');
		const captured: { note: { delivered: boolean; message: string } | null } = { note: null };
		const tools: ChatTool[] = s.config.leads.enabled ? [{
			...CAPTURE_LEAD_TOOL,
			async call(args: unknown) {
				const record = args !== null && typeof args === 'object' ? args as Record<string, unknown> : {};
				const result = await submitLead(leadDeps(s), {
					email: record.email,
					name: record.name,
					phone: record.phone,
					summary: record.summary,
					page,
					channel: 'chat',
					userText,
					session: sessionId,
					ip: clientIp(c),
				});
				if (result.outcome.saved) {
					captured.note = { delivered: result.outcome.delivered, message: result.outcome.message };
				}
				return JSON.stringify(result.outcome);
			},
		}] : [];
		if (s.config.orders.url !== '') {
			tools.push({
				...LOOKUP_ORDER_TOOL,
				parameters: { ...LOOKUP_ORDER_TOOL.parameters },
				async call(args: unknown) {
					const record = args !== null && typeof args === 'object' ? args as Record<string, unknown> : {};
					return lookupGuestOrder({
						siteId: s.config.id,
						orders: s.config.orders,
						limits: s.limits,
						env,
						...(deps.post ? { post: deps.post } : {}),
						permitPrivate: env.DOORMAN_ALLOW_PRIVATE === '1',
					}, { order_number: record.order_number, email: record.email, userText, visitor: visitor(clientIp(c)) });
				},
			});
		}
		// The visitor's page: the widget sends the sections, tabs and links it can show.
		const shown: ShowAction[] = [];
		const pageActions = readPageActions(input);
		if (pageActions.length) {
			tools.push(showOnPageTool(pageActions, shown));
		}
		let reply = '';
		try {
			reply = (await s.budgeted.reply(messages, { channel: 'web', tools, conversation: webConversation(s.config.id, sessionId, env.VISITOR_SALT) })).trim();
		} catch (e) {
			console.error(e);
		}
		const note = captured.note;
		const body: { reply: string; request?: boolean; saved?: boolean; delivered?: boolean; actions?: ShowAction[] } = { reply: reply || note?.message || s.config.text.unavailable };
		// Only the model's own reply carries what it showed. When its last turn failed after a saved
		// lead, the reply is the saved-lead note, and the targets it picked earlier stay off.
		if (reply && reply !== note?.message && shown.length) {
			body.actions = shown;
		}
		if (note !== null) {
			body.request = true;
			body.saved = true;
			body.delivered = note.delivered;
		}
		return json(c, 200, body, widgetHeaders(origin));
	});

	/**
	 * The key for this site's speech-to-speech voice provider: the chat key when chat is on the same
	 * provider, or the provider's own variable (ai.voice_key_env, else XAI_API_KEY, OPENAI_API_KEY or
	 * GEMINI_API_KEY). Empty for Deepgram, which has its own.
	 */
	function voiceKey(s: Site): string {
		if (s.voiceOverride !== undefined) return s.voiceOverride;
		const provider = s.config.voice_provider;
		if (provider === 'vapi') return env[providerVoiceKey(s.config, provider)]?.trim() ?? '';
		if (!isRealtimeProvider(provider)) {
			return '';
		}
		if (provider === 'xai' && xaiStandIn(s)) {
			return s.apiKey.trim();
		}
		const name = voiceKeyEnv(provider, s.config.ai.base_url, s.config.ai.api_key_env, s.config.ai.voice_key_env);
		return (env[name] ?? '').trim();
	}

	/**
	 * True when a local run points chat at a stand-in with DOORMAN_AI_BASE_URL. xAI voice then goes to
	 * that stand-in with the chat key, as before, instead of to api.x.ai.
	 */
	function xaiStandIn(s: Site): boolean {
		const standIn = (env.DOORMAN_AI_BASE_URL ?? '').trim();
		return standIn !== '' && s.config.ai.base_url === standIn;
	}

	/** True when this site's voice provider has a key. The Deepgram key is never the chat key. */
	function voiceReady(s: Site): boolean {
		if (!s.config.voice) {
			return false;
		}
		if (s.config.voice_provider === 'deepgram') {
			return (s.voiceOverride ?? env.DEEPGRAM_API_KEY ?? '').trim() !== '';
		}
		return voiceKey(s) !== '';
	}

	/** The instructions both voice providers speak from, including the site-search tool and, when it is on, lead capture. */
	async function voiceInstructions(s: Site): Promise<string> {
		const reminder = ["Use the search_site tool to look up anything the site information above doesn't answer."];
		if (s.config.leads.enabled) {
			reminder.push(handoffReminder());
		}
		return `${await s.brain.system({ channel: 'voice' })}\n\n${reminder.join(' ')}`;
	}

	function leadDeps(s: Site): LeadDeps {
		return {
			db: deps.db,
			cache: deps.cache,
			limits: s.limits,
			siteId: s.config.id,
			siteName: s.config.name,
			origins: s.config.origins,
			leads: s.config.leads,
			env,
			...(deps.post ? { post: deps.post } : {}),
			permitPrivate: env.DOORMAN_ALLOW_PRIVATE === '1',
		};
	}

	/** search_site, then capture_lead when this site takes visitor requests. */
	function voiceTools(s: Site): { type: 'function'; name: string; description: string; parameters: object }[] {
		const search = {
			type: 'function' as const,
			name: 'search_site',
			description: "Search this website's pages. Returns the best matching pages with their text.",
			parameters: { type: 'object', properties: { query: { type: 'string', description: 'A few keywords' } }, required: ['query'] },
		};
		if (!s.config.leads.enabled) {
			return [search];
		}
		return [search, { type: 'function', ...CAPTURE_LEAD_TOOL }];
	}

	/** Gives the widget a short-lived token so the browser can open its own connection to the voice API. */
	app.post('/v1/voice/session', async (c) => {
		const s = current(c);
		const origin = allowedOrigin(c);
		if (!voiceReady(s)) {
			return fail(c, 404, 'Voice is turned off.', origin);
		}
		if (origin === null) {
			return fail(c, 403, "This endpoint is for this website's own widget.", null);
		}
		const unavailable = "Voice isn't available right now. Please use the chat instead.";
		if (s.config.privacy?.require_ack) {
			// Bound refused attempts separately so a changed notice doesn't use a voice session.
			if (!(await s.limits.allow(`voice_intake_${visitor(clientIp(c))}`, 20, 300))) {
				return fail(c, 429, unavailable, origin);
			}
			const raw = await c.req.text();
			let input: unknown = null;
			try { if (Buffer.byteLength(raw) <= 1024) input = JSON.parse(raw); } catch { /* missing acknowledgment */ }
			if (!acknowledged(s.config, input)) return json(c, 409, noticeRequired(s.config), widgetHeaders(origin));
		}
		if (!(await s.limits.allow(`voice_${visitor(clientIp(c))}`, 4, 600))
			|| !(await s.limits.allow(`voice_${Limits.today()}`, s.config.limits.daily_voice, 86400))) {
			return fail(c, 429, unavailable, origin);
		}
		const max_seconds = 60 * Math.max(1, s.config.limits.voice_minutes);
		if (s.config.voice_provider === 'vapi') {
			const session = await vapiSession(deps.post ?? postJson, {
				apiKey: voiceKey(s), model: s.config.ai.voice_model, voice: s.config.ai.voice_name,
				allowedModels: s.config.ai.voice_models,
				maxSeconds: max_seconds, greeting: s.config.text.greeting,
				instructions: await siteBrain({ ...s.config, leads: { ...s.config.leads, enabled: false } }, s.knowledge, '', deps.post)
					.system({ channel: 'voice' }),
			});
			return session ? json(c, 200, session, { ...widgetHeaders(origin), 'Cache-Control': 'private, no-store' })
				: fail(c, 502, unavailable, origin);
		}
		const instructions = await voiceInstructions(s);
		if (s.config.voice_provider === 'deepgram') {
			const token = await grantDeepgramToken(deps.post ?? postJson, s.voiceOverride ?? env.DEEPGRAM_API_KEY ?? '', s.config.deepgram.endpoint);
			if (token === null) {
				return fail(c, 502, unavailable, origin);
			}
			return json(c, 200, {
				provider: 'deepgram',
				url: s.config.deepgram.endpoint,
				token,
				protocols: deepgramProtocols(token),
				max_seconds,
				sample_rate: DEEPGRAM_SAMPLE_RATE,
				settings: deepgramSettings(s.config.deepgram, instructions, s.config.text.greeting, s.config.leads.enabled ? [CAPTURE_LEAD_TOOL] : []),
			}, widgetHeaders(origin));
		}
		const provider = s.config.voice_provider;
		if (!isRealtimeProvider(provider)) {
			return fail(c, 502, unavailable, origin);
		}
		const session = await realtimeSession(deps.post ?? postJson, {
			provider,
			apiKey: voiceKey(s),
			// xAI voice uses the chat address when chat is on xAI too, and xAI's own otherwise.
			baseUrl: s.voiceOverride === undefined && (hostOf(s.config.ai.base_url) === 'api.x.ai' || xaiStandIn(s)) ? s.config.ai.base_url : 'https://api.x.ai/v1',
			model: s.config.ai.voice_model,
			voice: s.config.ai.voice_name,
			instructions,
			tools: voiceTools(s),
			maxSeconds: max_seconds,
		});
		if (session === null) {
			return fail(c, 502, unavailable, origin);
		}
		return json(c, 200, session, widgetHeaders(origin));
	});

	/** Site search for the voice agent's tool. It returns only the site's public pages. */
	app.get('/v1/search', async (c) => {
		const s = current(c);
		const origin = allowedOrigin(c);
		if (!s.config.voice) {
			return fail(c, 404, 'Voice is turned off.', origin);
		}
		if (origin === null) {
			return fail(c, 403, "This endpoint is for this website's own widget.", null);
		}
		if (!(await s.limits.allow(`search_${visitor(clientIp(c))}`, 40, 600))) {
			return fail(c, 429, 'Too many searches.', origin);
		}
		const query = [...(c.req.query('q') ?? '').trim()].slice(0, 200).join('');
		return json(c, 200, { pages: query === '' ? [] : await s.knowledge.search(query, 3) }, widgetHeaders(origin));
	});

	/** Voice tool: the browser forwards capture_lead here. Chat runs the same submit on the server. */
	app.post('/v1/leads', async (c) => {
		const s = current(c);
		const origin = allowedOrigin(c);
		if (!s.config.leads.enabled) {
			return fail(c, 404, 'Lead capture is turned off.', origin);
		}
		if (origin === null) {
			return fail(c, 403, "This endpoint is for this website's own widget.", null);
		}
		if (!(await s.limits.allow(`lead_intake_${visitor(clientIp(c))}`, 20, 300))) {
			return fail(c, 429, 'Too many requests. Please wait a few minutes.', origin);
		}
		const raw = await c.req.text();
		if (Buffer.byteLength(raw) > 16384) {
			return fail(c, 400, 'That request is too long.', origin);
		}
		let body: unknown = null;
		try {
			body = JSON.parse(raw);
		} catch {
			body = null;
		}
		if (body === null || typeof body !== 'object' || Array.isArray(body)) {
			return fail(c, 400, 'Send the visitor email and a short summary.', origin);
		}
		// A lead from a call carries the same agreement; an owner may require it while the call is on.
		if (!acknowledged(s.config, body)) return json(c, 409, noticeRequired(s.config), widgetHeaders(origin));
		const record = body as Record<string, unknown>;
		const result = await submitLead(leadDeps(s), {
			email: record.email,
			name: record.name,
			phone: record.phone,
			summary: record.summary,
			page: typeof record.page === 'string' ? record.page : '',
			channel: 'voice',
			session: typeof record.session === 'string' ? record.session : '',
			ip: clientIp(c),
		});
		return json(c, result.status, result.outcome, widgetHeaders(origin));
	});

	/** The script a site adds to its pages: it configures the widget and loads it. */
	app.get('/embed.js', (c) => {
		const { config } = current(c);
		const base = `https://${config.domain}`;
		const settings = {
			rest: `${base}/v1/`,
			worklet: versionedAsset(base, 'mic-worklet.js', WORKLET_VERSION),
			chat: config.chat,
			privacyNotice: config.privacy?.privacy_notice.trim() || '',
			requireAck: config.privacy?.require_ack === true,
			noticeVersion: noticeVersion(config),
			voice: voiceReady(current(c)),
			position: widgetPosition(config.position || env.DOORMAN_POSITION),
			invite: config.invite.enabled ? { text: config.invite.text, delay: config.invite.delay } : null,
			color: /^#[0-9a-f]{3,8}$/i.test(config.color) ? config.color : '#1f2937',
			text: {
				title: config.text.title,
				subtitle: config.text.subtitle,
				greeting: config.text.greeting,
				open: 'Open the assistant',
				close: 'Close',
				dismiss: 'Hide this message',
				input: 'Type your question',
				send: 'Send',
				talk: 'Talk',
				stop: 'End call',
				connecting: 'Connecting…',
				resume: 'Continue the call',
				listening: 'Listening. Go ahead.',
				mic: 'Allow the microphone to talk with the assistant.',
				error: 'Something went wrong. Please try again.',
				ended: 'Call ended.',
				sent: 'Your request was sent. The team will follow up by email.',
				saved: 'Your request was saved. Please also use the contact page if you need a reply soon.',
			},
		};
		const script = config.chat || settings.voice ? embedScript(base, settings) : '/* The assistant is turned off. */\n';
		return new Response(script, {
			headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': EMBED_CACHE, 'Access-Control-Allow-Origin': '*' },
		});
	});

	app.get('/', (c) => c.text(`Doorman.ai answers here for ${current(c).config.name}.`, 200, { 'Cache-Control': 'public, max-age=300' }));

	/** Configures the widget, then loads it. `data-position` on the embed tag overrides the env default. */
	function embedScript(base: string, settings: { position: string }): string {
		const json = JSON.stringify(settings).replace(/</g, '\\u003c');
		const positions = JSON.stringify(WIDGET_POSITIONS);
		const widget = JSON.stringify(versionedAsset(base, 'widget.js', WIDGET_VERSION));
		return `(function(){if(window.DoormanAi)return;var settings=${json};var me=document.currentScript;if(!me){var nodes=document.getElementsByTagName('script');for(var i=nodes.length-1;i>=0;i--){if(nodes[i].src&&nodes[i].src.indexOf('/embed.js')!==-1){me=nodes[i];break;}}}var chosen=me&&(me.getAttribute('data-position')||'').trim().toLowerCase();if(${positions}.indexOf(chosen)!==-1)settings.position=chosen;window.DoormanAi=settings;var s=document.createElement('script');s.src=${widget};s.defer=true;document.head.appendChild(s);})();\n`;
	}

	app.notFound((c) => c.text('Not found.', 404, { 'Cache-Control': 'no-store' }));

	return app;
}

/** Index of the last whitespace character in `text`, or -1. */
function lastSpace(text: string): number {
	for (let i = text.length - 1; i >= 0; i--) {
		if (/\s/.test(text[i])) {
			return i;
		}
	}
	return -1;
}
