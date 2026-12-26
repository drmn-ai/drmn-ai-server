/**
 * Optional management API for hosted sites. The private admin calls this from its
 * server, never from a widget. Only presentation, instructions, switches and
 * approved model IDs and bounded usage settings may be changed. The separate records route requires write access.
 */
import { applyProviders, providerFields, providerKeys, selection } from './providers.ts';
import { availableKeys, credentials, keyRequest, type Credentials, type SavedSettings } from './provider-keys.ts';
import type { postJson } from './http.ts';
import { inboxCounts, records } from './records.ts';
import { checkShopify } from './orders.ts';
import { Limits } from './limits.ts';
import { wordpress } from './wordpress.ts';
import { vapiLifecycle } from './voice/vapi.ts';
import { timingSafeEqual } from 'node:crypto';
import { now, type Db, type Cache } from './store.ts';
import { WIDGET_POSITIONS, type SiteConfig } from './sites.ts';

type Env = Record<string, string | undefined>;
type Fields = Record<string, string | number | boolean>;
type Revision = SavedSettings & { exists: boolean };

const lengths: Record<string, number> = {
	privacy_notice: 300,
	assistant_name: 80,
	title: 120,
	subtitle: 220,
	greeting: 800,
	description: 1200,
	instructions: 8000,
	about: 8000,
	invite_text: 160,
	unavailable: 500,
	no_person: 500,
};

function defaults(s: SiteConfig, env: Env): Fields {
	return {
		...providerFields(s), chat_key: '', voice_key: '',
		assistant_name: s.assistant_name,
		instructions: s.instructions,
		about: s.about,
		description: s.description,
		title: s.text.title,
		subtitle: s.text.subtitle,
		greeting: s.text.greeting,
		unavailable: s.text.unavailable,
		no_person: s.text.no_person,
		chat: s.chat,
		voice: s.voice,
		agents: s.agents,
		leads: s.leads.enabled,
		resolved_days: s.privacy?.resolved_days ?? 0,
		privacy_notice: s.privacy?.privacy_notice ?? '',
		require_ack: s.privacy?.require_ack ?? false,
		position: s.position || env.DOORMAN_POSITION || 'bottom-right',
		color: s.color,
		invite_enabled: s.invite.enabled,
		invite_text: s.invite.text,
		invite_delay: s.invite.delay,
		daily_replies: s.limits.daily_replies,
		daily_voice: s.limits.daily_voice,
		voice_minutes: s.limits.voice_minutes,
	};
}

function valid(s: SiteConfig, base: Fields, key: string, value: unknown): boolean {
	if (!Object.hasOwn(base, key) || typeof base[key] !== typeof value) return false;
	if (key === 'resolved_days') return typeof value === 'number' && [0, 30, 90, 180, 365].includes(value);
	if (value === base[key]) return true;
	if (typeof value === 'boolean') return key !== 'leads' || !value || !s.orders.url;
	if (typeof value === 'number')
		return (
			Number.isInteger(value) &&
			(key === 'invite_delay' ? value >= 0 && value <= 120 : value >= 1 && value <= Number(base[key]))
		);
	if (typeof value !== 'string' || value.includes('\0')) return false;
	if (providerKeys.includes(key)) return true; // Validate the merged provider and model together.
	if (key === 'color') return /^#[0-9a-f]{6}$/i.test(value);
	if (key === 'position') return WIDGET_POSITIONS.some((p) => p === value);
	return (
		[...value].length <= lengths[key] &&
		(['assistant_name', 'instructions', 'about', 'subtitle', 'privacy_notice'].includes(key) || value.trim().length > 0)
	);
}

