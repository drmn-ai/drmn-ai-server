/**
 * Deepgram's Voice Agent, as a second voice provider beside xAI.
 *
 * The browser never sees DEEPGRAM_API_KEY. The server trades it for a short-lived JWT at
 * POST /v1/auth/grant (Authorization: Token, default 30 second TTL, usage::write for /agent).
 * The widget then opens wss://…/v1/agent/converse with the ['bearer', access_token] subprotocol.
 * The socket stays up after the token expires. Chat keeps using ai.base_url, ai.model, and
 * ai.api_key_env, which may be xAI or any other OpenAI-compatible host.
 *
 * Message shapes follow Deepgram's Voice Agent docs (Settings, Welcome, SettingsApplied,
 * binary linear16 frames, UserStartedSpeaking, ConversationText, KeepAlive, FunctionCallRequest,
 * FunctionCallResponse, FunctionCallCancelled).
 */
import type { HttpResponse } from '../http.ts';

/** Who speaks on a call. xAI, OpenAI and Gemini are speech-to-speech models (realtime.ts); Deepgram chains its own. */
export const VOICE_PROVIDERS = ['xai', 'openai', 'gemini', 'deepgram', 'vapi'] as const;
export type VoiceProvider = (typeof VOICE_PROVIDERS)[number];

/** Global Voice Agent socket. Regional hosts are wss://api.{us,eu,au,in}.deepgram.com/v1/agent/converse. */
export const DEEPGRAM_AGENT_URL = 'wss://agent.deepgram.com/v1/agent/converse';
/** Grant on the global API. A regional agent host grants on that same host; any other host stays here. */
export const DEEPGRAM_GRANT_URL = 'https://api.deepgram.com/v1/auth/grant';
/**
 * linear16 PCM at 24 kHz. That is the rate the embed widget's AudioContext records and plays,
 * so one browser audio graph covers the microphone and the agent's voice.
 */
export const DEEPGRAM_SAMPLE_RATE = 24000;
/** Managed think prompts are capped at 25,000 characters. */
export const DEEPGRAM_PROMPT_LIMIT = 25000;
/**
 * Send one KeepAlive when no microphone audio has gone out for this long.
 * Five seconds is inside the gap before Deepgram closes a silent socket.
 * A live microphone does not need it. Do not send one before Welcome.
 */
export const DEEPGRAM_KEEPALIVE_MS = 5000;

export const DEEPGRAM_DEFAULTS = {
	voice: 'aura-2-thalia-en',
	listen_model: 'nova-3',
	think_provider: 'open_ai',
	think_model: 'gpt-6-luna',
	endpoint: DEEPGRAM_AGENT_URL,
} as const;

/**
 * OpenAI shuts these models down on January 14, 2027 and names gpt-6-luna as the replacement
 * (https://developers.openai.com/api/docs/deprecations). Deepgram lists gpt-6-luna as a managed
 * open_ai think model. From the start of that UTC date a saved choice of one of them is sent as
 * the replacement, on the same Deepgram-managed provider. The saved setting is not changed,
 * and nothing switches on an error, a timeout or a rate limit.
 */
export const DEEPGRAM_THINK_RETIREMENTS: ReadonlyMap<string, { date: string; replacement: string }> = new Map(
	['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4.1'].map((model) => [model, { date: '2027-01-14', replacement: 'gpt-6-luna' }]),
);

/** The think model a call uses: the saved one, or its same-provider replacement once it has shut down. */
export function deepgramThinkModel(provider: string, model: string, now = Date.now()): string {
	const retired = provider === 'open_ai' ? DEEPGRAM_THINK_RETIREMENTS.get(model) : undefined;
	return retired && Number.isFinite(now) && now >= Date.parse(retired.date) ? retired.replacement : model;
}

/** Managed think providers. aws_bedrock is left out: it would put cloud credentials in the browser. */
export const DEEPGRAM_THINK_PROVIDERS = ['deepgram', 'open_ai', 'anthropic', 'google', 'groq', 'nvidia'] as const;

