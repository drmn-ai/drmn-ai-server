import { test } from 'node:test';
import assert from 'node:assert/strict';
import { insecureUrl, SITES, siteForHost, sitesFromEnv } from '../src/sites.ts';

const MINIMAL = { id: 'acme', domain: 'agent.acme.test', website: 'https://www.acme.test/', name: 'Acme' };

test('without DOORMAN_SITES the example site is served', () => {
	for (const raw of [undefined, '', '   ']) {
		const sites = sitesFromEnv(raw);
		assert.equal(sites.length, 1);
		assert.equal(sites[0].id, 'example');
		assert.equal(sites[0].domain, 'agent.example.com');
	}
	assert.equal(SITES[0].id, 'example', 'the test run sets no DOORMAN_SITES');
});

test('a site needs only id, domain, website and name; the rest takes the defaults', () => {
	const [site] = sitesFromEnv(JSON.stringify([MINIMAL]));
	assert.equal(site.id, 'acme');
	assert.deepEqual(site.origins, ['https://www.acme.test']);
	assert.equal(site.description, 'Questions about Acme. It gives information only and cannot book, sign up, or change anything.');
	assert.equal(site.instructions, '');
	assert.equal(site.chat && site.voice && site.agents, true);
	assert.equal(site.leads.enabled, true);
	assert.equal(site.leads.owner_email, '');
	assert.equal(site.leads.webhook_url, '');
	assert.equal(site.voice_provider, 'xai');
	assert.equal(site.deepgram.voice, 'aura-2-thalia-en');
	assert.equal(site.deepgram.listen_model, 'nova-3');
	assert.equal(site.deepgram.think_provider, 'open_ai');
	assert.equal(site.deepgram.think_model, 'gpt-4o-mini');
	assert.equal(site.deepgram.endpoint, 'wss://agent.deepgram.com/v1/agent/converse');
	assert.equal(site.ai.model, 'grok-4.7');
	assert.equal(site.ai.api_key_env, 'XAI_API_KEY');
	assert.equal(site.limits.daily_replies, 500);
	assert.equal(site.text.title, 'Acme assistant');
	assert.equal(site.text.greeting, 'Hi! Ask me anything about Acme.');
	assert.equal('logo_uri' in site, false);
});

test('one object alone works, and nested groups change only the fields they set', () => {
	const [site] = sitesFromEnv(JSON.stringify({
		...MINIMAL,
		domain: 'Agent.Acme.Test',
		origins: ['https://www.acme.test', 'https://acme.test'],
		instructions: 'Speak about Acme in the third person.',
		voice: false,
		ai: { voice_name: 'ara' },
		limits: { daily_replies: 200 },
		text: { greeting: 'Hello from Acme!' },
	}));
	assert.equal(site.domain, 'agent.acme.test', 'hosts are matched in lower case');
	assert.deepEqual(site.origins, ['https://www.acme.test', 'https://acme.test']);
	assert.equal(site.instructions, 'Speak about Acme in the third person.');
	assert.equal(site.voice, false);
	assert.equal(site.ai.voice_name, 'ara');
	assert.equal(site.ai.model, 'grok-4.7');
	assert.equal(site.limits.daily_replies, 200);
	assert.equal(site.limits.daily_voice, 40);
	assert.equal(site.text.greeting, 'Hello from Acme!');
	assert.equal(site.text.title, 'Acme assistant');
	assert.equal(siteForHost([site], 'AGENT.acme.test')?.id, 'acme');
});

test('several sites are kept apart', () => {
	const sites = sitesFromEnv(JSON.stringify([MINIMAL, { ...MINIMAL, id: 'other', domain: 'agent.other.test', name: 'Other' }]));
	assert.deepEqual(sites.map((s) => s.id), ['acme', 'other']);
	assert.equal(siteForHost(sites, 'agent.other.test')?.name, 'Other');
});

