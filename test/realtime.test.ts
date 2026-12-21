import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SITE, testApp } from './helpers.ts';
import type { HttpResponse } from '../src/http.ts';
import { sitesFromEnv, type SiteConfig } from '../src/sites.ts';
import { GEMINI_LIVE_URL, OPENAI_CALLS_URL, REALTIME_DEFAULTS, geminiSchema, geminiTools, voiceKeyEnv } from '../src/voice/realtime.ts';

const MINIMAL = { id: 'acme', domain: 'agent.acme.test', website: 'https://www.acme.test/', name: 'Acme' };
const CHAT_KEY = 'xai-chat-key-stays-on-the-server';
const OPENAI_KEY = 'sk-openai-key-stays-on-the-server';
const GEMINI_KEY = 'gemini-key-stays-on-the-server';

function voiceSite(voice_provider: SiteConfig['voice_provider'], ai: Partial<SiteConfig['ai']> = {}): SiteConfig {
	const spoken = voice_provider === 'deepgram' || voice_provider === 'vapi' ? REALTIME_DEFAULTS.xai : REALTIME_DEFAULTS[voice_provider];
	return {
		...SITE,
		voice_provider,
		ai: { ...SITE.ai, voice_model: spoken.model, voice_name: spoken.voice, ...ai },
		limits: { ...SITE.limits },
		text: { ...SITE.text },
	};
}

function recorder(reply: (url: string) => { status: number; body: string } | null) {
	const calls: { url: string; headers: Record<string, string>; json: unknown }[] = [];
	const post = async (url: string, headers: Record<string, string>, json: unknown): Promise<HttpResponse | null> => {
		calls.push({ url, headers, json });
		const result = reply(url);
		return result === null ? null : { ...result, headers: new Headers() };
	};
	return { calls, post };
}

async function openSession(app: { fetch(request: Request): Promise<Response> | Response }) {
	const res = await app.fetch(new Request('https://agent.example.test/v1/voice/session', {
		method: 'POST',
		headers: { Host: 'agent.example.test', Origin: 'https://www.example.test', 'Content-Type': 'application/json' },
		body: '{}',
	}));
	const text = await res.text();
	return { status: res.status, text, json: JSON.parse(text) as Record<string, any> };
}

async function embedVoice(app: { fetch(request: Request): Promise<Response> | Response }): Promise<boolean> {
	const res = await app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }));
	return /"voice":true/.test(await res.text());
}

test('a site picks openai or gemini voice, and gets that provider\'s voice model and voice', () => {
	const [openai] = sitesFromEnv(JSON.stringify([{ ...MINIMAL, voice_provider: 'openai' }]), false, {});
	assert.equal(openai.voice_provider, 'openai');
	assert.equal(openai.ai.voice_model, 'gpt-realtime-2.1');
	assert.equal(openai.ai.voice_name, 'marin');
	assert.equal(openai.ai.model, 'grok-4.7', 'chat stays where it was');

	const [gemini] = sitesFromEnv(JSON.stringify([{ ...MINIMAL, voice_provider: 'gemini', ai: { voice_name: 'Puck' } }]), false, {});
	assert.equal(gemini.ai.voice_model, 'gemini-3.8-live');
	assert.equal(gemini.ai.voice_name, 'Puck', "the site's own voice wins");

	const [xai] = sitesFromEnv(JSON.stringify([MINIMAL]), false, {});
	assert.equal(xai.ai.voice_model, 'grok-voice-latest', 'an existing site keeps Grok Voice');
	assert.equal(xai.ai.voice_name, 'eve');
	assert.equal(xai.ai.voice_key_env, '');

	const [example] = sitesFromEnv(undefined, false, { DOORMAN_VOICE_PROVIDER: 'gemini' });
	assert.equal(example.ai.voice_model, 'gemini-3.8-live');
	assert.equal(sitesFromEnv(undefined, false, {})[0].ai.voice_model, 'grok-voice-latest', 'the built-in example is not changed');
});