const REGIONAL_GRANT_HOSTS = new Set(['api.us.deepgram.com', 'api.eu.deepgram.com', 'api.au.deepgram.com', 'api.in.deepgram.com']);
/** A WebSocket subprotocol token. A JWT from /v1/auth/grant is one of these. */
const PROTOCOL_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export interface DeepgramConfig {
	/** Aura (or Flux) voice model, for example aura-2-thalia-en. */
	voice: string;
	/** Speech-to-text model, for example nova-3. */
	listen_model: string;
	/** Think provider type. A managed model needs no second key. */
	think_provider: string;
	think_model: string;
	/** Voice Agent WebSocket URL. */
	endpoint: string;
}

export interface VoiceEnv {
	DOORMAN_VOICE_PROVIDER?: string;
	DEEPGRAM_VOICE?: string;
	DEEPGRAM_LISTEN_MODEL?: string;
	DEEPGRAM_THINK_PROVIDER?: string;
	DEEPGRAM_THINK_MODEL?: string;
	DEEPGRAM_ENDPOINT?: string;
}

const DEEPGRAM_ENV: Record<keyof DeepgramConfig, keyof VoiceEnv> = {
	voice: 'DEEPGRAM_VOICE',
	listen_model: 'DEEPGRAM_LISTEN_MODEL',
	think_provider: 'DEEPGRAM_THINK_PROVIDER',
	think_model: 'DEEPGRAM_THINK_MODEL',
	endpoint: 'DEEPGRAM_ENDPOINT',
};

export function voiceEnvActive(env: VoiceEnv): boolean {
	return (Object.keys(DEEPGRAM_ENV) as (keyof DeepgramConfig)[]).some((key) => (env[DEEPGRAM_ENV[key]] ?? '').trim() !== '')
		|| (env.DOORMAN_VOICE_PROVIDER ?? '').trim() !== '';
}

/**
 * `configured` is the site's voice_provider, when it set one. Otherwise the deployment's
 * DOORMAN_VOICE_PROVIDER is used, and an empty value is xAI.
 */
export function readVoiceProvider(configured: unknown, fromEnv: string | undefined, fail: (field: string, why: string) => never): VoiceProvider {
	if (configured !== undefined) {
		return parseVoiceProvider(configured, fail, '');
	}
	if (fromEnv === undefined || fromEnv.trim() === '') {
		return 'xai';
	}
	return parseVoiceProvider(fromEnv, fail, ' (DOORMAN_VOICE_PROVIDER)');
}

function parseVoiceProvider(value: unknown, fail: (field: string, why: string) => never, suffix: string): VoiceProvider {
	if (typeof value !== 'string') {
		return fail('voice_provider', `must be xai, openai, gemini, deepgram or vapi${suffix}`);
	}
	const name = value.trim().toLowerCase();
	if ((VOICE_PROVIDERS as readonly string[]).includes(name)) {
		return name as VoiceProvider;
	}
	return fail('voice_provider', `must be xai, openai, gemini, deepgram or vapi${suffix}`);
}

/**
 * Deepgram settings for one site. A field the site sets wins. A field it omits takes the matching
 * environment variable, then the default. The API key is not a field here.
 */
export function readDeepgramConfig(input: unknown, env: VoiceEnv, fail: (field: string, why: string) => never): DeepgramConfig {
	if (input !== undefined && (input === null || typeof input !== 'object' || Array.isArray(input))) {
		return fail('deepgram', 'must be an object');
	}
	const group = (input ?? {}) as Record<string, unknown>;
	const line = (field: keyof DeepgramConfig, fallback: string, check: (text: string) => string | null): string => {
		const siteValue = group[field];
		const envValue = env[DEEPGRAM_ENV[field]];
		let raw: unknown;
		let suffix = '';
		if (siteValue !== undefined) {
			raw = siteValue;
		} else if (envValue !== undefined && envValue.trim() !== '') {
			raw = envValue;
			suffix = ` (${DEEPGRAM_ENV[field]})`;
		} else {
			return fallback;
		}
		if (typeof raw !== 'string') {
			return fail(`deepgram.${field}`, `must be text${suffix}`);
		}
		const why = check(raw);
		if (why !== null) {
			return fail(`deepgram.${field}`, `${why}${suffix}`);
		}
		return raw.trim();
	};
	const model = (text: string): string | null => (text.trim() === '' || text.trim().length > 200 || /[\r\n]/.test(text) ? 'must be a single line of text' : null);
	const think = (text: string): string | null => {
		const name = text.trim().toLowerCase();
		return (DEEPGRAM_THINK_PROVIDERS as readonly string[]).includes(name) ? null : `must be one of ${DEEPGRAM_THINK_PROVIDERS.join(', ')}`;
	};
	const endpoint = line('endpoint', DEEPGRAM_DEFAULTS.endpoint, (text) => {
		const normalized = normalizeDeepgramEndpoint(text);
		return typeof normalized === 'string' ? null : normalized.reason;
	});
	return {
		voice: line('voice', DEEPGRAM_DEFAULTS.voice, model),
		listen_model: line('listen_model', DEEPGRAM_DEFAULTS.listen_model, model),
		think_provider: line('think_provider', DEEPGRAM_DEFAULTS.think_provider, think).toLowerCase(),
		think_model: line('think_model', DEEPGRAM_DEFAULTS.think_model, model),
		endpoint: endpointValue(endpoint),
	};
}

