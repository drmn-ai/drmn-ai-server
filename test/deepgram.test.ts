import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SITE, testApp } from './helpers.ts';
import type { HttpResponse } from '../src/http.ts';
import type { SiteConfig } from '../src/sites.ts';
import { sitesFromEnv } from '../src/sites.ts';
import {
	DEEPGRAM_AGENT_URL,
	DEEPGRAM_DEFAULTS,
	DEEPGRAM_GRANT_URL,
	DEEPGRAM_KEEPALIVE_MS,
	DEEPGRAM_PROMPT_LIMIT,
	DEEPGRAM_SAMPLE_RATE,
	deepgramGrantUrl,
	deepgramProtocols,
	deepgramSettings,
	functionCallResponse,
	grantDeepgramToken,
	injectUserMessage,
	interpretDeepgramMessage,
	textToRestore,
	keepAliveMessage,
	normalizeDeepgramEndpoint,
	readDeepgramConfig,
	readVoiceProvider,
	shouldSendKeepAlive,
	type DeepgramConfig,
} from '../src/voice/deepgram.ts';

const MINIMAL = { id: 'acme', domain: 'agent.acme.test', website: 'https://www.acme.test/', name: 'Acme' };
const KEY = 'dg-live-key-should-stay-server-side';
const TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';

function fail(field: string, why: string): never {
	throw new Error(`${field} ${why}`);
}

function deepgramSite(deepgram: Partial<DeepgramConfig> = {}, voice = true): SiteConfig {
	return {
		...SITE,
		voice,
		voice_provider: 'deepgram',
		ai: { ...SITE.ai },
		limits: { ...SITE.limits },
		text: { ...SITE.text },
		deepgram: { ...SITE.deepgram, ...deepgram },
	};
}

test('voice stays on xAI until a site or the deployment asks for another provider', () => {
	assert.equal(readVoiceProvider(undefined, undefined, fail), 'xai');
	assert.equal(readVoiceProvider(undefined, '  ', fail), 'xai');
	assert.equal(readVoiceProvider(undefined, ' Deepgram ', fail), 'deepgram');
	assert.equal(readVoiceProvider('xai', 'deepgram', fail), 'xai');
	assert.equal(readVoiceProvider('OpenAI', undefined, fail), 'openai');
	assert.equal(readVoiceProvider(undefined, 'gemini', fail), 'gemini');
	assert.throws(() => readVoiceProvider('grok', undefined, fail), /voice_provider must be xai, openai, gemini, deepgram or vapi$/);
	assert.throws(() => readVoiceProvider(undefined, 'nope', fail), /DOORMAN_VOICE_PROVIDER/);

	const [fromSite] = sitesFromEnv(JSON.stringify([{ ...MINIMAL, voice_provider: 'deepgram' }]), false, {});
	assert.equal(fromSite.voice_provider, 'deepgram');
	assert.equal(fromSite.ai.model, 'grok-4.7', 'chat stays on the configured model');
	assert.equal(fromSite.ai.api_key_env, 'XAI_API_KEY');

	const [fromEnv] = sitesFromEnv(JSON.stringify([MINIMAL]), false, { DOORMAN_VOICE_PROVIDER: 'deepgram' });
	assert.equal(fromEnv.voice_provider, 'deepgram');
	const [siteWins] = sitesFromEnv(JSON.stringify([{ ...MINIMAL, voice_provider: 'xai' }]), false, { DOORMAN_VOICE_PROVIDER: 'deepgram' });
	assert.equal(siteWins.voice_provider, 'xai');

	const [example] = sitesFromEnv(undefined, false, { DOORMAN_VOICE_PROVIDER: 'deepgram', DEEPGRAM_VOICE: 'aura-2-apollo-en' });
	assert.equal(example.id, 'example');
	assert.equal(example.voice_provider, 'deepgram');
	assert.equal(example.deepgram.voice, 'aura-2-apollo-en');
	assert.equal(sitesFromEnv(undefined, false, {})[0].deepgram.voice, DEEPGRAM_DEFAULTS.voice, 'an override must not change the built-in example');
});