function apply(s: SiteConfig, base: Fields, changes: Fields, env: Env): SiteConfig {
	const result = structuredClone(s);
	applyProviders(result, s, env, changes);
	for (const [key, value] of Object.entries(changes)) {
		if (!valid(s, base, key, value)) continue;
		switch (key) {
			case 'title':
			case 'subtitle':
			case 'greeting':
			case 'unavailable':
			case 'no_person':
				result.text[key] = String(value);
				break;
			case 'daily_voice':
			case 'daily_replies':
			case 'voice_minutes':
				result.limits[key] = Number(value);
				break;
			case 'invite_text':
				result.invite.text = String(value);
				break;
			case 'invite_delay':
				result.invite.delay = Number(value);
				break;
			case 'invite_enabled':
				result.invite.enabled = Boolean(value);
				break;
			case 'resolved_days':
			case 'privacy_notice':
			case 'require_ack':
				result.privacy ??= { resolved_days: 0, privacy_notice: '', require_ack: false };
				if (key === 'resolved_days') result.privacy.resolved_days = Number(value);
				if (key === 'privacy_notice') result.privacy.privacy_notice = String(value);
				if (key === 'require_ack') result.privacy.require_ack = Boolean(value);
				break;
			case 'leads':
				result.leads.enabled = Boolean(value);
				break;
			case 'chat':
			case 'voice':
			case 'agents':
				result[key] = Boolean(value);
				break;
			case 'instructions':
			case 'about':
			case 'assistant_name':
			case 'description':
			case 'color':
			case 'position':
				result[key] = String(value);
				break;
		}
	}
	return result;
}