/** The WebSocket URL the browser should open, or a reason it can't be used. Query strings are refused so a key can't hide in one. */
export function normalizeDeepgramEndpoint(value: string): string | { reason: string } {
	const text = value.trim();
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return { reason: 'must be a wss:// address such as wss://api.eu.deepgram.com/v1/agent/converse' };
	}
	if (url.username !== '' || url.password !== '') {
		return { reason: 'must not include a username or password' };
	}
	if (url.protocol !== 'wss:') {
		return { reason: 'must start with wss://' };
	}
	if (url.search !== '' || url.hash !== '') {
		return { reason: 'must not include a query or fragment' };
	}
	if (url.pathname === '' || url.pathname === '/') {
		return { reason: 'must include a path, such as /v1/agent/converse' };
	}
	return `${url.origin}${url.pathname}`;
}

function endpointValue(value: string): string {
	const normalized = normalizeDeepgramEndpoint(value);
	return typeof normalized === 'string' ? normalized : value;
}

/**
 * Where to mint the token. Regional agent hosts grant on that host. Every other WebSocket URL,
 * including a proxy, still grants on api.deepgram.com so the API key is not sent to an arbitrary host.
 */
export function deepgramGrantUrl(endpoint: string): string {
	try {
		const host = new URL(endpoint).host.toLowerCase();
		if (REGIONAL_GRANT_HOSTS.has(host)) {
			return `https://${host}/v1/auth/grant`;
		}
	} catch {
		// The global grant URL below.
	}
	return DEEPGRAM_GRANT_URL;
}

export interface DeepgramFunctionCall {
	id: string;
	name: string;
	arguments: string;
	client_side: boolean;
	thought_signature?: string;
}

export interface DeepgramSettings {
	type: 'Settings';
	audio: {
		input: { encoding: 'linear16'; sample_rate: number };
		output: { encoding: 'linear16'; sample_rate: number; container: 'none' };
	};
	agent: {
		listen: { provider: { type: 'deepgram'; model: string; version?: 'v2' } };
		think: {
			provider: { type: string; model: string };
			prompt: string;
			functions: VoiceFunction[];
		};
		speak: { provider: { type: 'deepgram'; version: 'v1' | 'v2'; model: string } };
		greeting?: string;
	};
}

/** A client-side function the voice agent may call. search_site is always included; callers append others. */
export interface VoiceFunction {
	name: string;
	description: string;
	parameters: {
		type: 'object';
		properties: Record<string, { type: string; description: string }>;
		required: string[];
	};
}

const SEARCH_SITE_FUNCTION: VoiceFunction = {
	name: 'search_site',
	description: "Search this website's pages. Returns the best matching pages with their text.",
	parameters: {
		type: 'object',
		properties: { query: { type: 'string', description: 'A few keywords' } },
		required: ['query'],
	},
};