test('Deepgram settings take a site field, then an environment variable, then the default', () => {
	const defaults = readDeepgramConfig(undefined, {}, fail);
	assert.deepEqual(defaults, { ...DEEPGRAM_DEFAULTS });

	const mixed = readDeepgramConfig(
		{ voice: ' aura-2-apollo-en ', listen_model: 'flux-general-en' },
		{ DEEPGRAM_VOICE: 'aura-2-thalia-en', DEEPGRAM_THINK_MODEL: 'gpt-4.1-mini', DEEPGRAM_ENDPOINT: 'wss://api.eu.deepgram.com/v1/agent/converse' },
		fail,
	);
	assert.equal(mixed.voice, 'aura-2-apollo-en');
	assert.equal(mixed.listen_model, 'flux-general-en');
	assert.equal(mixed.think_model, 'gpt-4.1-mini');
	assert.equal(mixed.think_provider, 'open_ai');
	assert.equal(mixed.endpoint, 'wss://api.eu.deepgram.com/v1/agent/converse');

	const [site] = sitesFromEnv(JSON.stringify([{
		...MINIMAL,
		voice_provider: 'Deepgram',
		deepgram: { think_provider: 'Anthropic', think_model: 'claude-haiku-4-5', endpoint: 'WSS://API.EU.DEEPGRAM.COM/v1/agent/converse' },
	}]), false, { DEEPGRAM_THINK_PROVIDER: 'open_ai' });
	assert.equal(site.voice_provider, 'deepgram');
	assert.equal(site.deepgram.think_provider, 'anthropic');
	assert.equal(site.deepgram.think_model, 'claude-haiku-4-5');
	assert.equal(site.deepgram.endpoint, 'wss://api.eu.deepgram.com/v1/agent/converse');

	assert.throws(() => readDeepgramConfig('aura', {}, fail), /deepgram must be an object/);
	assert.throws(() => readDeepgramConfig({ think_provider: 'aws_bedrock' }, {}, fail), /must be one of/);
	assert.throws(() => readDeepgramConfig(undefined, { DEEPGRAM_ENDPOINT: 'https://api.deepgram.com/v1/agent/converse' }, fail), /DEEPGRAM_ENDPOINT/);
	assert.throws(() => readDeepgramConfig({ endpoint: 'wss://user:secret@api.eu.deepgram.com/v1/agent/converse' }, {}, fail), /username or password/);
	assert.throws(() => readDeepgramConfig({ endpoint: 'wss://api.eu.deepgram.com/v1/agent/converse?key=secret' }, {}, fail), /query or fragment/);
	assert.throws(() => readDeepgramConfig({ voice: 'aura\n2' }, {}, fail), /single line/);

	const stale = { endpoint: 'https://not-a-socket.example/v1/agent/converse', think_provider: 'aws_bedrock', listen_model: 'bad\nmodel' };
	const [kept] = sitesFromEnv(JSON.stringify([{ ...MINIMAL, voice_provider: 'xai', deepgram: stale }]), false, { DEEPGRAM_ENDPOINT: 'https://not-a-socket.example/v1/agent/converse' });
	assert.equal(kept.voice_provider, 'xai');
	assert.equal(kept.deepgram.endpoint, DEEPGRAM_DEFAULTS.endpoint);
	assert.equal(kept.deepgram.think_provider, 'open_ai');
	assert.equal(kept.deepgram.listen_model, 'nova-3');
	const [off] = sitesFromEnv(JSON.stringify([{ ...MINIMAL, voice: false, voice_provider: 'deepgram', deepgram: stale }]), false, { DOORMAN_VOICE_PROVIDER: 'deepgram', DEEPGRAM_ENDPOINT: stale.endpoint });
	assert.equal(off.voice, false);
	assert.equal(off.deepgram.endpoint, DEEPGRAM_DEFAULTS.endpoint);
	assert.throws(
		() => sitesFromEnv(JSON.stringify([{ ...MINIMAL, voice_provider: 'deepgram', deepgram: { endpoint: stale.endpoint } }]), false, {}),
		/deepgram.endpoint must start with wss:\/\//,
	);
	assert.throws(
		() => sitesFromEnv(JSON.stringify([{ ...MINIMAL, voice_provider: 'deepgram' }]), false, { DEEPGRAM_ENDPOINT: stale.endpoint }),
		/DEEPGRAM_ENDPOINT/,
	);
	const [chatOnly] = sitesFromEnv(JSON.stringify([{ ...MINIMAL, voice: false }]), false, { DOORMAN_VOICE_PROVIDER: 'nope' });
	assert.equal(chatOnly.voice, false);
	assert.equal(chatOnly.voice_provider, 'xai');
	assert.throws(
		() => sitesFromEnv(JSON.stringify([{ ...MINIMAL, voice: false, voice_provider: 'nope' }]), false, {}),
		/voice_provider must be xai, openai, gemini, deepgram or vapi/,
	);
	assert.throws(
		() => sitesFromEnv(JSON.stringify([MINIMAL]), false, { DOORMAN_VOICE_PROVIDER: 'nope' }),
		/DOORMAN_VOICE_PROVIDER/,
	);
	const badEndpoint = normalizeDeepgramEndpoint('not a url');
	assert.equal(typeof badEndpoint, 'object');
	if (typeof badEndpoint !== 'string') {
		assert.match(badEndpoint.reason, /wss:\/\//);
	}
});

test('the grant URL stays on Deepgram even when the socket is a proxy', () => {
	assert.equal(deepgramGrantUrl(DEEPGRAM_AGENT_URL), DEEPGRAM_GRANT_URL);
	assert.equal(deepgramGrantUrl('wss://api.eu.deepgram.com/v1/agent/converse'), 'https://api.eu.deepgram.com/v1/auth/grant');
	assert.equal(deepgramGrantUrl('wss://api.us.deepgram.com/v1/agent/converse'), 'https://api.us.deepgram.com/v1/auth/grant');
	assert.equal(deepgramGrantUrl('wss://api.au.deepgram.com/v1/agent/converse'), 'https://api.au.deepgram.com/v1/auth/grant');
	assert.equal(deepgramGrantUrl('wss://api.in.deepgram.com/v1/agent/converse'), 'https://api.in.deepgram.com/v1/auth/grant');
	assert.equal(deepgramGrantUrl('wss://voice.example.com/agent'), DEEPGRAM_GRANT_URL);
	assert.equal(deepgramGrantUrl('not a url'), DEEPGRAM_GRANT_URL);
});

test('a grant returns only a browser token and never sends the key in the body', async () => {
	const calls: { url: string; headers: Record<string, string>; json: unknown }[] = [];
	const post = async (url: string, headers: Record<string, string>, json: unknown): Promise<HttpResponse> => {
		calls.push({ url, headers, json });
		return { status: 200, body: JSON.stringify({ access_token: TOKEN, expires_in: 30 }), headers: new Headers() };
	};
	assert.equal(await grantDeepgramToken(post, `  ${KEY}  `, DEEPGRAM_AGENT_URL), TOKEN);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, DEEPGRAM_GRANT_URL);
	assert.equal(calls[0].headers.Authorization, `Token ${KEY}`);
	assert.deepEqual(calls[0].json, {});
	assert.equal(JSON.stringify(calls[0].json).includes(KEY), false);

	const eu = async (url: string) => {
		assert.equal(url, 'https://api.eu.deepgram.com/v1/auth/grant');
		return { status: 200, body: JSON.stringify({ access_token: TOKEN }), headers: new Headers() };
	};
	assert.equal(await grantDeepgramToken(eu, KEY, 'wss://api.eu.deepgram.com/v1/agent/converse'), TOKEN);

	const refused = async () => ({ status: 401, body: JSON.stringify({ err_msg: KEY }), headers: new Headers() });
	assert.equal(await grantDeepgramToken(refused, KEY, DEEPGRAM_AGENT_URL), null);
	assert.equal(await grantDeepgramToken(async () => null, KEY, DEEPGRAM_AGENT_URL), null);
	assert.equal(await grantDeepgramToken(async () => ({ status: 200, body: 'nope', headers: new Headers() }), KEY, DEEPGRAM_AGENT_URL), null);
	assert.equal(await grantDeepgramToken(async () => ({ status: 200, body: JSON.stringify({ access_token: 'bad token' }), headers: new Headers() }), KEY, DEEPGRAM_AGENT_URL), null);
	assert.equal(await grantDeepgramToken(async () => ({ status: 200, body: JSON.stringify({ expires_in: 30 }), headers: new Headers() }), KEY, DEEPGRAM_AGENT_URL), null);
	let called = false;
	assert.equal(await grantDeepgramToken(async () => { called = true; return null; }, `good\nbad`, DEEPGRAM_AGENT_URL), null);
	assert.equal(called, false);
	assert.equal(await grantDeepgramToken(async () => null, '   ', DEEPGRAM_AGENT_URL), null);
});