function reply(status: number, data: unknown) {
	return Response.json(data, {
		status,
		headers: { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' },
	});
}

async function usage(db: Db, site: string) {
	const today = Math.floor(now() / 86400);
	const start = (today - 29) * 86400;
	const date = new Date(today * 86400000).toISOString().slice(0, 10).replaceAll('-', '');
	const counters = ['replies', 'voice'].map((bucket) => 'lim_' + site + '_' + bucket + '_' + date + '_' + today);
	const [rows, pages, limits, inbox] = await Promise.all([
		db.all(
			`SELECT created_at / 86400 AS day, 'agents' AS kind, count(*)::int AS total FROM conversations WHERE site=? AND created_at>=? GROUP BY 1
    UNION ALL SELECT created_at / 86400, 'leads', count(*)::int FROM leads WHERE site=? AND created_at>=? GROUP BY 1
    UNION ALL SELECT day,kind,total FROM doorman_daily WHERE site=? AND day>=?`,
			[site, start, site, start, site, today - 29],
		),
		db.all('SELECT count(*)::int AS pages, max(fetched_at) AS fetched FROM pages WHERE site=?', [site]),
		db.all('SELECT k,v FROM kv WHERE k IN (?,?) AND expires>?', [...counters, now()]),
		inboxCounts(db, site),
	]);
	const [replies, voice] = counters.map((k) => Number(limits.find((r) => r.k === k)?.v ?? 0));
	return { today, rows, pages: pages[0].pages, fetched: pages[0].fetched, replies, voice, inbox };
}

/**
 * The ids of the sites the console manages now. Only these sites use their saved settings, so
 * maintenance uses the same list before it acts on one.
 */
export function managedSites(sites: SiteConfig[], env: Env): Set<string> {
	const key = env.DOORMAN_CONTROL_KEY?.trim() ?? '';
	const hosts = (env.DOORMAN_CONTROL_HOSTS ?? '').split(',').map((h) => h.trim());
	return new Set(sites.filter((s) => key.length >= 32 && hosts.includes(s.domain)).map((s) => s.id));
}

export function createConsole(db: Db, sites: SiteConfig[], env: Env, counter: Cache, post?: typeof postJson, probeFetch?: typeof fetch) {
	const key = env.DOORMAN_CONTROL_KEY?.trim() ?? '';
	const hosts = (env.DOORMAN_CONTROL_HOSTS ?? '').split(',').map((h) => h.trim());
	const managed = managedSites(sites, env);
	const cache = new Map<string, { expires: number; row: Revision }>();
	async function read(s: SiteConfig, fresh = false): Promise<Revision> {
		const cached = cache.get(s.id);
		if (!fresh && cached && cached.expires > Date.now()) return cached.row;
		const rows = await db.all('SELECT revision,changes,updated,provider_keys FROM doorman_settings WHERE site=?', [s.id]);
		const row: Revision = rows.length ? { ...(rows[0] as SavedSettings), exists:true }
			: { revision:0, changes:{}, updated:0, provider_keys:[], exists:false };
		cache.set(s.id, { expires: Date.now() + 10000, row });
		return row;
	}
	async function handle(
		request: Request,
		host: string,
		preview?: (config: SiteConfig, input: Record<string, unknown>, keys: Credentials, resolve: (provider:string,model:string,ref:string)=>{site:SiteConfig;apiKey:string}|null) => Promise<Response>,
	): Promise<Response> {
		const target = new URL(request.url).searchParams.get('site') ?? host;
		const site = sites.find((s) => s.domain === target);
		if (host !== hosts[0]) return reply(404, { error: 'Not found' });
		const supplied = Buffer.from(request.headers.get('authorization') ?? '');
		const expected = Buffer.from('Bearer ' + key);
		if (!site || !managed.has(site.id) || supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
			return reply(404, { error: 'Not found' });
		if (new URL(request.url).pathname === '/v1/console/records')
			return env.DOORMAN_PUBLISH === 'enabled' ? records(request, db, site) : reply(403, { error: 'Read only' });
		if (new URL(request.url).pathname === '/v1/console/wordpress') return wordpress(request, db);
		if (new URL(request.url).pathname === '/v1/console/shopify') {
			if (request.method !== 'POST' || site.orders.provider !== 'shopify' || !site.orders.url)
				return reply(404, { error: 'Not found' });
			let input: unknown = null;
			try {
				if (request.headers.get('content-type')?.startsWith('application/json')) input = JSON.parse(await request.text());
			} catch {
				input = null;
			}
			if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 0)
				return reply(400, { error: 'Unexpected input' });
			if (!await new Limits(counter, site.id).allow('shopify_access', 5, 60))
				return reply(429, { error: 'Check limit' });
			const state = await checkShopify(site.orders, site.id, env, post, env.DOORMAN_ALLOW_PRIVATE === '1');
			return state ? reply(200, { domain: site.domain, ...state }) : reply(502, { error: 'Could not check Shopify' });
		}
		const current = await read(site, true);
		if (new URL(request.url).pathname === '/v1/console/keys') {
			const response = await keyRequest(request, site, current, current.exists, {db, env, cache: counter, post, probeFetch});
			cache.delete(site.id);
			return response;
		}
		const base = defaults(site, env);
		const modelInfo = (effective: SiteConfig, changes: Fields) => {
			const { options, chat, voice } = selection(site, env, providerFields(effective));
			return {
				model: effective.ai.model, voiceProvider: effective.voice_provider,
				providers: availableKeys(options, current.provider_keys, env),
				settings: { ...defaults(effective, env), chat_key:changes.chat_key || '', voice_key:changes.voice_key || '' },
				models: { model: chat!.models, voice_model: voice!.models },
				voiceModelLifecycle: vapiLifecycle(site.ai.voice_models),
			};
		};
		if (!preview && request.method === 'GET') {
			const effective = apply(site, base, current.changes, env);
			return reply(200, {
				domain: site.domain,
				name: site.name,
				website: site.website,
				...modelInfo(effective, current.changes),
				orderLookup: Boolean(site.orders.url),
				shopifyCheck: site.orders.provider === 'shopify' && Boolean(site.orders.url),
				revision: current.revision,
				updated: current.updated,
				defaults: base,
				usage: await usage(db, site.id),
			});
		}
		if (!preview && env.DOORMAN_PUBLISH !== 'enabled') return reply(403, { error: 'Read only' });
		if (request.method !== 'POST' || !request.headers.get('content-type')?.startsWith('application/json'))
			return reply(405, { error: 'Expected JSON POST' });
		const raw = await request.text();
		if (Buffer.byteLength(raw) > (preview ? 131072 : 65536)) return reply(413, { error: 'Too large' });
		let data;
		try {
			data = JSON.parse(raw);
		} catch {
			return reply(400, { error: 'Invalid JSON' });
		}
		const edits = data?.changes;
		if (!edits || typeof edits !== 'object' || Array.isArray(edits) || (!preview && !Object.keys(edits).length))
			return reply(400, { error: 'No edits' });
		const conflict = () => reply(409, { error: 'Settings changed. Reload before publishing.' });
		if (data.revision !== current.revision) return conflict();
		const changes = { ...current.changes };
		for (const [field, value] of Object.entries(edits)) {
			if (!valid(site, base, field, value)) return reply(400, { error: 'Invalid setting', field });
			if (value === base[field]) delete changes[field];
			else changes[field] = value as Fields[string];
		}
		const picked = selection(site, env, changes);
		const invalid = picked.invalidChat || picked.invalidVoice;
		if (invalid) return reply(400, { error: 'Invalid provider selection', field: invalid });
		const effective = apply(site, base, changes, env);
		if (effective.privacy?.require_ack && !effective.privacy.privacy_notice.trim())
			return reply(400, { error: 'A visitor notice is required', field: 'privacy_notice' });
		const resolved = credentials(effective, env, current.provider_keys, changes);
		for (const [channel, provider, keys] of [
			['chat', picked.chat, ['chat_provider', 'model', 'chat_key']],
			['voice', picked.voice, ['voice_provider', 'voice_model', 'voice_name', 'voice_key']],
		] as const) {
			if (resolved[channel] === '' || (resolved[channel] === undefined && provider?.status !== 'configured' &&
				keys.some(k => Object.hasOwn(edits, k))))
				return reply(400, { error: 'Provider unavailable', field: channel + '_key' });
		}
		// Only the separate preview route supplies this callback. No settings write or live cache update.
		if (preview) {
			if (data.mode !== 'draft' && (data.mode !== 'published' || Object.keys(edits).length))
				return reply(400, { error: 'Invalid preview mode' });
			if ('shopperModel' in data && !picked.chat?.models.includes(data.shopperModel))
				return reply(400, { error: 'Invalid shopper model' });
			// Resolve each comparison from the original deployment and the same settings revision.
			// No client-provided endpoint, key material, or per-model instruction changes.
			return preview(effective, data, resolved, (provider, model, ref) => {
				const fields = {...changes,chat_provider:provider,model,chat_key:ref};
				const {chat,invalidChat}=selection(site,env,fields);
				if(invalidChat||!chat)return null;
				const config=apply(site,base,fields,env);
				const key=credentials(config,env,current.provider_keys,fields).chat ?? env[config.ai.api_key_env];
				return key?.trim()?{site:config,apiKey:key.trim()}:null;
			});
		}
		if ('mode' in data || 'messages' in data) return reply(400, { error: 'Unexpected preview data' });
		const updated = now();
		const count =
			!current.exists
				? await db.run(
						'INSERT INTO doorman_settings (site,revision,changes,updated) VALUES (?,1,(?::text)::jsonb,?) ON CONFLICT (site) DO NOTHING',
						[site.id, JSON.stringify(changes), updated],
					)
				: await db.run(
						'UPDATE doorman_settings SET revision=revision+1,changes=(?::text)::jsonb,updated=? WHERE site=? AND revision=? AND provider_keys=(?::text)::jsonb',
						[JSON.stringify(changes), updated, site.id, current.revision, JSON.stringify(current.provider_keys)],
					);
		if (count !== 1) return conflict();
		cache.delete(site.id);
		return reply(200, { revision: current.revision + 1, updated, ...modelInfo(effective, changes) });
	}
	async function config(s: SiteConfig, fresh = false) {
		if (!managed.has(s.id)) return { revision: 0, config: s };
		const row = await read(s, fresh);
		const config = row.revision ? apply(s, defaults(s, env), row.changes, env) : s;
		return { revision: row.revision, config, keys: credentials(config, env, row.provider_keys, row.changes) };
	}
	async function record(site: string, kind: 'chat' | 'voice') {
		await db.run(
			`INSERT INTO doorman_daily (site,day,kind,total) VALUES (?,?,?,1)
    ON CONFLICT(site,day,kind) DO UPDATE SET total=doorman_daily.total+1`,
			[site, Math.floor(now() / 86400), kind],
		);
	}
	return { handle, config, record, managed };
}
