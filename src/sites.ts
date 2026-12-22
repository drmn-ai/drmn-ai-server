/**
 * The sites this service answers for. Each site gets its own host (a subdomain the site's owner
 * points here), its own Sessions and conversations, and its own settings.
 *
 * A deployment lists its sites in the DOORMAN_SITES environment variable, as JSON (see
 * `sitesFromEnv`), so a real site's details stay in the hosting project and out of this public
 * repository. Without DOORMAN_SITES, the service answers for the example site below. Secrets such as
 * the AI provider's key come from their own environment variables, never from DOORMAN_SITES.
 * Chat uses ai.base_url, ai.model, and ai.api_key_env (any OpenAI-compatible host: xAI by default,
 * OpenAI, or Gemini at https://generativelanguage.googleapis.com/v1beta/openai/).
 * Voice is separate: voice_provider is xai (default), openai, gemini, deepgram or vapi. The first three take
 * ai.voice_model and ai.voice_name, and their key from ai.voice_key_env (by default the chat key when
 * chat is on the same provider, otherwise XAI_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY). The Deepgram
 * key is DEEPGRAM_API_KEY. Vapi uses VAPI_API_KEY unless ai.voice_key_env is set.
 */
import { LEAD_DEFAULTS, readLeadConfig, type LeadConfig } from './leads.ts';
import { ORDER_DEFAULTS, readOrderConfig, type OrderConfig } from './orders.ts';
import { CLAUDE_BASE, CLAUDE_MODELS } from './claude.ts';
import { VAPI_DEFAULTS, VAPI_MODELS, VAPI_VOICES } from './voice/vapi.ts';
import { REALTIME_DEFAULTS, isRealtimeProvider } from './voice/realtime.ts';
import { DEEPGRAM_DEFAULTS, readDeepgramConfig, readVoiceProvider, voiceEnvActive, type DeepgramConfig, type VoiceEnv, type VoiceProvider } from './voice/deepgram.ts';

export interface SiteConfig {
	/** Short id that keeps this site's data apart: `[a-z0-9-]+`. */
	id: string;
	/** The host this service answers on for the site, and the poppy.json `organization.domain`. */
	domain: string;
	/**
	 * The site's own host, when the site publishes its own `/.well-known/poppy.json` that names this
	 * service's endpoint. Personal Agents that found the doorman there sign their Session JWTs for
	 * `https://{main_domain}`, so that audience is accepted next to `https://{domain}`. Empty when
	 * the site has no file of its own (on Wix, for example).
	 */
	main_domain: string;
	/** The site people visit, whose pages the assistant answers from. */
	website: string;
	/** Pages that may load the widget and call its endpoints. */
	origins: string[];
	name: string;
	/** What the poppy.json document tells Personal Agents this agent can do. */
	description: string;
	logo_uri?: string;
	assistant_name: string;
	/** The site owner's own instructions for the assistant. Empty until the owner writes them. */
	instructions: string;
	/** The owner's own facts about the business. The assistant reads them before the pages and prefers them. */
	about: string;
	/** Pages the assistant must not read: paths such as /home-classic/ or addresses on the site. */
	skip_pages: string[];
	chat: boolean;
	voice: boolean;
	/** Who speaks on a voice call: xai, openai, gemini, deepgram or vapi. Chat stays on `ai`. */
	voice_provider: VoiceProvider;
	/** Deepgram Voice Agent settings. Used only when voice_provider is deepgram. */
	deepgram: DeepgramConfig;
	agents: boolean;
	color: string;
	/**
	 * Where this site's chat button sits: bottom-right, bottom-left, bottom-center, middle-right or
	 * middle-left. Empty uses DOORMAN_POSITION. `data-position` on the embed tag still wins.
	 */
	position: string;
	/**
	 * A short line in a bubble next to the chat button, a few seconds after a visitor arrives, once
	 * per visit. Off unless enabled. Empty text uses "Hi! Questions about {name}? I can help."
	 */
	invite: {
		enabled: boolean;
		text: string;
		/** Seconds after the page opens, 0 to 120. */
		delay: number;
	};
	ai: {
		base_url: string;
		model: string;
		/** Optional per-site allowlists for console choices on the configured providers. */
		models?: string[];
		voice_models?: string[];
		/** The speech-to-speech model for xai, openai and gemini voice. Defaults per provider. */
		voice_model: string;
		voice_name: string;
		/** The environment variable that holds this site's AI provider key. */
		api_key_env: string;
		/**
		 * The environment variable that holds the voice provider's key. Empty: the chat key when chat is
		 * on the same provider, otherwise XAI_API_KEY, OPENAI_API_KEY or GEMINI_API_KEY.
		 */
		voice_key_env: string;
	};
	limits: {
		daily_replies: number;
		daily_voice: number;
		voice_minutes: number;
		max_reply_tokens: number;
		/** Requests per minute for each Personal Agent. */
		agent_rate: number;
	};
	text: {
		title: string;
		subtitle: string;
		greeting: string;
		no_person: string;
		unavailable: string;
	};
	/**
	 * Visitor handoff. On by default: a lead is stored even when no inbox or webhook is set.
	 * Set enabled to false to keep the assistant information-only.
	 */
	leads: LeadConfig;
	/** Optional controls published by the managed site owner. */
	privacy?: { resolved_days: number; privacy_notice: string; require_ack: boolean };
	/**
	 * Guest order lookup in website chat. Off until `url` names the site's order service, which
	 * gets the order number and email signed with the secret in `secret_env`. See src/orders.ts.
	 */
	orders: OrderConfig;
}

