/** Fixed server-owned destinations and presets, matching WordPress ProviderCatalog.
 * Only IDs, lists of choices and availability cross the console boundary.
 */
import { VAPI_MODELS, VAPI_VOICES } from './voice/vapi.ts';
import { CLAUDE_BASE, CLAUDE_MODELS } from './claude.ts';
import type { SiteConfig } from './sites.ts';
import { readDeepgramConfig, type VoiceProvider } from './voice/deepgram.ts';
import { GEMINI_OPENAI_BASE, OPENAI_API, REALTIME_DEFAULTS, REALTIME_PROVIDERS, voiceKeyEnv, type RealtimeProvider } from './voice/realtime.ts';

type Env = Record<string, string | undefined>;
type Fields = Record<string, string | number | boolean>;
type Option = {
	id: string; models: string[]; voices: string[];
	status: 'configured' | 'missing' | 'restricted' | 'invalid';
};
export const CHAT_PROVIDERS = [...REALTIME_PROVIDERS, 'meta', 'anthropic'] as const;
export type ChatProvider = typeof CHAT_PROVIDERS[number];
export const chatKeyEnv = (id: ChatProvider) => id === 'anthropic' ? 'ANTHROPIC_API_KEY' : id === 'meta' ? 'META_API_KEY' : REALTIME_DEFAULTS[id].key_env;
export const urls = { anthropic: CLAUDE_BASE, meta: 'https://api.meta.ai/v1', xai: 'https://api.x.ai/v1', openai: OPENAI_API, gemini: GEMINI_OPENAI_BASE.replace(/\/+$/, '') };
const chatModels = {
	anthropic: CLAUDE_MODELS,
	meta: ['muse-spark-1.3', 'muse-spark-1.2', 'muse-spark-1.1', 'muse-ember-1.1', 'muse-ember-1.0', 'muse-wonder-1.0'],
	xai: ['grok-4.7', 'grok-4.6', 'grok-4.3'],
	openai: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-5.5', 'gpt-5.4-mini'],
	gemini: ['gemini-3.8-flash', 'gemini-3.5-flash-lite', 'gemini-4-argon'],
};
const extraVoiceModels = {
	xai: ['grok-voice-3.0'],
	openai: ['gpt-realtime-2.1-mini', 'gpt-realtime-1.5'],
	gemini: ['gemini-3.8-live-extended-thinking'],
};
const voices = {
	xai: ['eve', 'ara', 'rex', 'sal', 'leo'],
	openai: ['marin', 'cedar', 'alloy', 'ash', 'ballad', 'coral', 'echo', 'sage', 'shimmer', 'verse'],
	gemini: ('Kore Puck Zephyr Charon Fenrir Leda Orus Aoede Callirrhoe Autonoe Enceladus Iapetus Umbriel Algieba ' +
		'Despina Erinome Algenib Rasalgethi Laomedeia Achernar Alnilam Schedar Gacrux Pulcherrima Achird Zubenelgenubi ' +
		'Sadachbia Sadaltager Vindemiatrix Sulafat').split(' '),
	deepgram: ['thalia', 'andromeda', 'apollo', 'orion', 'arcas', 'luna', 'asteria', 'helena', 'aries', 'athena', 'orpheus'].map(v => 'aura-2-' + v + '-en'),
};
const unique = (values: string[]) => [...new Set(values)];

export function chatProvider(s: SiteConfig): ChatProvider | 'custom' {
	const base = s.ai.base_url.replace(/\/+$/, '');
	return CHAT_PROVIDERS.find(id => urls[id] === base) ?? 'custom';
}

export function providerFields(s: SiteConfig) {
	const deepgram = s.voice_provider === 'deepgram';
	return {
		chat_provider: chatProvider(s), model: s.ai.model,
		voice_provider: s.voice_provider,
		voice_model: deepgram ? s.deepgram.listen_model : s.ai.voice_model,
		voice_name: deepgram ? s.deepgram.voice : s.ai.voice_name,
	};
}

// Always resolve both keys from the original deployment, never from a browser edit.
// A chat switch must not change the voice key, and vice versa.
export function voiceKey(s: SiteConfig, id: RealtimeProvider | 'vapi') {
	if (id === 'vapi') return (s.voice_provider === id && s.ai.voice_key_env) || 'VAPI_API_KEY';
	return voiceKeyEnv(id, s.ai.base_url, s.ai.api_key_env, s.voice_provider === id ? s.ai.voice_key_env : '');
}

export function deepgramConfig(s: SiteConfig, env: Env) {
	if (s.voice_provider === 'deepgram') return s.deepgram;
	try {
		return readDeepgramConfig(undefined, env, () => { throw new Error('Invalid Deepgram settings'); });
	} catch { return null; }
}

