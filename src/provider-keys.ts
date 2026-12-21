/** Site-owned provider credentials. Only opaque identifiers leave this module.
 * The deployment's key bindings are never overwritten by Admin.
 */
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { type Db, type Cache, now } from './store.ts';
import { Limits } from './limits.ts';
import { chatTransport } from './claude.ts';
import { postJson } from './http.ts';
import { lowEffort } from './core/brain.ts';
import type { SiteConfig } from './sites.ts';
import { chatKeyEnv, chatProvider, deepgramConfig, providerOptions, urls, voiceKey } from './providers.ts';
import { isRealtimeProvider, REALTIME_DEFAULTS, realtimeSession } from './voice/realtime.ts';
import { vapiAccess } from './voice/vapi.ts';
import { grantDeepgramToken, type VoiceProvider } from './voice/deepgram.ts';

type Env = Record<string, string | undefined>;
type Fields = Record<string, string | boolean | number>;
type Provider = VoiceProvider | 'meta' | 'anthropic';
export type StoredKey = { id: string; provider: Provider; created: number; sealed: string };
export type Credentials = { chat?: string; voice?: string; chatRef: string };
export type SavedSettings = { revision: number; changes: Fields; updated: number; provider_keys: StoredKey[] };
type Channel = 'chat' | 'voice';
type Dependencies = { db: Db; cache: Cache; env: Env; post?: typeof postJson; probeFetch?: typeof fetch };

function master(env: Env) {
	const key = env.DOORMAN_KEYS_MASTER ?? '';
	return /^[0-9a-f]{64}$/i.test(key) ? Buffer.from(key, 'hex') : null;
}

function context(site: SiteConfig, key: Omit<StoredKey,'sealed'>) {
	return Buffer.from(JSON.stringify(['doorman/provider/v1', site.id, key.provider, key.id, key.created]));
}

function seal(secret: Buffer, site: SiteConfig, provider: Provider, value: string): StoredKey {
	const row = { id: randomBytes(12).toString('hex'), provider, created: now() };
	const iv = randomBytes(12);
	const enc = createCipheriv('aes-256-gcm', secret, iv);
	enc.setAAD(context(site, row));
	const data = Buffer.concat([enc.update(value, 'utf8'), enc.final()]);
	return { ...row, sealed: Buffer.concat([iv, enc.getAuthTag(), data]).toString('base64') };
}

function open(secret: Buffer | null, site: SiteConfig, key?: StoredKey) {
	if (!secret || !key) return '';
	try {
		const bytes = Buffer.from(key.sealed, 'base64');
		const dec = createDecipheriv('aes-256-gcm', secret, bytes.subarray(0,12));
		dec.setAAD(context(site, key));
		dec.setAuthTag(bytes.subarray(12,28));
		return Buffer.concat([dec.update(bytes.subarray(28)), dec.final()]).toString('utf8');
	} catch { return ''; }
}

// undefined uses the original deployment binding. A broken reference fails closed.
export function credentials(site: SiteConfig, env: Env, saved: StoredKey[], changes: Fields): Credentials {
	function get(ref: Fields[string], provider: string) {
		if (!ref) return undefined;
		if (provider === 'custom') return '';
		return open(master(env), site, saved.find(k => k.id === ref && k.provider === provider));
	}
	return {
		chat: get(changes.chat_key, chatProvider(site)),
		voice: get(changes.voice_key, site.voice_provider),
		chatRef: String(changes.chat_key || ''),
	};
}

export function availableKeys(options: ReturnType<typeof providerOptions>, saved: StoredKey[], env: Env) {
	const enabled = Boolean(master(env)) && env.DOORMAN_PUBLISH === 'enabled';
	function describe(p: typeof options.chat[number]) {
		if (!enabled || p.id === 'custom' || p.status === 'restricted' || p.status === 'invalid') return p;
		const keys = saved.filter(k => k.provider === p.id).map(({ id, created }) => ({ id, created }));
		return { ...p, deployment: p.status === 'configured', keys, status: keys.length ? 'configured' : p.status };
	}
	return { chat: options.chat.map(describe), voice: options.voice.map(describe) };
}