test('voice reuses the chat key on the same provider and its own variable otherwise', () => {
	assert.equal(voiceKeyEnv('xai', 'https://api.x.ai/v1', 'XAI_API_KEY', ''), 'XAI_API_KEY');
	assert.equal(voiceKeyEnv('openai', 'https://api.x.ai/v1', 'XAI_API_KEY', ''), 'OPENAI_API_KEY');
	assert.equal(voiceKeyEnv('openai', 'https://api.openai.com/v1', 'ACME_OPENAI', ''), 'ACME_OPENAI');
	assert.equal(voiceKeyEnv('gemini', 'https://generativelanguage.googleapis.com/v1beta/openai/', 'ACME_GEMINI', ''), 'ACME_GEMINI');
	assert.equal(voiceKeyEnv('gemini', 'https://api.x.ai/v1', 'XAI_API_KEY', ''), 'GEMINI_API_KEY');
	assert.equal(voiceKeyEnv('gemini', 'https://api.x.ai/v1', 'XAI_API_KEY', 'ACME_VOICE'), 'ACME_VOICE', 'voice_key_env wins');
});

test('OpenAI voice: the session goes into a short client secret, and the widget gets WebRTC details but no key', async () => {
	const { calls, post } = recorder(() => ({ status: 200, body: JSON.stringify({ value: 'ek_test_secret', expires_at: 1, session: {} }) }));
	const { app } = await testApp({ sites: [voiceSite('openai')], env: { XAI_API_KEY: CHAT_KEY, OPENAI_API_KEY: OPENAI_KEY }, post });
	const voice = await openSession(app);
	assert.equal(voice.status, 200);
	assert.equal(voice.text.includes(OPENAI_KEY) || voice.text.includes(CHAT_KEY), false);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, 'https://api.openai.com/v1/realtime/client_secrets');
	assert.equal(calls[0].headers.Authorization, `Bearer ${OPENAI_KEY}`, 'the OpenAI key, not the xAI chat key');
	const minted = calls[0].json as { expires_after: { anchor: string; seconds: number }; session: Record<string, any> };
	assert.deepEqual(minted.expires_after, { anchor: 'created_at', seconds: 120 });
	assert.equal(minted.session.type, 'realtime');
	assert.equal(minted.session.model, 'gpt-realtime-2.1');
	assert.equal(minted.session.audio.output.voice, 'marin');
	assert.equal(minted.session.audio.input.transcription.model, 'gpt-transcribe');
	assert.deepEqual(minted.session.tools.map((t: { name: string }) => t.name), ['search_site', 'capture_lead']);

	assert.equal(voice.json.provider, 'openai');
	assert.equal(voice.json.url, OPENAI_CALLS_URL);
	assert.equal(voice.json.token, 'ek_test_secret');
	assert.equal(voice.json.session.type, 'realtime');
	assert.equal('model' in voice.json.session, false, 'the model is fixed by the secret');
	assert.match(voice.json.session.instructions, /search_site/);
	assert.equal(voice.json.max_seconds, 60 * SITE.limits.voice_minutes);
});

test('Gemini voice: a single-use token that starts within a minute, and a setup for the widget', async () => {
	const { calls, post } = recorder(() => ({ status: 200, body: JSON.stringify({ name: 'auth_tokens/abc+/=' }) }));
	const site = voiceSite('gemini', { base_url: 'https://generativelanguage.googleapis.com/v1beta/openai/', model: 'gemini-3.8-flash', api_key_env: 'GEMINI_API_KEY' });
	const { app } = await testApp({ sites: [site], env: { GEMINI_API_KEY: GEMINI_KEY }, post });
	const before = Date.now();
	const voice = await openSession(app);
	assert.equal(voice.status, 200);
	assert.equal(voice.text.includes(GEMINI_KEY), false);
	const minted = calls.find((c) => c.url.endsWith('/auth_tokens'));
	assert.ok(minted, 'a token was minted');
	assert.equal(minted.url, 'https://generativelanguage.googleapis.com/v1beta/auth_tokens');
	assert.equal(minted.headers['x-goog-api-key'], GEMINI_KEY, 'chat and voice share the Gemini key');
	const body = minted.json as { uses: number; expireTime: string; newSessionExpireTime: string };
	assert.equal(body.uses, 1);
	const start = Date.parse(body.newSessionExpireTime) - before;
	const end = Date.parse(body.expireTime) - before;
	assert.ok(start > 55_000 && start <= 61_000, `starts within a minute (${start})`);
	assert.ok(end > (60 * SITE.limits.voice_minutes + 55) * 1000 && end <= (60 * SITE.limits.voice_minutes + 61) * 1000, `lasts the call and a minute (${end})`);

	assert.equal(voice.json.provider, 'gemini');
	assert.equal(voice.json.url, `${GEMINI_LIVE_URL}?access_token=auth_tokens%2Fabc%2B%2F%3D`);
	assert.equal(voice.json.input_rate, 16000);
	assert.equal(voice.json.sample_rate, 24000);
	assert.equal(voice.json.setup.model, 'models/gemini-3.8-live');
	assert.deepEqual(voice.json.setup.generationConfig.responseModalities, ['AUDIO']);
	assert.equal(voice.json.setup.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName, 'Kore');
	assert.deepEqual(voice.json.setup.inputAudioTranscription, {});
	assert.deepEqual(voice.json.setup.outputAudioTranscription, {});
	assert.deepEqual(voice.json.session.tools.map((t: { name: string }) => t.name), ['search_site', 'capture_lead']);
});

