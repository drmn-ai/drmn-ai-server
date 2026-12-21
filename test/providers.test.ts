import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeProvider, testApp, SITE } from './helpers.ts';
import { applyProviders, providerOptions, selection } from '../src/providers.ts';

const control = 'test-controls-only-000000000000000000000';
const env = { DOORMAN_PUBLISH: 'enabled', DOORMAN_CONTROL_HOSTS: SITE.domain, DOORMAN_CONTROL_KEY: control };
const meta = {chat_provider:'meta',model:'muse-spark-1.3'};
const keys = { META_API_KEY:'test-meta', OPENAI_API_KEY: 'test-openai', GEMINI_API_KEY: 'test-gemini', DEEPGRAM_API_KEY: 'test-deepgram' };
const headers = { Authorization: 'Bearer ' + control };
const path = '/v1/console';
const openai = { chat_provider: 'openai', model: 'gpt-5.5' };
const gemini = { chat_provider: 'gemini', model: 'gemini-3.8-flash' };
const deepgram = { voice_provider: 'deepgram', voice_model: 'flux-general-en', voice_name: 'aura-2-apollo-en' };
const messages = [{ role: 'user', content: 'Hello' }];

test('missing providers are browsable, but cannot be tested or published', async () => {
	const { call, provider } = await testApp({ env });
	const initial = (await call('GET', path, undefined, headers)).json;
	const catalog = initial.providers as ReturnType<typeof providerOptions>;
	assert.deepEqual(catalog.chat.map(o => [o.id, o.status]), [['xai','configured'], ['openai','missing'], ['gemini','missing'], ['meta','missing'], ['anthropic','missing']]);
	assert.deepEqual(catalog.voice.map(o => o.id), ['xai','openai','gemini','deepgram','vapi']);
	assert.ok(catalog.voice[2].voices.includes('Kore'));
	assert.ok(catalog.chat[1].models.includes(openai.model));
	assert.doesNotMatch(JSON.stringify(initial), /test-key|api_key|base_url|key_env/i);
	for (const changes of [openai, gemini, meta, deepgram, { chat_provider:'custom' }, { voice_name:'Kore' }]) {
		const payload = { changes, revision: 0 };
		assert.equal((await call('POST', path, payload, headers)).status, 400);
		assert.equal((await call('POST', path + '/playground', {
			...payload, mode:'draft', channel:'web', scenario:'normal', messages,
		}, headers)).status, 400);
	}
	assert.equal(provider.calls.length, 0);
	assert.equal((await call('GET', path, undefined, headers)).json.revision, 0);
});