// Bind a short-lived successful test to exactly this input. A save requires no second paid request.
function receipt(secret: Buffer, site: SiteConfig, provider: string, channel: Channel, model: string, value: string, until: number) {
	const signing = createHmac('sha256', secret).update('doorman/connection-test/v1').digest();
	return createHmac('sha256', signing).update(JSON.stringify([site.id, provider, channel, model, value, until])).digest('hex');
}

// Return fixed categories only. Never forward the provider body, message, headers or key.
function claudeIssue(status: number, body: string) {
	if (status === 401) return 'authentication';
	if (status === 403) return 'permission';
	if (status === 402) return 'billing';
	if (status === 404) return 'model';
	if (status !== 400 && status !== 429 && status !== 422) return undefined;
	try {
		const error = JSON.parse(body)?.error;
		if (error?.type === 'billing_error') return 'billing';
		if (error?.details?.error_code === 'enforced_spend_limit_reached') return 'spend';
	} catch { /* Fall back to HTTP status. */ }
	return status === 429 ? 'rate' : 'request';
}

async function probe(post: typeof postJson, site: SiteConfig, env: Env, provider: Provider,
	channel: Channel, model: string, value: string, probeFetch?: typeof fetch) {
	let status = 0;
	let issue: string | undefined;
	const send: typeof postJson = async (url, headers, body) => {
		const result = await post(url, headers, body, 18000);
		status = result?.status ?? 0;
		if (provider === 'anthropic' && result) issue = claudeIssue(status, result.body);
		return result;
	};
	try {
		if (provider === 'vapi') {
			status = await vapiAccess(value, probeFetch);
			if (status === 200) return {result:'connected', issue};
		} else if (provider === 'deepgram') {
			const config = deepgramConfig(site, env);
			if (config && await grantDeepgramToken(send, value, config.endpoint)) return {result:'connected', issue};
		} else if (channel === 'voice' && isRealtimeProvider(provider)) {
			const session = await realtimeSession(send, {
				provider, apiKey: value, baseUrl: urls[provider], model,
				voice: REALTIME_DEFAULTS[provider].voice, instructions: 'Connection test.', tools: [], maxSeconds: 60,
			});
			if (session) return {result:'connected', issue};
		} else {
			const result = await chatTransport(send)(urls[provider] + '/chat/completions', { Authorization: 'Bearer ' + value }, {
				model, messages: [{ role: 'user', content: 'Reply with OK.' }],
				[provider === 'openai' ? 'max_completion_tokens' : 'max_tokens']: provider === 'meta' || provider === 'anthropic' ? 600 : 256,
				...(lowEffort(new URL(urls[provider]).hostname, model) ? { reasoning_effort: 'low' } : {}),
			});
			if (result?.status === 200) {
				const answer = JSON.parse(result.body)?.choices?.[0]?.message?.content;
				if (typeof answer === 'string' && answer.trim()) return {result:'connected', issue};
			}
		}
	} catch { /* Never return or log a provider's response or exception. */ }
	const result = status === 401 || status === 403 ? 'denied'
		: status === 429 || status === 402 ? 'quota'
		: [400,404,422].includes(status) ? 'model' : 'unavailable';
	return { result, issue };
}