test('Settings matches the widget audio rate and carries the prompt, greeting, and search tool', () => {
	const config: DeepgramConfig = { ...DEEPGRAM_DEFAULTS };
	const settings = deepgramSettings(config, 'Speak kindly. '.repeat(3000), '  Hello there.  ');
	assert.equal(settings.type, 'Settings');
	assert.deepEqual(settings.audio, {
		input: { encoding: 'linear16', sample_rate: DEEPGRAM_SAMPLE_RATE },
		output: { encoding: 'linear16', sample_rate: DEEPGRAM_SAMPLE_RATE, container: 'none' },
	});
	assert.equal(settings.audio.input.sample_rate, 24000);
	assert.equal(settings.agent.listen.provider.model, 'nova-3');
	assert.equal(settings.agent.listen.provider.version, undefined);
	assert.equal(settings.agent.think.provider.type, 'open_ai');
	assert.equal(settings.agent.think.provider.model, 'gpt-6-luna');
	assert.equal([...settings.agent.think.prompt].length, DEEPGRAM_PROMPT_LIMIT);
	assert.equal(settings.agent.think.functions[0].name, 'search_site');
	assert.deepEqual(settings.agent.think.functions[0].parameters.required, ['query']);
	assert.equal(settings.agent.speak.provider.version, 'v1');
	assert.equal(settings.agent.speak.provider.model, 'aura-2-thalia-en');
	assert.equal(settings.agent.greeting, 'Hello there.');
	assert.equal(JSON.stringify(settings).includes('api_key'), false);
	assert.equal(JSON.stringify(settings).includes('Authorization'), false);

	const flux = deepgramSettings({ ...config, voice: 'flux-kit-en', listen_model: 'flux-general-en' }, 'Hi', '   ');
	assert.equal(flux.agent.listen.provider.version, 'v2');
	assert.equal(flux.agent.speak.provider.version, 'v2');
	assert.equal('greeting' in flux.agent, false);

	const accented = deepgramSettings(config, 'é'.repeat(DEEPGRAM_PROMPT_LIMIT + 5), 'Hi');
	assert.equal([...accented.agent.think.prompt].length, DEEPGRAM_PROMPT_LIMIT);
	assert.equal(accented.agent.think.prompt.endsWith('é'), true);
});

