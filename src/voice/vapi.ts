/** Vapi composes a transcriber, a language model and a voice per call.
 * No saved assistant, telephone number or visitor-selected destination. */
import type { postJson } from '../http.ts';

export const VAPI_MODELS = new Map([
	['gpt-4.1-mini', 'openai'], ['gpt-4o-mini', 'openai'], ['gpt-5.4-mini', 'openai'],
	['claude-haiku-5-5', 'anthropic'], ['claude-sonnet-5-5', 'anthropic'],
	['gemini-3.5-flash', 'google'], ['grok-4.3', 'xai'],
]);
export const VAPI_VOICES = 'Clara Elliot Emma Godfrey Kai Layla Naina Neil Nico Sagar Savannah Sid'.split(' ');
export const VAPI_DEFAULTS = { model: 'gpt-4.1-mini', voice: 'Clara' };
const api = 'https://api.vapi.ai';

/** Check read access only. Discard the body without reading any assistant data. */
export async function vapiAccess(key: string, send: typeof fetch = fetch) {
	const res = await send(api + '/assistant?limit=1', {
		headers: { Authorization: 'Bearer ' + key }, redirect: 'error', signal: AbortSignal.timeout(10000),
	});
	await res.body?.cancel();
	return res.status;
}

export async function vapiSession(post: typeof postJson, args: {
	apiKey: string; model: string; voice: string; instructions: string; greeting: string; maxSeconds: number;
}) {
	const provider = VAPI_MODELS.get(args.model);
	if (!provider || !VAPI_VOICES.includes(args.voice) || !args.apiKey.trim() ||
		!Number.isInteger(args.maxSeconds) || args.maxSeconds < 10) return null;
	const maxSeconds = Math.min(args.maxSeconds, 43200);
	const content = args.instructions + '\nOnly use supplied business information. No live search or actions are available. Never collect contact details or claim to submit requests. Refer visitors to website chat for these tasks.';
	const firstMessage = args.greeting.trim().slice(0, 500) || 'Hello! How can I help?';
	const body = {
		assistant: {
			firstMessage, maxDurationSeconds: maxSeconds,
			transcriber: { provider: 'deepgram', model: 'nova-3', language: 'multi' },
			model: { provider, model: args.model, messages: [{ role: 'system', content }] },
			voice: { provider: 'vapi', version: '2', voiceId: args.voice, cachingEnabled: false },
			clientMessages: ['transcript', 'speech-update', 'user-interrupted', 'status-update', 'hang'],
			serverMessages: [],
			artifactPlan: { recordingEnabled: false, videoRecordingEnabled: false, loggingEnabled: false,
				fullMessageHistoryEnabled: false, transcriptPlan: { enabled: false } },
		},
		transport: { provider: 'vapi.websocket', audioFormat: { format: 'pcm_s16le', container: 'raw', sampleRate: 24000 } },
	};
	try {
		const res = await post(api + '/call', { Authorization: 'Bearer ' + args.apiKey.trim() }, body, 15000);
		if (!res || ![200, 201].includes(res.status)) return null;
		const transport = JSON.parse(res.body)?.transport;
		const url = transport?.websocketCallUrl;
		if (transport?.provider !== 'vapi.websocket' || typeof url !== 'string' ||
			!/^wss:\/\/(?:[a-z0-9-]+\.)+vapi\.ai\/[^\s\\#]+$/i.test(url) || url.includes(args.apiKey.trim())) return null;
		return { provider: 'vapi', url, max_seconds: maxSeconds, sample_rate: 24000 };
	} catch { return null; }
}