test('a voice provider without its key is off, and a refused key is a 502 with no detail', async () => {
	const missing = await testApp({ sites: [voiceSite('gemini')], env: { XAI_API_KEY: CHAT_KEY } });
	assert.equal(await embedVoice(missing.app), false, 'Gemini voice needs GEMINI_API_KEY, not the xAI chat key');
	assert.equal((await openSession(missing.app)).status, 404);

	const present = await testApp({ sites: [voiceSite('gemini')], env: { XAI_API_KEY: CHAT_KEY, GEMINI_API_KEY: GEMINI_KEY } });
	assert.equal(await embedVoice(present.app), true);

	const { post } = recorder(() => ({ status: 401, body: JSON.stringify({ error: { message: `bad key ${OPENAI_KEY}` } }) }));
	const refused = await testApp({ sites: [voiceSite('openai')], env: { XAI_API_KEY: CHAT_KEY, OPENAI_API_KEY: OPENAI_KEY }, post });
	const voice = await openSession(refused.app);
	assert.equal(voice.status, 502);
	assert.equal(voice.text.includes(OPENAI_KEY), false);
});

test('xAI voice uses xAI\'s address even when chat moved to another provider', async () => {
	const { calls, post } = recorder(() => ({ status: 200, body: JSON.stringify({ value: 'xai-secret' }) }));
	const site = voiceSite('xai', { base_url: 'https://api.openai.com/v1', model: 'gpt-6.2-sol', api_key_env: 'OPENAI_API_KEY' });
	const { app } = await testApp({ sites: [site], env: { OPENAI_API_KEY: OPENAI_KEY, XAI_API_KEY: CHAT_KEY }, post });
	const voice = await openSession(app);
	assert.equal(voice.status, 200);
	assert.equal(calls[0].url, 'https://api.x.ai/v1/realtime/client_secrets');
	assert.equal(calls[0].headers.Authorization, `Bearer ${CHAT_KEY}`, 'the xAI key, never the OpenAI one');
	assert.equal(voice.json.url, 'wss://api.x.ai/v1/realtime?model=grok-voice-latest');
	assert.equal(voice.json.provider, 'xai');
});

test('tools become Gemini function declarations', () => {
	const tools = geminiTools([
		{ type: 'function', name: 'search_site', description: 'Search.', parameters: { type: 'object', properties: { query: { type: 'string', description: 'Words' } }, required: ['query'] } },
		{ type: 'function', name: 'end_call', description: 'Hang up.', parameters: { type: 'object', properties: {}, required: [] } },
	]) as { functionDeclarations: Record<string, any>[] }[];
	assert.equal(tools.length, 1);
	const [search, end] = tools[0].functionDeclarations;
	assert.deepEqual(search, {
		name: 'search_site',
		description: 'Search.',
		parameters: { type: 'OBJECT', properties: { query: { type: 'STRING', description: 'Words' } }, required: ['query'] },
		behavior: 'BLOCKING',
	});
	assert.equal(end.parameters, undefined, 'a tool with no arguments has no parameters');
	assert.deepEqual(geminiSchema({ type: 'string', enum: ['a', 'b'], additionalProperties: false }), { type: 'STRING', enum: ['a', 'b'] });
	assert.deepEqual(geminiTools([]), []);
});