test('client protocol helpers cover audio, barge-in, transcripts, tools, and KeepAlive', () => {
	assert.deepEqual(deepgramProtocols(TOKEN), ['bearer', TOKEN]);
	assert.deepEqual(keepAliveMessage(), { type: 'KeepAlive' });
	assert.equal(DEEPGRAM_KEEPALIVE_MS, 5000);
	assert.equal(shouldSendKeepAlive(true, 6_000, 10_999), false);
	assert.equal(shouldSendKeepAlive(true, 5_000, 10_000), true);
	assert.equal(shouldSendKeepAlive(false, 0, 10_000), false);
	assert.equal(shouldSendKeepAlive(true, 0, 10_000), true);
	assert.equal(shouldSendKeepAlive(true, 9_000, 10_000), false);
	assert.equal(shouldSendKeepAlive(true, 2_000, 10_000), true);
	assert.equal(injectUserMessage('  '), null);
	assert.deepEqual(injectUserMessage('  Hello  '), { type: 'InjectUserMessage', content: 'Hello' });
	assert.equal(injectUserMessage('é'.repeat(2001))?.content.length, 2000);

	assert.deepEqual(interpretDeepgramMessage('{"type":"Welcome","request_id":"abc"}'), { kind: 'welcome' });
	assert.deepEqual(interpretDeepgramMessage('{"type":"SettingsApplied"}'), { kind: 'settings_applied' });
	assert.deepEqual(interpretDeepgramMessage('{"type":"UserStartedSpeaking"}'), { kind: 'barge_in' });
	assert.deepEqual(interpretDeepgramMessage('{"type":"Error","description":"nope"}'), { kind: 'error' });
	assert.deepEqual(interpretDeepgramMessage('{"type":"Warning"}'), { kind: 'ignore' });
	assert.deepEqual(interpretDeepgramMessage('{"type":"AgentAudioDone"}'), { kind: 'ignore' });
	assert.deepEqual(interpretDeepgramMessage('not json'), { kind: 'ignore' });
	assert.deepEqual(interpretDeepgramMessage('{"type":"ConversationText","role":"assistant","content":"Hello","conversational_behavior":"default"}'), {
		kind: 'transcript', role: 'assistant', content: 'Hello',
	});
	assert.deepEqual(interpretDeepgramMessage('{"type":"ConversationText","role":"user","content":"Hi"}'), {
		kind: 'transcript', role: 'user', content: 'Hi',
	});
	assert.equal(interpretDeepgramMessage('{"type":"ConversationText","role":"assistant","content":"mm","conversational_behavior":"backchannel"}').kind, 'ignore');
	assert.equal(interpretDeepgramMessage('{"type":"ConversationText","role":"assistant","content":"one sec","conversational_behavior":"filler"}').kind, 'ignore');

	const pcm = new Uint8Array([1, 0, 2, 0, 3]);
	const audio = interpretDeepgramMessage(pcm);
	assert.equal(audio.kind, 'audio');
	assert.equal(audio.kind === 'audio' ? audio.pcm.byteLength : 0, 4);
	assert.equal(interpretDeepgramMessage(new Uint8Array([1])).kind, 'ignore');

	const request = interpretDeepgramMessage(JSON.stringify({
		type: 'FunctionCallRequest',
		functions: [
			{ id: 'fc_1', name: 'search_site', arguments: '{"query":"hours"}', client_side: true, thought_signature: 'sig' },
			{ id: 'fc_server', name: 'end_call', arguments: '{}', client_side: false },
			{ name: 'missing id' },
		],
	}));
	assert.equal(request.kind, 'function_calls');
	if (request.kind !== 'function_calls') {
		return;
	}
	assert.equal(request.calls.length, 1);
	assert.equal(request.calls[0].thought_signature, 'sig');
	assert.deepEqual(functionCallResponse(request.calls[0], '{"pages":[]}'), {
		type: 'FunctionCallResponse',
		id: 'fc_1',
		name: 'search_site',
		content: '{"pages":[]}',
		thought_signature: 'sig',
	});
	assert.equal('thought_signature' in functionCallResponse({ id: 'fc_2', name: 'search_site' }, '{}'), false);

	const cancelled = interpretDeepgramMessage('{"type":"FunctionCallCancelled","functions":[{"id":"fc_1","name":"search_site"}]}');
	assert.deepEqual(cancelled, { kind: 'function_cancelled', ids: ['fc_1'] });
	assert.equal(interpretDeepgramMessage('{"type":"FunctionCallRequest","functions":[{"id":"x","name":"end_call","client_side":false}]}').kind, 'ignore');
});