export async function keyRequest(request: Request, site: SiteConfig, current: SavedSettings, exists: boolean, deps: Dependencies) {
	const { env, db, cache } = deps;
	const secret = master(env);
	const reply = (result: string, status = 200, extra: Record<string, unknown> = {}) =>
		Response.json({ domain: site.domain, result, ...extra }, { status, headers: { 'Cache-Control':'private, no-store' } });
	if (!secret || env.DOORMAN_PUBLISH !== 'enabled') return reply('disabled', 403);
	if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/json') return reply('invalid', 405);
	const raw = await request.text();
	if (Buffer.byteLength(raw) > 4096) return reply('invalid', 413);
	let input;
	try { input = JSON.parse(raw); } catch { return reply('invalid', 400); }
	if (!input || typeof input !== 'object' || Array.isArray(input)) return reply('invalid', 400);
	const { action, provider, channel, model, ref, value, until, proof } = input;
	if (input.revision !== current.revision) return reply('stale', 409);
	if ((channel !== 'chat' && channel !== 'voice') || typeof provider !== 'string' ||
		(!isRealtimeProvider(provider) && provider !== 'vapi' && provider !== 'deepgram' && provider !== 'meta' && provider !== 'anthropic') ||
		((provider === 'meta' || provider === 'anthropic') && channel !== 'chat') || ((provider === 'deepgram' || provider === 'vapi') && channel !== 'voice') || typeof ref !== 'string') return reply('invalid', 400);
	const catalog = providerOptions(site, env);
	const choice = (channel === 'chat' ? catalog.chat : catalog.voice).find(p => p.id === provider);
	const saved = current.provider_keys;
	const row = saved.find(k => k.provider === provider && k.id === ref);
	let next: StoredKey[];
	let added = '';
	if (action === 'remove') {
		if (!row || value !== undefined) return reply('invalid', 400);
		if (current.changes.chat_key === ref || current.changes.voice_key === ref) return reply('in-use', 409);
		next = saved.filter(k => k.id !== ref);
	} else {
		if (!choice || choice.status === 'restricted' || choice.status === 'invalid' ||
			typeof model !== 'string' || !choice.models.includes(model)) return reply('invalid', 400);
		if (value !== undefined && (ref || typeof value !== 'string' || !/^[!-~]{8,2048}$/.test(value))) return reply('invalid', 400);
		if (action === 'test') {
			if (!(await new Limits(cache, site.id).allow('provider_test', 12, 300))) return reply('limited', 429);
			const name = provider === 'deepgram' ? 'DEEPGRAM_API_KEY' :
				(provider === 'vapi' || (channel === 'voice' && isRealtimeProvider(provider))) ? voiceKey(site, provider)
				: chatProvider(site) === provider ? site.ai.api_key_env : chatKeyEnv(provider);
			const candidate = value ?? (ref ? open(secret, site, row) : env[name]?.trim());
			if (!candidate) return reply('invalid', 400);
			const {result, issue} = await probe(deps.post ?? postJson, site, env, provider, channel, model, candidate, deps.probeFetch);
			if (result !== 'connected' || !value) return reply(result, 200, { issue });
			const expires = now() + 300;
			return reply(result, 200, { until: expires, proof: receipt(secret, site, provider, channel, model, candidate, expires) });
		}
		if (action !== 'save' || !value || !Number.isSafeInteger(until) || until <= now() ||
			typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof) ||
			!timingSafeEqual(Buffer.from(proof), Buffer.from(receipt(secret, site, provider, channel, model, value, until))))
			return reply('invalid', 400);
		if (saved.filter(k => k.provider === provider).length >= 4) return reply('full', 409);
		const entry = seal(secret, site, provider, value);
		added = entry.id;
		next = [entry, ...saved];
	}
	// Both publication and key edits compare the same row, so a concurrent delete
	// cannot leave a published channel pointing at a removed key.
	const count = exists
		? await db.run('UPDATE doorman_settings SET provider_keys=(?::text)::jsonb WHERE site=? AND revision=? AND provider_keys=(?::text)::jsonb',
			[JSON.stringify(next), site.id, current.revision, JSON.stringify(saved)])
		: await db.run("INSERT INTO doorman_settings (site,revision,changes,updated,provider_keys) VALUES (?,0,'{}',0,(?::text)::jsonb) ON CONFLICT (site) DO NOTHING",
			[site.id, JSON.stringify(next)]);
	if (count !== 1) return reply('stale', 409);
	return reply(added ? 'saved' : 'removed', 200, { id:added, providers: availableKeys(catalog, next, env) });
}