/** The Settings message the browser sends after Welcome. It holds no key and no Authorization header. */
export function deepgramSettings(config: DeepgramConfig, prompt: string, greeting: string, extra: VoiceFunction[] = [], now = Date.now()): DeepgramSettings {
	const listenFlux = config.listen_model.startsWith('flux-');
	const speakFlux = config.voice.startsWith('flux-');
	const agent: DeepgramSettings['agent'] = {
		listen: {
			provider: listenFlux
				? { type: 'deepgram', model: config.listen_model, version: 'v2' }
				: { type: 'deepgram', model: config.listen_model },
		},
		think: {
			provider: { type: config.think_provider, model: deepgramThinkModel(config.think_provider, config.think_model, now) },
			prompt: [...prompt].slice(0, DEEPGRAM_PROMPT_LIMIT).join(''),
			functions: [SEARCH_SITE_FUNCTION, ...extra],
		},
		speak: {
			provider: {
				type: 'deepgram',
				version: speakFlux ? 'v2' : 'v1',
				model: config.voice,
			},
		},
	};
	const hello = greeting.trim();
	if (hello !== '') {
		agent.greeting = [...hello].slice(0, 2000).join('');
	}
	return {
		type: 'Settings',
		audio: {
			input: { encoding: 'linear16', sample_rate: DEEPGRAM_SAMPLE_RATE },
			output: { encoding: 'linear16', sample_rate: DEEPGRAM_SAMPLE_RATE, container: 'none' },
		},
		agent,
	};
}

/** Subprotocols for the browser WebSocket. The API key is not one of them. */
export function deepgramProtocols(token: string): ['bearer', string] {
	return ['bearer', token];
}

export function keepAliveMessage(): { type: 'KeepAlive' } {
	return { type: 'KeepAlive' };
}

/**
 * True after Welcome when no audio has been sent, or the last frame is at least `quietMs` old.
 * `lastAudioAt` is 0 until the first frame. A stalled microphone then gets KeepAlive again.
 */
export function shouldSendKeepAlive(welcomed: boolean, lastAudioAt: number, now: number, quietMs = DEEPGRAM_KEEPALIVE_MS): boolean {
	if (!welcomed) {
		return false;
	}
	return lastAudioAt === 0 || now - lastAudioAt >= quietMs;
}

/**
 * Text to put back in the composer when a call ends before it took the typed lines.
 * The whole queue is kept when it fits. A longer queue keeps the latest lines that fit.
 */
export function textToRestore(lines: string[], room = 2000): { text: string; omitted: number } {
	let rest = lines.slice();
	let omitted = 0;
	while (rest.length > 0 && rest.join('\n').length > room) {
		rest = rest.slice(1);
		omitted++;
	}
	return { text: rest.join('\n'), omitted };
}

/** Text the visitor typed during a call. Null when there is nothing to say. */
export function injectUserMessage(content: string): { type: 'InjectUserMessage'; content: string } | null {
	const text = content.trim();
	if (text === '') {
		return null;
	}
	return { type: 'InjectUserMessage', content: [...text].slice(0, 2000).join('') };
}

/** The client's reply to a client-side FunctionCallRequest. A cancelled id must not be answered. */
export function functionCallResponse(call: { id: string; name: string; thought_signature?: string }, content: string): Record<string, unknown> {
	const message: Record<string, unknown> = {
		type: 'FunctionCallResponse',
		id: call.id,
		name: call.name,
		content,
	};
	if (typeof call.thought_signature === 'string' && call.thought_signature !== '') {
		message.thought_signature = call.thought_signature;
	}
	return message;
}

export type DeepgramClientEvent =
	| { kind: 'welcome' }
	| { kind: 'settings_applied' }
	| { kind: 'audio'; pcm: Uint8Array }
	| { kind: 'barge_in' }
	| { kind: 'transcript'; role: 'user' | 'assistant'; content: string }
	| { kind: 'function_calls'; calls: DeepgramFunctionCall[] }
	| { kind: 'function_cancelled'; ids: string[] }
	| { kind: 'error' }
	| { kind: 'ignore' };

/**
 * One server frame. Binary frames are raw linear16 audio. JSON frames are the control events.
 * Backchannels, fillers, and presence checks are dropped so the transcript stays the real turns.
 * A server-side function (client_side false) is not returned: Deepgram runs that one itself.
 */