function recorder(reply: (url: string, headers: Record<string, string>, json: unknown) => { status: number; body: string } | null) {
	const calls: { url: string; headers: Record<string, string>; json: unknown }[] = [];
	const post = async (url: string, headers: Record<string, string>, json: unknown): Promise<HttpResponse | null> => {
		calls.push({ url, headers, json });
		const result = reply(url, headers, json);
		return result === null ? null : { ...result, headers: new Headers() };
	};
	return { calls, post };
}

async function openSession(app: { fetch(request: Request): Promise<Response> | Response }, origin: string | null = 'https://www.example.test') {
	const headers: Record<string, string> = { Host: 'agent.example.test', 'Content-Type': 'application/json' };
	if (origin !== null) {
		headers.Origin = origin;
	}
	const res = await app.fetch(new Request('https://agent.example.test/v1/voice/session', { method: 'POST', headers, body: '{}' }));
	const text = await res.text();
	let json: Record<string, unknown> | null = null;
	try {
		json = JSON.parse(text) as Record<string, unknown>;
	} catch {
		json = null;
	}
	return { status: res.status, text, json };
}

test('the voice session mints a Deepgram token and returns no API key', async () => {
	const { calls, post } = recorder((url) => {
		if (url.endsWith('/chat/completions')) {
			return { status: 200, body: JSON.stringify({ choices: [{ message: { content: 'From chat.' } }] }) };
		}
		return { status: 200, body: JSON.stringify({ access_token: TOKEN, expires_in: 30 }) };
	});
	const { app } = await testApp({
		sites: [deepgramSite()],
		env: { DEEPGRAM_API_KEY: KEY },
		post,
	});
	const voice = await openSession(app);
	assert.equal(voice.status, 200);
	assert.equal(voice.text.includes(KEY), false);
	const body = voice.json as {
		provider: string; url: string; token: string; protocols: string[]; max_seconds: number; sample_rate: number;
		settings: { type: string; agent: { greeting: string; think: { prompt: string; functions: { name: string }[] }; speak: { provider: { model: string; version: string } }; listen: { provider: { model: string } } } };
	};
	assert.equal(body.provider, 'deepgram');
	assert.equal(body.url, DEEPGRAM_AGENT_URL);
	assert.equal(body.token, TOKEN);
	assert.deepEqual(body.protocols, ['bearer', TOKEN]);
	assert.equal(body.max_seconds, 300);
	assert.equal(body.sample_rate, 24000);
	assert.equal(body.settings.type, 'Settings');
	assert.equal(body.settings.agent.listen.provider.model, 'nova-3');
	assert.equal(body.settings.agent.speak.provider.model, 'aura-2-thalia-en');
	assert.equal(body.settings.agent.speak.provider.version, 'v1');
	assert.equal(body.settings.agent.greeting, 'Hi! Ask me anything about Example.');
	assert.match(body.settings.agent.think.prompt, /speaking with a visitor by voice/);
	assert.match(body.settings.agent.think.prompt, /search_site/);
	assert.equal(body.settings.agent.think.functions[0].name, 'search_site');
	assert.equal(calls[0].url, DEEPGRAM_GRANT_URL);
	assert.equal(calls[0].headers.Authorization, `Token ${KEY}`);
	assert.deepEqual(calls[0].json, {});
	assert.equal(calls.some((call) => call.url.includes('realtime')), false);

	const chat = await app.fetch(new Request('https://agent.example.test/v1/chat', {
		method: 'POST',
		headers: { Host: 'agent.example.test', Origin: 'https://www.example.test', 'Content-Type': 'application/json' },
		body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] }),
	}));
	assert.equal(chat.status, 200);
	assert.equal(((await chat.json()) as { reply: string }).reply, 'From chat.');
	const completion = calls.find((call) => call.url.endsWith('/chat/completions'));
	assert.equal(completion?.headers.Authorization, 'Bearer test-key');
	assert.equal(JSON.stringify(completion).includes(KEY), false);
});