test('chat asks for low reasoning effort on the reasoning models of all three providers', async () => {
	const { lowEffort } = await import('../src/core/brain.ts');
	assert.equal(lowEffort('api.x.ai', 'grok-4.7'), true);
	assert.equal(lowEffort('api.openai.com', 'gpt-6.2-sol'), true);
	assert.equal(lowEffort('api.openai.com', 'gpt-5.4-mini'), true);
	assert.equal(lowEffort('api.openai.com', 'gpt-5'), true);
	assert.equal(lowEffort('api.openai.com', 'gpt-4.1'), false, 'no effort field for a model without reasoning');
	assert.equal(lowEffort('generativelanguage.googleapis.com', 'gemini-3.8-flash'), true);
	assert.equal(lowEffort('generativelanguage.googleapis.com', 'gemini-4-argon'), true);
	assert.equal(lowEffort('generativelanguage.googleapis.com', 'gemini-2.5-flash'), false);
	assert.equal(lowEffort('llm.example.com', 'gpt-6.2-sol'), false, 'only on the provider\'s own address');
});

test('an email heard on a call is context, not typed: capture_lead refuses it', async () => {
	const sent: { messages?: { role: string; content?: string }[] }[] = [];
	const post = async (url: string, _headers: Record<string, string>, json: unknown): Promise<HttpResponse | null> => {
		const record = json as { messages?: { role: string; content?: string }[] };
		if (!url.endsWith('/chat/completions')) {
			return { status: 200, headers: new Headers(), body: '{}' };
		}
		sent.push(record);
		if (!record.messages?.some((m) => m.role === 'tool')) {
			const call = { id: 'c1', type: 'function', function: { name: 'capture_lead', arguments: JSON.stringify({ email: 'ada@example.com', summary: 'Wants a demo.' }) } };
			return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message: { content: '', tool_calls: [call] } }] }) };
		}
		const tool = record.messages.find((m) => m.role === 'tool');
		return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message: { content: `Tool said: ${tool?.content ?? ''}` } }] }) };
	};
	const { app } = await testApp({ post });
	const res = await app.fetch(new Request('https://agent.example.test/v1/chat', {
		method: 'POST',
		headers: { Host: 'agent.example.test', Origin: 'https://www.example.test', 'Content-Type': 'application/json' },
		body: JSON.stringify({ messages: [
			{ role: 'user', content: 'My email is ada@example.com', spoken: true },
			{ role: 'assistant', content: 'Thanks.' },
			{ role: 'user', content: 'Please pass my request on.' },
		] }),
	}));
	const body = await res.json() as { reply: string; saved?: boolean };
	assert.equal(res.status, 200);
	assert.notEqual(body.saved, true, 'no lead is saved from a spoken email');
	assert.ok(sent[0].messages?.some((m) => m.role === 'user' && m.content === 'My email is ada@example.com'), 'the spoken line still reaches the model');
	assert.equal(JSON.stringify(sent[0]).includes('"spoken"'), false, 'the provider never sees the mark');
});

test('a local stand-in for chat keeps xAI voice on the stand-in, with the chat key', async () => {
	const { calls, post } = recorder(() => ({ status: 200, body: JSON.stringify({ value: 'stand-in-secret' }) }));
	const site = voiceSite('xai', { base_url: 'https://localhost:9443/v1', api_key_env: 'STAND_IN_KEY' });
	const { app } = await testApp({ sites: [site], env: { DOORMAN_AI_BASE_URL: 'https://localhost:9443/v1', STAND_IN_KEY: 'local-key' }, post });
	const voice = await openSession(app);
	assert.equal(voice.status, 200);
	assert.equal(calls[0].url, 'https://localhost:9443/v1/realtime/client_secrets');
	assert.equal(calls[0].headers.Authorization, 'Bearer local-key');
	assert.equal(voice.json.url, 'wss://localhost:9443/v1/realtime?model=grok-voice-latest');
});

test('a voice key of only spaces turns voice off, shared or not', async () => {
	const shared = await testApp({ sites: [voiceSite('openai', { base_url: 'https://api.openai.com/v1', api_key_env: 'OPENAI_API_KEY' })], env: { OPENAI_API_KEY: '   ' } });
	assert.equal(await embedVoice(shared.app), false);
});