export function interpretDeepgramMessage(data: string | Uint8Array | ArrayBuffer): DeepgramClientEvent {
	if (typeof data !== 'string') {
		const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
		if (bytes.byteLength < 2) {
			return { kind: 'ignore' };
		}
		const even = bytes.byteLength % 2 === 0 ? bytes : bytes.subarray(0, bytes.byteLength - 1);
		return { kind: 'audio', pcm: even };
	}
	let message: unknown;
	try {
		message = JSON.parse(data);
	} catch {
		return { kind: 'ignore' };
	}
	if (message === null || typeof message !== 'object' || Array.isArray(message)) {
		return { kind: 'ignore' };
	}
	const type = (message as { type?: unknown }).type;
	if (type === 'Welcome') {
		return { kind: 'welcome' };
	}
	if (type === 'SettingsApplied') {
		return { kind: 'settings_applied' };
	}
	if (type === 'UserStartedSpeaking') {
		return { kind: 'barge_in' };
	}
	if (type === 'Error') {
		return { kind: 'error' };
	}
	if (type === 'ConversationText') {
		const role = (message as { role?: unknown }).role;
		const content = (message as { content?: unknown }).content;
		const behavior = (message as { conversational_behavior?: unknown }).conversational_behavior;
		if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string' || content.trim() === '') {
			return { kind: 'ignore' };
		}
		if (behavior !== undefined && behavior !== 'default') {
			return { kind: 'ignore' };
		}
		return { kind: 'transcript', role, content };
	}
	if (type === 'FunctionCallRequest') {
		const list = (message as { functions?: unknown }).functions;
		if (!Array.isArray(list)) {
			return { kind: 'ignore' };
		}
		const calls: DeepgramFunctionCall[] = [];
		for (const item of list) {
			if (item === null || typeof item !== 'object') {
				continue;
			}
			const fn = item as { id?: unknown; name?: unknown; arguments?: unknown; client_side?: unknown; thought_signature?: unknown };
			if (typeof fn.id !== 'string' || fn.id === '' || typeof fn.name !== 'string' || fn.name === '') {
				continue;
			}
			if (fn.client_side === false) {
				continue;
			}
			const call: DeepgramFunctionCall = {
				id: fn.id,
				name: fn.name,
				arguments: typeof fn.arguments === 'string' ? fn.arguments : '{}',
				client_side: true,
			};
			if (typeof fn.thought_signature === 'string' && fn.thought_signature !== '') {
				call.thought_signature = fn.thought_signature;
			}
			calls.push(call);
		}
		return calls.length ? { kind: 'function_calls', calls } : { kind: 'ignore' };
	}
	if (type === 'FunctionCallCancelled') {
		const list = (message as { functions?: unknown }).functions;
		if (!Array.isArray(list)) {
			return { kind: 'ignore' };
		}
		const ids: string[] = [];
		for (const item of list) {
			if (item !== null && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string' && (item as { id: string }).id !== '') {
				ids.push((item as { id: string }).id);
			}
		}
		return ids.length ? { kind: 'function_cancelled', ids } : { kind: 'ignore' };
	}
	return { kind: 'ignore' };
}

/**
 * Mints a temporary JWT. Returns null when the key can't be sent or Deepgram doesn't return a
 * token the browser can use as a WebSocket subprotocol. The key is only placed on the Authorization
 * header of this request, never in the body and never in the returned value.
 */
export async function grantDeepgramToken(
	post: (url: string, headers: Record<string, string>, json: unknown, timeoutMs?: number) => Promise<HttpResponse | null>,
	apiKey: string,
	endpoint: string,
): Promise<string | null> {
	const key = apiKey.trim();
	if (key === '' || /[\r\n]/.test(key)) {
		return null;
	}
	const response = await post(deepgramGrantUrl(endpoint), { Authorization: `Token ${key}` }, {}, 15000);
	if (response === null || response.status !== 200) {
		return null;
	}
	let token: unknown;
	try {
		token = (JSON.parse(response.body) as { access_token?: unknown }).access_token;
	} catch {
		return null;
	}
	if (typeof token !== 'string' || token.length > 4096 || !PROTOCOL_TOKEN.test(token)) {
		return null;
	}
	return token;
}