test('a regional Deepgram endpoint grants on that host and a proxy does not receive the key', async () => {
	const eu = recorder(() => ({ status: 200, body: JSON.stringify({ access_token: TOKEN }) }));
	const euApp = await testApp({
		sites: [deepgramSite({ endpoint: 'wss://api.eu.deepgram.com/v1/agent/converse' })],
		env: { DEEPGRAM_API_KEY: KEY },
		post: eu.post,
	});
	const euSession = await openSession(euApp.app);
	assert.equal(euSession.status, 200);
	assert.equal((euSession.json as { url: string }).url, 'wss://api.eu.deepgram.com/v1/agent/converse');
	assert.equal(eu.calls[0].url, 'https://api.eu.deepgram.com/v1/auth/grant');
	assert.equal(eu.calls[0].headers.Authorization, `Token ${KEY}`);

	const proxy = recorder((url) => {
		assert.equal(url, DEEPGRAM_GRANT_URL);
		return { status: 200, body: JSON.stringify({ access_token: TOKEN }) };
	});
	const proxyApp = await testApp({
		sites: [deepgramSite({ endpoint: 'wss://voice.example.com/agent' })],
		env: { DEEPGRAM_API_KEY: KEY },
		post: proxy.post,
	});
	const proxySession = await openSession(proxyApp.app);
	assert.equal((proxySession.json as { url: string }).url, 'wss://voice.example.com/agent');
	assert.equal(proxy.calls[0].url, DEEPGRAM_GRANT_URL);
});