export function providerOptions(s: SiteConfig, env: Env) {
	const base = providerFields(s);
	const status = (variable: string, restricted: boolean): Option['status'] =>
		restricted ? 'restricted' : env[variable]?.trim() ? 'configured' : 'missing';
	const chat: Option[] = [];
	const voice: Option[] = [];
	if (base.chat_provider === 'custom') {
		chat.push({ id: 'custom', models: unique([s.ai.model, ...(s.ai.models ?? [])]), voices: [], status: status(s.ai.api_key_env, false) });
	}
	for (const id of CHAT_PROVIDERS) {
		const sameChat = id === base.chat_provider;
		chat.push({
			id, voices: [],
			models: sameChat ? unique([s.ai.model, ...(s.ai.models ?? chatModels[id])]) : chatModels[id],
			status: status(sameChat ? s.ai.api_key_env : chatKeyEnv(id), !sameChat && s.ai.models !== undefined),
		});
	}
	for (const id of REALTIME_PROVIDERS) {
		const sameVoice = id === base.voice_provider;
		const defaults = REALTIME_DEFAULTS[id];
		const models = [defaults.model, ...extraVoiceModels[id]];
		voice.push({
			id, models: sameVoice ? unique([s.ai.voice_model, ...(s.ai.voice_models ?? models)]) : models,
			voices: unique([sameVoice ? s.ai.voice_name : defaults.voice, ...voices[id]]),
			status: status(voiceKey(s, id), !sameVoice && s.ai.voice_models !== undefined),
		});
	}
	const dg = deepgramConfig(s, env);
	const same = base.voice_provider === 'deepgram';
	const listen = ['nova-3', 'nova-2', 'flux-general-en'];
	voice.push({
		id: 'deepgram', models: unique([dg?.listen_model ?? 'nova-3', ...(same ? s.ai.voice_models ?? listen : listen)]),
		voices: unique([dg?.voice ?? voices.deepgram[0], ...voices.deepgram]),
		status: dg ? status('DEEPGRAM_API_KEY', !same && s.ai.voice_models !== undefined) : 'invalid',
	});
	const activeVapi = base.voice_provider === 'vapi';
	const allowed = [...VAPI_MODELS.keys()].filter(m => !activeVapi || !s.ai.voice_models || m === s.ai.voice_model || s.ai.voice_models.includes(m));
	voice.push({
		id: 'vapi', models: activeVapi ? unique([s.ai.voice_model, ...allowed]) : allowed,
		voices: activeVapi ? unique([s.ai.voice_name, ...VAPI_VOICES]) : VAPI_VOICES,
		status: status(voiceKey(s, 'vapi'), !activeVapi && s.ai.voice_models !== undefined),
	});
	return { chat, voice };
}

export const providerKeys = ['chat_provider', 'model', 'voice_provider', 'voice_model', 'voice_name', 'chat_key', 'voice_key'];

export function selection(s: SiteConfig, env: Env, changes: Fields) {
	const options = providerOptions(s, env);
	const base = providerFields(s);
	const value = { ...base, ...changes };
	const chat = options.chat.find(row => row.id === value.chat_provider);
	const voice = options.voice.find(row => row.id === value.voice_provider);
	const invalidChat = !chat || chat.status === 'restricted' ? 'chat_provider' :
		!chat.models.includes(value.model) ? 'model' : '';
	const invalidVoice = !voice || voice.status === 'restricted' || voice.status === 'invalid' ? 'voice_provider' :
		!voice.models.includes(value.voice_model) ? 'voice_model' :
		!voice.voices.includes(value.voice_name) ? 'voice_name' : '';
	return { options, chat, voice, value, invalidChat, invalidVoice };
}

export function applyProviders(result: SiteConfig, s: SiteConfig, env: Env, changes: Fields) {
	const { value, invalidChat, invalidVoice } = selection(s, env, changes);
	// If a credential is removed after publishing, leave that provider selected.
	// A failed request must never silently transfer the conversation to another service.
	if (!invalidChat) {
		const id = value.chat_provider;
		if (id !== 'custom' && id !== chatProvider(s)) {
			result.ai.base_url = urls[id];
			result.ai.api_key_env = chatKeyEnv(id);
		}
		result.ai.model = value.model;
	}
	const id: VoiceProvider = invalidVoice ? s.voice_provider : value.voice_provider;
	result.voice_provider = id;
	if (id === 'deepgram') {
		const config = deepgramConfig(s, env);
		if (config && !invalidVoice) result.deepgram = { ...config, listen_model: value.voice_model, voice: value.voice_name };
	} else {
		result.ai.voice_key_env = voiceKey(s, id);
		if (!invalidVoice) {
			result.ai.voice_model = value.voice_model;
			result.ai.voice_name = value.voice_name;
		}
	}
}
