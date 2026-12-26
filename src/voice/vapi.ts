/** Vapi composes a transcriber, a language model and a voice per call.
 * No saved assistant, telephone number or visitor-selected destination. */
import type { postJson } from '../http.ts';
import { modelLifecycle, type ModelRetirement } from '../model-lifecycle.ts';

export const VAPI_MODELS = new Map([
	['gpt-5.4-mini', 'openai'], ['gpt-4.1-mini', 'openai'], ['gpt-4o-mini', 'openai'],
	['claude-haiku-5-5', 'anthropic'], ['claude-sonnet-5-5', 'anthropic'],
	['gemini-3.5-flash', 'google'], ['grok-4.3', 'xai'],
]);
export const VAPI_VOICES = 'Clara Elliot Emma Godfrey Kai Layla Naina Neil Nico Sagar Savannah Sid'.split(' ');
// Omitted model settings existed before the retirement policy. Preserve their old meaning
// until the same dated, allowlisted resolver used for explicit pins can act. New setup
// examples and the provider picker explicitly recommend gpt-5.4-mini.
export const VAPI_DEFAULTS = { model: 'gpt-4.1-mini', voice: 'Clara' };
// This policy is specific to reasoning models used inside Vapi calls.
const source = 'https://docs.vapi.ai/migrating-from-gpt-4-1#gpt-41-deprecation';
const retirements: readonly ModelRetirement[] = [
	{ model: 'gpt-4.1-mini', date: '2027-01-14', replacement: 'gpt-5.4-mini', source },
	{ model: 'gpt-4o-mini', date: '2027-01-14', replacement: 'gpt-5.4-mini', source },
];
export const vapiLifecycle = (allowlist?: readonly string[], now = Date.now()) =>
	retirements.map(policy => modelLifecycle(policy, model => {
		const vendor = VAPI_MODELS.get(model);
		return vendor && 'vapi:/call:reasoning:' + vendor;
	}, allowlist, now));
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
	allowedModels?: readonly string[];
}) {
	// Resolve before creating a call. Never retry POST /call on a timeout or
	// provider failure: the first call may have been created or billed.
	const lifecycle = vapiLifecycle(args.allowedModels).find(row => row.model === args.model);
	const model = lifecycle ? lifecycle.effective : args.model;
	if (!model) return null;
	const provider = VAPI_MODELS.get(model);
	if (!provider || !VAPI_VOICES.includes(args.voice) || !args.apiKey.trim() ||
		!Number.isInteger(args.maxSeconds) || args.maxSeconds < 10) return null;
	const maxSeconds = Math.min(args.maxSeconds, 43200);
	const content = args.instructions + '\nOnly use supplied business information. No live search or actions are available. Never collect contact details or claim to submit requests. Refer visitors to website chat for these tasks.';
	const firstMessage = args.greeting.trim().slice(0, 500) || 'Hello! How can I help?';
	const body = {
		assistant: {
			firstMessage, maxDurationSeconds: maxSeconds,
			transcriber: { provider: 'deepgram', model: 'nova-3', language: 'multi' },
			model: { provider, model, messages: [{ role: 'system', content }] },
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