test('Deepgram voice keeps the same limits and hides the key when the grant fails', async () => {
	const down = recorder(() => ({ status: 401, body: JSON.stringify({ message: KEY }) }));
	const { app } = await testApp({ sites: [deepgramSite()], env: { DEEPGRAM_API_KEY: KEY }, post: down.post });
	const failed = await openSession(app);
	assert.equal(failed.status, 502);
	assert.match(failed.text, /Voice isn't available right now/);
	assert.equal(failed.text.includes(KEY), false);
	assert.equal(down.calls.length, 1);

	const broken = recorder(() => ({ status: 200, body: JSON.stringify({ access_token: 'not a token' }) }));
	const brokenApp = await testApp({ sites: [deepgramSite()], env: { DEEPGRAM_API_KEY: KEY }, post: broken.post });
	assert.equal((await openSession(brokenApp.app)).status, 502);

	const offline = recorder(() => null);
	const offlineApp = await testApp({ sites: [deepgramSite()], env: { DEEPGRAM_API_KEY: KEY }, post: offline.post });
	assert.equal((await openSession(offlineApp.app)).status, 502);

	const closed = recorder(() => ({ status: 200, body: JSON.stringify({ access_token: TOKEN }) }));
	const off = await testApp({ sites: [deepgramSite({}, false)], env: { DEEPGRAM_API_KEY: KEY }, post: closed.post });
	assert.equal((await openSession(off.app)).status, 404);
	assert.equal(closed.calls.length, 0);

	const missing = recorder(() => ({ status: 200, body: JSON.stringify({ access_token: TOKEN }) }));
	const noKey = await testApp({ sites: [deepgramSite()], env: {}, post: missing.post });
	const hidden = await openSession(noKey.app);
	assert.equal(hidden.status, 404);
	assert.equal(hidden.text.includes('DEEPGRAM_API_KEY'), false);
	assert.equal(missing.calls.length, 0);
	const script = await (await noKey.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.match(script, /"voice":false/);

	const shown = await testApp({ sites: [deepgramSite()], env: { DEEPGRAM_API_KEY: KEY }, post: missing.post });
	const live = await (await shown.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.match(live, /"voice":true/);
	assert.equal(live.includes(KEY), false);

	const foreign = await openSession(app, 'https://evil.test');
	assert.equal(foreign.status, 403);
	const bare = await openSession(app, null);
	assert.equal(bare.status, 403);

	const limited = recorder(() => ({ status: 200, body: JSON.stringify({ access_token: TOKEN }) }));
	const capped = await testApp({ sites: [deepgramSite()], env: { DEEPGRAM_API_KEY: KEY }, post: limited.post });
	for (let i = 0; i < 4; i++) {
		assert.equal((await openSession(capped.app)).status, 200);
	}
	const blocked = await openSession(capped.app);
	assert.equal(blocked.status, 429);
	assert.equal(limited.calls.length, 4);
});

test('the widget speaks xAI and Deepgram (and OpenAI and Gemini) and still stops on barge-in', () => {
	const widget = readFileSync(new URL('../public/assets/widget.js', import.meta.url), 'utf8');
	for (const piece of [
		'xai-client-secret.',
		'input_audio_buffer.append',
		'session.update',
		'response.create',
		'search_site',
		"provider === 'deepgram'",
		"'bearer'",
		'SettingsApplied',
		'UserStartedSpeaking',
		'ConversationText',
		'FunctionCallRequest',
		'FunctionCallResponse',
		'FunctionCallCancelled',
		'InjectUserMessage',
		'queued.push',
		'postChat',
		'flushQueued',
		'lastAudioAt',
		'dropCall',
		"type: 'KeepAlive'",
		'binaryType = \'arraybuffer\'',
		'max_seconds',
	]) {
		assert.ok(widget.includes(piece), piece);
	}
	assert.match(widget, /keepAlive = setInterval[\s\S]*5000/);
	assert.match(widget, /stopPlayback\( call \)/);
	assert.match(widget, /const undelivered = \( call\.queued \|\| \[\] \)\.slice\(\)/);
	assert.match(widget, /if \( undelivered\.length \) \{\s*this\.returnToVisitor\( undelivered \);/);
	assert.match(widget, /this\.input\.value = text/);
	assert.equal(widget.includes('deliverUndelivered'), false);
	assert.equal(widget.includes('queued.slice( queued.length - limit )'), false);
	// One conversation across typing and talking: what was said on a call joins the chat history when it ends.
	assert.match(widget, /The call's lines join the chat history when it ends/);
	assert.match(widget, /this\.keepCallLines\( call \)/);
	const eight = textToRestore(Array.from({ length: 8 }, (_, i) => `line ${i}`));
	assert.equal(eight.omitted, 0);
	assert.equal(eight.text, Array.from({ length: 8 }, (_, i) => `line ${i}`).join('\n'));
	const long = textToRestore(['aaaa', 'bbbb', 'cccc'], 9);
	assert.equal(long.omitted, 1);
	assert.equal(long.text, 'bbbb\ncccc');
});

test('a retired OpenAI think model is sent as its same-provider replacement from the UTC cutoff', async () => {
	const { deepgramThinkModel } = await import('../src/voice/deepgram.ts');
	const cutoff = Date.parse('2027-01-14T00:00:00Z');
	for (const model of ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4.1']) {
		const config: DeepgramConfig = { ...DEEPGRAM_DEFAULTS, think_model: model };
		assert.equal(deepgramSettings(config, 'Hi', '', [], cutoff - 1).agent.think.provider.model, model);
		const after = deepgramSettings(config, 'Hi', '', [], cutoff).agent.think.provider;
		assert.deepEqual(after, { type: 'open_ai', model: 'gpt-6-luna' });
		assert.equal(config.think_model, model);
	}
	// Only Deepgram-managed OpenAI moves; another provider or model keeps its id.
	assert.equal(deepgramThinkModel('anthropic', 'gpt-4o-mini', cutoff), 'gpt-4o-mini');
	assert.equal(deepgramThinkModel('open_ai', 'gpt-5.4-mini', cutoff), 'gpt-5.4-mini');
	assert.equal(deepgramThinkModel('open_ai', 'gpt-4o-mini', Number.NaN), 'gpt-4o-mini');
});