test('draft, publish and restore route chat and voice independently to the right provider and key', async () => {
	const fake = fakeProvider();
	const auth: string[] = [];
	const post: typeof fake.post = async (url, h, body) => {
		auth.push(h.Authorization ?? h['x-goog-api-key']);
		return fake.post(url, h, body);
	};
	const site = { ...SITE, ai: { ...SITE.ai, api_key_env: 'SITE_KEY' } };
	const { call, db } = await testApp({ sites:[site], env: { ...env, ...keys, SITE_KEY: 'test-site' }, post });
	const initial = (await call('GET', path, undefined, headers)).json;
	const save = (changes: object, revision = 0) => call('POST', path, { changes, revision }, headers);
	const origin = { Origin: SITE.origins[0] };
	for (const changes of [{ chat_provider:'openai' }, { ...openai, model: gemini.model },
		{ ...deepgram, voice_name: 'marin' }, { voice_provider:'openai' }, { base_url:'https://example.com' },
		{ chat_provider:'__proto__' }, { api_key_env:'SITE_KEY' }]) assert.equal((await save(changes)).status, 400);
	for (const changes of [openai, gemini, meta]) {
		const preview = await call('POST', path + '/playground', {
			changes, revision: 0, mode:'draft', channel:'web', scenario:'normal', messages,
		}, headers);
		assert.equal(preview.json.model, changes.model);
		assert.equal(fake.calls.at(-1)?.url, changes === openai ? 'https://api.openai.com/v1/chat/completions'
			: changes === meta ? 'https://api.meta.ai/v1/chat/completions' : 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
		assert.equal(auth.at(-1), 'Bearer test-' + changes.chat_provider);
	}
	await call('POST', '/v1/chat', { messages }, origin);
	assert.equal(auth.at(-1), 'Bearer test-site');
	assert.equal((await save(openai)).status, 200);
	await call('POST', '/v1/chat', { messages }, origin);
	assert.equal(auth.at(-1), 'Bearer test-openai');
	assert.equal((await call('POST', '/v1/voice/session', {}, origin)).json.provider, 'xai');
	assert.equal(auth.at(-1), 'Bearer test-site');
	const voice = { voice_provider:'openai', voice_model:'gpt-realtime-1.5', voice_name:'cedar' };
	const updated = await save({ ...gemini, ...voice }, 1);
	assert.equal(updated.json.voiceProvider, 'openai');
	assert.doesNotMatch(JSON.stringify(updated.json), /test-site|test-openai|test-gemini|SITE_KEY/);
	await call('POST', '/v1/chat', { messages }, origin);
	assert.equal(auth.at(-1), 'Bearer test-gemini');
	assert.equal((await call('POST', '/v1/voice/session', {}, origin)).json.provider, 'openai');
	assert.equal(auth.at(-1), 'Bearer test-openai');
	assert.match(JSON.stringify(fake.calls.at(-1)?.json), /cedar/);
	assert.equal((await save(deepgram, 2)).json.voiceProvider, 'deepgram');
	assert.equal((await save(initial.defaults as object, 3)).status, 200);
	assert.deepEqual((await db.all('SELECT changes FROM doorman_settings'))[0].changes, {});
});

test('custom endpoints and explicit model lists stay deployment controlled, including empty lists', () => {
	const site = { ...SITE, ai: { ...SITE.ai, base_url: 'https://example.test/v1', models:['own-model'], voice_models:[] } };
	assert.equal(selection(site, keys, openai).invalidChat, 'chat_provider');
	assert.equal(selection(site, keys, deepgram).invalidVoice, 'voice_provider');
	assert.equal(selection(site, keys, { chat_provider:'custom', model:'own-model' }).invalidChat, '');
	const result = structuredClone(SITE);
	applyProviders(result, SITE, keys, deepgram);
	assert.equal(result.deepgram.listen_model, deepgram.voice_model);
	assert.equal(result.deepgram.voice, deepgram.voice_name);
	assert.equal(SITE.voice_provider, 'xai');
});


test('a failed draft report can only retry with its original provider and models', async () => {
	const item = { status:'partial', reply:2, finding:'Trial', suggestion:'Clarify length' };
	const responses = ['Can I try?', 'Yes', 'How long?', 'Seven days', 'bad report',
		JSON.stringify({ summary:'I need more.', answer:item, confidence:item, nextStep:item })];
	const calls: string[] = [];
	const post: ReturnType<typeof fakeProvider>['post'] = async (url, h, body) => {
		calls.push(url);
		return fakeProvider(responses.shift()).post(url, h, body);
	};
	const { call, jobs } = await testApp({ env: { ...env, ...keys }, post });
	const action = (data: object) => call('POST', path + '/agent-test', {
		revision: 0, changes: {}, mode: 'published', ...data,
	}, headers);
	const draft = { mode:'draft', changes:openai, shopperModel:'gpt-5.4-mini' };
	const { id } = (await action({ ...draft, action:'shopper', goal:'Find a trial', profile:'skeptic' })).json;
	await Promise.all(jobs);
	assert.equal((await action({ id, action:'status' })).json.reason, 'report');
	assert.equal((await action({ id, action:'review', shopperModel:SITE.ai.model })).status, 400);
	assert.equal((await action({ ...draft, id, action:'review', changes: { ...openai, model: 'gpt-6.2-sol' } })).status, 400);
	assert.equal(calls.length, 5);
	assert.equal((await action({ ...draft, id, action:'review' })).status, 200);
	await Promise.all(jobs);
	assert.equal((await action({ id, action:'status' })).json.state, 'answered');
	assert.equal(calls.length, 6);
	assert.ok(calls.every(url => url === 'https://api.openai.com/v1/chat/completions'));
});