/** Sample site, used when DOORMAN_SITES is unset. A real deployment lists its own sites there. */
const EXAMPLE: SiteConfig = {
	id: 'example',
	domain: 'agent.example.com',
	main_domain: '',
	website: 'https://www.example.com/',
	origins: ['https://www.example.com', 'https://example.com'],
	name: 'Example',
	description: 'Questions about Example. It gives information only and cannot book, sign up, or change anything.',
	assistant_name: '',
	instructions: '',
	about: '',
	skip_pages: [],
	chat: true,
	voice: true,
	voice_provider: 'xai',
	deepgram: { ...DEEPGRAM_DEFAULTS },
	agents: true,
	color: '#1f2937',
	position: '',
	invite: { enabled: false, text: '', delay: 5 },
	ai: {
		base_url: 'https://api.x.ai/v1',
		model: 'grok-4.7',
		voice_model: 'grok-voice-latest',
		voice_name: 'eve',
		api_key_env: 'XAI_API_KEY',
		voice_key_env: '',
	},
	limits: {
		daily_replies: 500,
		daily_voice: 40,
		voice_minutes: 5,
		max_reply_tokens: 1500,
		agent_rate: 300,
	},
	text: {
		title: 'Example assistant',
		subtitle: 'AI assistant. Answers may contain mistakes.',
		greeting: 'Hi! Ask me anything about Example.',
		no_person: 'No one is available to join this conversation right now. I can keep helping here, or you can reach the team through the contact details on the website.',
		unavailable: "Sorry, I can't answer right now. Please try again later.",
	},
	leads: { ...LEAD_DEFAULTS },
	orders: { ...ORDER_DEFAULTS },
};

/** A site as written in DOORMAN_SITES: `id`, `domain`, `website` and `name` are required, the rest is optional. */
type SiteInput = Partial<Omit<SiteConfig, 'ai' | 'limits' | 'text' | 'deepgram' | 'leads' | 'orders' | 'invite'>> & {
	ai?: Partial<SiteConfig['ai']>;
	invite?: Partial<SiteConfig['invite']>;
	limits?: Partial<SiteConfig['limits']>;
	text?: Partial<SiteConfig['text']>;
	deepgram?: Partial<SiteConfig['deepgram']>;
	leads?: Partial<SiteConfig['leads']>;
	orders?: Partial<SiteConfig['orders']>;
};

type Json = Record<string, unknown>;

/** Where a chat button can sit. */
export const WIDGET_POSITIONS = ['bottom-right', 'bottom-left', 'bottom-center', 'middle-right', 'middle-left'] as const;
/** The longest invite line, and the longest wait before it shows, in seconds. */
export const INVITE_MAX = 160;
export const INVITE_MAX_DELAY = 120;