test('a mistake throws and names the site and the field', () => {
	const cases: [unknown, RegExp][] = [
		['{not json', /not valid JSON/],
		[[], /lists no sites/],
		[['acme'], /site 1 is not an object/],
		[[{ ...MINIMAL, id: undefined }], /site 1: id is required/],
		[[{ ...MINIMAL, id: 'Acme Co' }], /site "Acme Co": id may only use/],
		[[{ ...MINIMAL, name: undefined }], /site "acme": name is required/],
		[[{ ...MINIMAL, domain: 'https://agent.acme.test/' }], /domain must be a host name/],
		[[{ ...MINIMAL, website: 'www.acme.test' }], /website must be a full address/],
		[[{ ...MINIMAL, origins: ['https://www.acme.test/'] }], /origins has "https:\/\/www.acme.test\/"/],
		[[{ ...MINIMAL, origins: 'https://www.acme.test' }], /origins must be a list/],
		[[{ ...MINIMAL, voice: 'yes' }], /voice must be true or false/],
		[[{ ...MINIMAL, voice_provider: 'grok' }], /voice_provider must be xai, openai, gemini, deepgram or vapi/],
		[[{ ...MINIMAL, voice_provider: 'openai', ai: { voice_key_env: 'my key' } }], /ai.voice_key_env must be an environment variable name/],
		[[{ ...MINIMAL, voice_provider: 'deepgram', deepgram: 'aura' }], /deepgram must be an object/],
		[[{ ...MINIMAL, voice_provider: 'deepgram', deepgram: { endpoint: 'https://api.eu.deepgram.com/v1/agent/converse' } }], /deepgram.endpoint must start with wss:\/\//],
		[[{ ...MINIMAL, voice_provider: 'deepgram', deepgram: { think_provider: 'aws_bedrock' } }], /deepgram.think_provider must be one of/],
		[[{ ...MINIMAL, voice_provider: 'deepgram', deepgram: { voice: '' } }], /deepgram.voice must be a single line/],
		[[{ ...MINIMAL, leads: 'yes' }], /leads must be an object/],
		[[{ ...MINIMAL, leads: { enabled: 'yes' } }], /leads.enabled must be true or false/],
		[[{ ...MINIMAL, leads: { owner_email: 'not-an-email' } }], /leads.owner_email must be an email address/],
		[[{ ...MINIMAL, leads: { owner_email: 'owner@acme.test\nBcc: evil@evil.test' } }], /leads.owner_email must be an email address/],
		[[{ ...MINIMAL, leads: { webhook_url: 'http://hooks.acme.test/lead' } }], /leads.webhook_url must start with https:\/\//],
		[[{ ...MINIMAL, leads: { webhook_url: 'https://user:pass@hooks.acme.test/lead' } }], /must not include a username or password/],
		[[{ ...MINIMAL, leads: { webhook_url: 'https://127.0.0.1/lead' } }], /must be a public https:\/\/ address/],
		[[{ ...MINIMAL, leads: { webhook_secret_env: 'the secret itself' } }], /webhook_secret_env must be an environment variable name/],
		[[{ ...MINIMAL, limits: { daily_replies: 0 } }], /limits.daily_replies must be a whole number/],
		[[{ ...MINIMAL, ai: 'grok' }], /ai must be an object/],
		[[{ ...MINIMAL, color: 'navy' }], /color must be a hex color/],
		[[MINIMAL, { ...MINIMAL, domain: 'agent.two.test' }], /two sites have the id "acme"/],
		[[MINIMAL, { ...MINIMAL, id: 'two' }], /two sites have the domain "agent.acme.test"/],
	];
	for (const [value, error] of cases) {
		const raw = typeof value === 'string' ? value : JSON.stringify(value);
		assert.throws(() => sitesFromEnv(raw), error, raw);
	}
});

test('website, origins and ai.base_url need https unless a local run allows http', () => {
	const httpSite = { ...MINIMAL, website: 'http://www.acme.test/' };
	const httpOrigin = { ...MINIMAL, origins: ['https://www.acme.test', 'http://acme.test'] };
	const httpBase = { ...MINIMAL, ai: { base_url: 'http://ai.acme.test/v1' } };
	const ftpSite = { ...MINIMAL, website: 'ftp://www.acme.test/' };
	assert.throws(() => sitesFromEnv(JSON.stringify([httpSite]), false), /site "acme": website must start with https:\/\//);
	assert.throws(() => sitesFromEnv(JSON.stringify([httpOrigin]), false), /origins has "http:\/\/acme.test", which must start with https:\/\//);
	assert.throws(() => sitesFromEnv(JSON.stringify([httpBase]), false), /ai.base_url must start with https:\/\//);
	assert.throws(() => sitesFromEnv(JSON.stringify([ftpSite]), true), /website must start with https:\/\/ or http:\/\//);

	const [site] = sitesFromEnv(JSON.stringify([{ ...httpSite, ai: { base_url: 'http://127.0.0.1:9999/v1' } }]), true);
	assert.deepEqual(site.origins, ['http://www.acme.test'], 'a local run may use http');
	assert.equal(site.ai.base_url, 'http://127.0.0.1:9999/v1');

	assert.equal(insecureUrl('https://api.x.ai/v1', false), null);
	assert.match(insecureUrl('http://127.0.0.1:9999/v1', false) ?? '', /DOORMAN_ALLOW_PRIVATE=1/);
	assert.equal(insecureUrl('http://127.0.0.1:9999/v1', true), null);
	assert.match(insecureUrl('not a url', true) ?? '', /full address/);
});

test('about and skip_pages are optional text and a list of text', () => {
	const [plain] = sitesFromEnv(JSON.stringify([MINIMAL]));
	assert.equal(plain.about, '');
	assert.deepEqual(plain.skip_pages, []);
	const [site] = sitesFromEnv(JSON.stringify([{ ...MINIMAL, about: 'Open daily.', skip_pages: ['/old/'] }]));
	assert.equal(site.about, 'Open daily.');
	assert.deepEqual(site.skip_pages, ['/old/']);
	assert.throws(() => sitesFromEnv(JSON.stringify([{ ...MINIMAL, skip_pages: '/old/' }])), /skip_pages must be a list of text/);
});

test('main_domain is optional, lowercased, a bare host, and not the agent host', () => {
	const base = { id: 'acme', domain: 'agent.acme.com', website: 'https://www.acme.com/', name: 'Acme' };
	assert.equal(sitesFromEnv(JSON.stringify(base))[0].main_domain, '');
	assert.equal(sitesFromEnv(JSON.stringify({ ...base, main_domain: 'WWW.Acme.com' }))[0].main_domain, 'www.acme.com');
	assert.throws(() => sitesFromEnv(JSON.stringify({ ...base, main_domain: 'https://www.acme.com/' })), /site "acme": main_domain must be a host name/);
	assert.throws(() => sitesFromEnv(JSON.stringify({ ...base, main_domain: 'agent.acme.com' })), /site "acme": main_domain must differ from domain/);
});

test('position is optional, one of the five places, and empty leaves it to DOORMAN_POSITION', () => {
	assert.equal(sitesFromEnv(JSON.stringify([MINIMAL]))[0].position, '');
	assert.equal(sitesFromEnv(JSON.stringify([{ ...MINIMAL, position: ' Bottom-Right ' }]))[0].position, 'bottom-right');
	assert.throws(() => sitesFromEnv(JSON.stringify([{ ...MINIMAL, position: 'top-left' }])), /site "acme": position must be one of bottom-right, bottom-left/);
	assert.throws(() => sitesFromEnv(JSON.stringify([{ ...MINIMAL, position: 3 }])), /site "acme": position must be text/);
});

test('the invite is off unless enabled, and has a line and a delay', () => {
	const [plain] = sitesFromEnv(JSON.stringify([MINIMAL]));
	assert.deepEqual(plain.invite, { enabled: false, text: 'Hi! Questions about Acme? I can help.', delay: 5 });
	const [on] = sitesFromEnv(JSON.stringify([{ ...MINIMAL, invite: { enabled: true, text: '  Looking for\n something? ', delay: 4.5 } }]));
	assert.deepEqual(on.invite, { enabled: true, text: 'Looking for something?', delay: 4.5 });
	assert.equal(sitesFromEnv(JSON.stringify([{ ...MINIMAL, invite: { enabled: true, delay: 0 } }]))[0].invite.delay, 0);
	assert.equal(sitesFromEnv(JSON.stringify([{ ...MINIMAL, invite: { text: '😀'.repeat(160) } }]))[0].invite.text, '😀'.repeat(160), '160 characters, counted as characters, are allowed');
	for (const [invite, why] of [
		['yes', /invite must be an object/],
		[{ enabled: 'yes' }, /invite\.enabled must be true or false/],
		[{ text: 'x'.repeat(161) }, /invite\.text must be at most 160 characters/],
		[{ delay: 121 }, /invite\.delay must be a number of seconds from 0 to 120/],
		[{ delay: -1 }, /invite\.delay must be a number/],
		[{ delay: '5' }, /invite\.delay must be a number/],
	] as const) {
		assert.throws(() => sitesFromEnv(JSON.stringify([{ ...MINIMAL, invite }])), why, JSON.stringify(invite));
	}
});

test('deployment can configure its own console model lists', () => {
	const ai = { models: ['provider/small-v2', 'large'], voice_models: [] };
	const site = sitesFromEnv(JSON.stringify({ ...MINIMAL, ai }))[0];
	assert.deepEqual(site.ai.models, ai.models);
	assert.deepEqual(site.ai.voice_models, []);
	for (const models of ['invalid', ['not a model'], [42]]) {
		assert.throws(() => sitesFromEnv(JSON.stringify({ ...MINIMAL, ai: { models } })), /ai.models/);
	}
});

test('the served domain moves only the first site, for the server and npm run maintain alike', async () => {
	const { withServedDomain, SITES: all } = await import('../src/sites.ts');
	const two = [all[0], { ...all[0], id: 'second', domain: 'second.example.test' }];
	assert.deepEqual(withServedDomain(two), two);
	const served = withServedDomain(two, 'localhost:8443');
	assert.equal(served[0].domain, 'localhost:8443');
	assert.ok(served[0].origins.includes('https://localhost:8443'));
	assert.equal(served[1], two[1]);
});