function isObject(value: unknown): value is Json {
	return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Reads the sites from DOORMAN_SITES: a JSON array of site objects (one object alone also works),
 * in the shape of `SiteConfig`. Only `id`, `domain`, `website` and `name` are required. A missing
 * field takes the default below; `ai`, `limits`, `text`, `deepgram`, and `leads` may set just the fields they change.
 * `voice_provider` is `xai`, `openai`, `gemini`, `deepgram` or `vapi`. Chat stays on the `ai` fields either way.
 * Unset or blank, it returns the example site. Anything that can't be used throws, naming the site
 * and the field, so a mistake shows up in the logs instead of a site quietly answering wrong.
 * `website`, `origins` and `ai.base_url` must use https://; http:// is accepted only for a local
 * run with DOORMAN_ALLOW_PRIVATE=1, the same rule the crawler follows.
 *
 *     [{"id":"acme","domain":"agent.acme.com","website":"https://www.acme.com/","name":"Acme",
 *       "origins":["https://www.acme.com","https://acme.com"],"instructions":"Answer for Acme."}]
 *
 * Voice stays on xAI until voice_provider is "deepgram" on a site, or DOORMAN_VOICE_PROVIDER is
 * set for the deployment. A site's own value wins. Deepgram's voice, speech-to-text model, think
 * model, and WebSocket URL follow the same rule (the deepgram object, then DEEPGRAM_VOICE,
 * DEEPGRAM_LISTEN_MODEL, DEEPGRAM_THINK_PROVIDER, DEEPGRAM_THINK_MODEL, DEEPGRAM_ENDPOINT), and
 * only when that site's voice is on and its provider is deepgram. Otherwise site-local deepgram
 * fields and DEEPGRAM_* values are ignored, so a leftover invalid endpoint cannot stop the
 * deployment. A site with voice off does not inherit DOORMAN_VOICE_PROVIDER, so a bad value there
 * cannot stop chat. DEEPGRAM_API_KEY is read at call time and is not part of this JSON. A missing
 * key turns Deepgram voice off; it does not fall back to xAI.
 */
export function sitesFromEnv(raw: string | undefined, allowHttp = localHttpAllowed(), env: NodeJS.ProcessEnv = process.env): SiteConfig[] {
	if (raw === undefined || raw.trim() === '') {
		return [voiceEnvActive(env) ? applyVoiceEnv(EXAMPLE, env) : EXAMPLE];
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (e) {
		throw new Error(`DOORMAN_SITES is not valid JSON: ${(e as Error).message}`);
	}
	const list = Array.isArray(value) ? value : [value];
	if (list.length === 0) {
		throw new Error('DOORMAN_SITES lists no sites.');
	}
	const sites = list.map((item, i) => siteFromInput(item, i, allowHttp, env));
	for (const key of ['id', 'domain'] as const) {
		const seen = new Set<string>();
		for (const site of sites) {
			if (seen.has(site[key])) {
				throw new Error(`DOORMAN_SITES: two sites have the ${key} "${site[key]}".`);
			}
			seen.add(site[key]);
		}
	}
	return sites;
}

/**
 * The sites as the Node server serves them: with DOORMAN_DOMAIN set, the first site answers on that
 * host as well. `npm run maintain` uses the same list, so it sees the same managed sites.
 */
export function withServedDomain(sites: SiteConfig[], domain = ''): SiteConfig[] {
	return domain === '' ? sites : sites.map((s, i) => (i === 0 ? { ...s, domain, origins: [...s.origins, `https://${domain}`] } : s));
}

/** True only for a local run: DOORMAN_ALLOW_PRIVATE=1 also lets the crawler fetch http:// pages. */
export function localHttpAllowed(): boolean {
	return process.env.DOORMAN_ALLOW_PRIVATE === '1';
}

/**
 * Checks an address the service sends to: https:// always, http:// only when `allowHttp` is set.
 * Returns a reason when it can't be used, or null.
 */
export function insecureUrl(value: string, allowHttp: boolean): string | null {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return 'must be a full address that starts with https://';
	}
	if (url.protocol === 'https:' || (allowHttp && url.protocol === 'http:')) {
		return null;
	}
	return allowHttp ? 'must start with https:// or http://' : 'must start with https:// (http:// only with DOORMAN_ALLOW_PRIVATE=1, for a local run)';
}

/** The example site with a deployment-wide voice choice applied. Used when DOORMAN_SITES is unset. */
function applyVoiceEnv(base: SiteConfig, env: NodeJS.ProcessEnv): SiteConfig {
	const fail = (field: string, why: string): never => {
		throw new Error(`DOORMAN_SITES: site "${base.id}": ${field} ${why}.`);
	};
	const voice_provider = readVoiceProvider(undefined, env.DOORMAN_VOICE_PROVIDER, fail);
	const spoken = voice_provider === 'vapi' ? VAPI_DEFAULTS : isRealtimeProvider(voice_provider) ? REALTIME_DEFAULTS[voice_provider] : REALTIME_DEFAULTS.xai;
	return {
		...base,
		ai: { ...base.ai, voice_model: spoken.model, voice_name: spoken.voice },
		invite: { ...base.invite },
		limits: { ...base.limits },
		text: { ...base.text },
		leads: { ...base.leads },
		orders: { ...base.orders },
		voice_provider,
		deepgram: readDeepgramConfig(undefined, base.voice && voice_provider === 'deepgram' ? (env as VoiceEnv) : {}, fail),
	};
}

function siteFromInput(item: unknown, index: number, allowHttp: boolean, env: NodeJS.ProcessEnv): SiteConfig {
	if (!isObject(item)) {
		throw new Error(`DOORMAN_SITES: site ${index + 1} is not an object.`);
	}
	const label = typeof item.id === 'string' && item.id !== '' ? `site "${item.id}"` : `site ${index + 1}`;
	const fail = (field: string, why: string): never => {
		throw new Error(`DOORMAN_SITES: ${label}: ${field} ${why}.`);
	};
	const input = item as SiteInput & Json;
	const str = (field: string, value: unknown, fallback?: string): string => {
		if (value === undefined && fallback !== undefined) {
			return fallback;
		}
		return typeof value === 'string' ? value : fail(field, fallback === undefined ? 'is required and must be text' : 'must be text');
	};
	const bool = (field: string, value: unknown, fallback: boolean): boolean =>
		value === undefined ? fallback : typeof value === 'boolean' ? value : fail(field, 'must be true or false');
	const count = (field: string, value: unknown, fallback: number): number =>
		value === undefined ? fallback : Number.isInteger(value) && (value as number) > 0 ? (value as number) : fail(field, 'must be a whole number above 0');
	const texts = (field: string, value: unknown): string[] =>
		value === undefined ? [] : Array.isArray(value) && value.every((v) => typeof v === 'string') ? (value as string[]) : fail(field, 'must be a list of text');
	const group = (field: string, value: unknown): Json => (value === undefined ? {} : isObject(value) ? value : fail(field, 'must be an object'));

	const id = str('id', input.id);
	if (!/^[a-z0-9-]+$/.test(id)) {
		fail('id', 'may only use a-z, 0-9 and -');
	}
	const domain = str('domain', input.domain).toLowerCase();
	if (!/^[a-z0-9.-]+(:\d+)?$/.test(domain) || !domain.includes('.')) {
		fail('domain', 'must be a host name such as agent.example.com, with no scheme or path');
	}
	const mainDomain = str('main_domain', input.main_domain, '').toLowerCase();
	if (mainDomain !== '' && (!/^[a-z0-9.-]+(:\d+)?$/.test(mainDomain) || !mainDomain.includes('.'))) {
		fail('main_domain', 'must be a host name such as www.example.com, with no scheme or path');
	}
	if (mainDomain === domain) {
		fail('main_domain', 'must differ from domain; leave it out when the agent host is the only host');
	}
	const website = str('website', input.website);
	let site: URL;
	try {
		site = new URL(website);
	} catch {
		return fail('website', 'must be a full address such as https://www.example.com/');
	}
	const insecureSite = insecureUrl(website, allowHttp);
	if (insecureSite !== null) {
		fail('website', insecureSite);
	}
	const name = str('name', input.name);
	if (name.trim() === '') {
		fail('name', 'must not be empty');
	}
	let origins = [site.origin];
	if (input.origins !== undefined) {
		if (!Array.isArray(input.origins) || input.origins.some((o) => typeof o !== 'string')) {
			fail('origins', 'must be a list of addresses');
		}
		origins = input.origins as string[];
		for (const origin of origins) {
			let parsed: URL | null = null;
			try {
				parsed = new URL(origin);
			} catch {
				// Reported below.
			}
			if (parsed === null || parsed.origin !== origin) {
				fail('origins', `has "${origin}", which isn't a scheme and host alone, such as https://www.example.com`);
			}
			const insecureOrigin = insecureUrl(origin, allowHttp);
			if (insecureOrigin !== null) {
				fail('origins', `has "${origin}", which ${insecureOrigin}`);
			}
		}
	}
	const ai = group('ai', input.ai);
	const modelIds = (field: string) => {
		const ids = texts('ai.' + field, ai[field]);
		if (ids.length > 50 || ids.some(id => !/^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,159}$/.test(id))) {
			fail('ai.' + field, 'must contain at most 50 valid model IDs');
		}
		return ids;
	};
	const limits = group('limits', input.limits);
	const text = group('text', input.text);
	const color = str('color', input.color, EXAMPLE.color);
	if (!/^#[0-9a-fA-F]{6}$/.test(color)) {
		fail('color', 'must be a hex color such as #1f2937');
	}
	const position = str('position', input.position, '').trim().toLowerCase();
	if (position !== '' && !(WIDGET_POSITIONS as readonly string[]).includes(position)) {
		fail('position', `must be one of ${WIDGET_POSITIONS.join(', ')}`);
	}
	const invite = group('invite', input.invite);
	const inviteText = str('invite.text', invite.text, '').replace(/\s+/g, ' ').trim();
	if ([...inviteText].length > INVITE_MAX) {
		fail('invite.text', `must be at most ${INVITE_MAX} characters`);
	}
	const inviteDelay = invite.delay === undefined ? EXAMPLE.invite.delay : invite.delay;
	if (typeof inviteDelay !== 'number' || !Number.isFinite(inviteDelay) || inviteDelay < 0 || inviteDelay > INVITE_MAX_DELAY) {
		fail('invite.delay', `must be a number of seconds from 0 to ${INVITE_MAX_DELAY}`);
	}
	const baseUrl = str('ai.base_url', ai.base_url, EXAMPLE.ai.base_url);
	const claude = baseUrl.replace(/\/+$/, '') === CLAUDE_BASE;
	const muse = baseUrl.replace(/\/+$/, '') === 'https://api.meta.ai/v1';
	const insecureBase = insecureUrl(baseUrl, allowHttp);
	if (insecureBase !== null) {
		fail('ai.base_url', insecureBase);
	}
	const logo = input.logo_uri === undefined ? undefined : str('logo_uri', input.logo_uri);
	const voice = bool('voice', input.voice, true);
	// A site with voice off does not inherit DOORMAN_VOICE_PROVIDER. A bad value there must not
	// stop chat, and it must not reject a setup answer that turns voice off.
	const voice_provider = readVoiceProvider(input.voice_provider, voice ? env.DOORMAN_VOICE_PROVIDER : undefined, fail);
	// Validate Deepgram only for a site that will place Deepgram calls. An xAI site, or one with
	// voice off, keeps the defaults and ignores a leftover invalid deepgram object or DEEPGRAM_* value.
	const deepgram = voice && voice_provider === 'deepgram'
		? readDeepgramConfig(input.deepgram, env as VoiceEnv, fail)
		: { ...DEEPGRAM_DEFAULTS };
	// Without a voice model or voice of its own, a site gets its voice provider's defaults.
	const spoken = voice_provider === 'vapi' ? VAPI_DEFAULTS : isRealtimeProvider(voice_provider) ? REALTIME_DEFAULTS[voice_provider] : REALTIME_DEFAULTS.xai;
	if (voice_provider === 'vapi') {
		if (!VAPI_MODELS.has(str('ai.voice_model', ai.voice_model, spoken.model))) fail('ai.voice_model', 'must be a supported Vapi language model');
		if (!VAPI_VOICES.includes(str('ai.voice_name', ai.voice_name, spoken.voice))) fail('ai.voice_name', 'must be a Vapi V2 voice');
		if (ai.voice_models !== undefined && modelIds('voice_models').some(m => !VAPI_MODELS.has(m)))
			fail('ai.voice_models', 'must contain supported Vapi language models');
	}
	const keyEnv = (field: string, value: unknown, fallback: string): string => {
		const name = str(field, value, fallback).trim();
		return name === '' || /^[A-Z][A-Z0-9_]{0,127}$/.test(name) ? name : fail(field, 'must be an environment variable name such as OPENAI_API_KEY');
	};
	const leads = readLeadConfig(input.leads, allowHttp, fail);
	const orders = readOrderConfig(input.orders, allowHttp, fail);
	// A visitor who types an order number and email to look up an order has not agreed to be
	// contacted, and the same email would be in reach of capture_lead. One site gets one or the other.
	if (orders.url !== '' && leads.enabled) {
		fail('orders', 'needs "leads": { "enabled": false } on the same site: lead capture and order lookup cannot be on together');
	}

	return {
		id,
		domain,
		main_domain: mainDomain,
		website,
		origins,
		name,
		description: str('description', input.description, `Questions about ${name}. It gives information only and cannot book, sign up, or change anything.`),
		...(logo !== undefined ? { logo_uri: logo } : {}),
		assistant_name: str('assistant_name', input.assistant_name, ''),
		instructions: str('instructions', input.instructions, ''),
		about: str('about', input.about, ''),
		skip_pages: texts('skip_pages', input.skip_pages),
		chat: bool('chat', input.chat, true),
		voice,
		voice_provider,
		deepgram,
		agents: bool('agents', input.agents, true),
		color,
		position,
		invite: {
			enabled: bool('invite.enabled', invite.enabled, false),
			text: inviteText !== '' ? inviteText : [...`Hi! Questions about ${name}? I can help.`].slice(0, INVITE_MAX).join(''),
			delay: inviteDelay as number,
		},
		ai: {
			base_url: baseUrl,
			...(ai.models === undefined ? {} : { models: modelIds('models') }),
			...(ai.voice_models === undefined ? {} : { voice_models: modelIds('voice_models') }),
			model: str('ai.model', ai.model, claude ? CLAUDE_MODELS[0] : muse ? 'muse-spark-1.3' : EXAMPLE.ai.model),
			voice_model: str('ai.voice_model', ai.voice_model, spoken.model),
			voice_name: str('ai.voice_name', ai.voice_name, spoken.voice),
			api_key_env: str('ai.api_key_env', ai.api_key_env, claude ? 'ANTHROPIC_API_KEY' : muse ? 'META_API_KEY' : EXAMPLE.ai.api_key_env),
			voice_key_env: keyEnv('ai.voice_key_env', ai.voice_key_env, ''),
		},
		limits: {
			daily_replies: count('limits.daily_replies', limits.daily_replies, EXAMPLE.limits.daily_replies),
			daily_voice: count('limits.daily_voice', limits.daily_voice, EXAMPLE.limits.daily_voice),
			voice_minutes: count('limits.voice_minutes', limits.voice_minutes, EXAMPLE.limits.voice_minutes),
			max_reply_tokens: count('limits.max_reply_tokens', limits.max_reply_tokens, EXAMPLE.limits.max_reply_tokens),
			agent_rate: count('limits.agent_rate', limits.agent_rate, EXAMPLE.limits.agent_rate),
		},
		text: {
			title: str('text.title', text.title, `${name} assistant`),
			subtitle: str('text.subtitle', text.subtitle, EXAMPLE.text.subtitle),
			greeting: str('text.greeting', text.greeting, `Hi! Ask me anything about ${name}.`),
			no_person: str('text.no_person', text.no_person, EXAMPLE.text.no_person),
			unavailable: str('text.unavailable', text.unavailable, EXAMPLE.text.unavailable),
		},
		leads,
		orders,
	};
}

export const SITES: SiteConfig[] = sitesFromEnv(process.env.DOORMAN_SITES);

export function siteForHost(sites: SiteConfig[], host: string): SiteConfig | null {
	const h = host.toLowerCase();
	return sites.find((s) => s.domain === h) ?? null;
}
