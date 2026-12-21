import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testApp, SITE } from './helpers.ts';
import { chatTransport, CLAUDE_BASE } from '../src/claude.ts';
import { sharedFollowUp } from '../src/shopper.ts';
import { meter } from '../src/cost.ts';
import { sitesFromEnv } from '../src/sites.ts';
import type { postJson } from '../src/http.ts';

const auth = { Authorization: 'Bearer ' + 'private-console-'.repeat(3) };
const env = {
	DOORMAN_CONTROL_KEY: auth.Authorization.slice(7),
	DOORMAN_CONTROL_HOSTS: SITE.domain,
	ANTHROPIC_API_KEY: 'claude-only',
};
const path = '/v1/console/compare';
const models = [
	{ provider: 'xai', model: 'grok-4.7', ref: '' },
	{ provider: 'anthropic', model: 'claude-haiku-5-5', ref: '' },
];
const start = {
	action: 'start',
	models,
	revision: 0,
	changes: { instructions: 'Draft site prompt' },
	mode: 'draft',
	profile: 'budget',
	goal: 'How much?',
	shopperModel: 'grok-4.3',
};
const finding = { reply: 1, finding: 'Specific', suggestion: 'Keep it', status: 'clear' };
const review = JSON.stringify({
	summary: 'I can decide.',
	answer: finding,
	confidence: { ...finding, status: 'partial' },
	nextStep: { ...finding, status: 'missing' },
});
const response = (json: object) => ({ status: 200, headers: new Headers(), body: JSON.stringify(json) });
const native = (text: string) =>
	response({
		content: [{ type: 'text', text }],
		stop_reason: 'end_turn',
		usage: { input_tokens: 1000, output_tokens: 100 },
	});
async function fixture(fail = false, failReview = false) {
	const seen: { url: string; key: string; body: any }[] = [];
	const post: typeof postJson = async (url, h, raw, timeout) => {
		const body = raw as any;
		seen.push({ url, key: h['x-api-key'] ?? h.Authorization, body });
		if (url === CLAUDE_BASE + '/messages') return fail ? null : native('Claude reply');
		let content = 'Grok reply';
		if (body.model === 'grok-4.3') {
			const { transcript, passages } = JSON.parse(body.messages[1].content);
			const n = transcript.length;
			if (n === 4 && failReview && transcript[1].text === 'Claude reply' && timeout === 90000) return null;
			content = n === 4 ? review : n === 0 ? 'What is free?' : 'What are my costs?';
			if (n === 4 && passages?.length) {
				const report = JSON.parse(review);
				for (const topic of ['answer', 'confidence', 'nextStep']) {
					report[topic].source = 1;
					report[topic].quote = transcript[1].text;
				}
				content = JSON.stringify(report);
			}
		}
		return response({
			choices: [{ message: { content } }],
			usage: {
				prompt_tokens: 100,
				prompt_tokens_details: { cached_tokens: 40 },
				completion_tokens: 10,
				total_tokens: 115,
			},
		});
	};
	const { call, jobs, db } = await testApp({ env, post });
	const run = (input: object) => call('POST', path, { revision: 0, mode: 'published', changes: {}, ...input }, auth);
	return { call, run, jobs, seen, db };
}
test('one shared mission, isolated conversations, blind reviews and usage including reasoning and cache', async () => {
	const { call, run, jobs, seen } = await fixture();
	const before = await call('GET', '/v1/console', undefined, auth);
	const res = await run(start);
	assert.equal(res.status, 200);
	await Promise.all(jobs);
	const { json, headers } = await run({ id: res.json.id, action: 'status' });
	assert.match(String(headers.get('cache-control')), /no-store/);
	assert.equal(json.state, 'complete');
	assert.equal(seen.length, 8);
	const rows = json.rows as any[];
	for (const row of rows) {
		assert.equal(row.score, 3);
		assert.equal(row.replies.length, 2);
		assert.ok(row.replies.every((r: any) => r.ms >= 0));
		assert.equal(row.usage.requests, 2);
		assert.equal(row.review.requests, 1);
	}
	assert.equal(rows[0].usage.usd, (2 * (60 * 2 + 40 * 0.5 + 15 * 6)) / 1e6);
	assert.equal(rows[1].usage.usd, 0.0003);
	for (const { body, key } of seen.filter((e) => e.body.model !== 'grok-4.3')) {
		const claude = body.model === 'claude-haiku-5-5';
		assert.equal(key, claude ? 'claude-only' : 'Bearer test-key');
		const transcript = JSON.stringify(body);
		assert.match(transcript, /Draft site prompt/);
		assert.match(transcript, /What is free/);
		assert.doesNotMatch(transcript, claude ? /Grok reply/ : /Claude reply/);
	}
	assert.equal(
		seen.filter((e) => e.body.model !== 'grok-4.3' && JSON.stringify(e.body).includes('What are my costs?')).length,
		2
	);
	for (const { body } of seen.filter((e) => e.body.model === 'grok-4.3'))
		assert.doesNotMatch(JSON.stringify(body), /Draft site prompt|claude-haiku|grok-4.7/);
	assert.doesNotMatch(JSON.stringify(json), /test-key|claude-only|Draft site prompt/);
	assert.deepEqual((await call('GET', '/v1/console', undefined, auth)).json, before.json);
});
test('both reviewers see identical site passages and must quote their own model’s actual reply', async () => {
	const { run, jobs, seen, db } = await fixture();
	const link = new URL('/costs', SITE.website).href;
	await db.run('INSERT INTO pages (site,url,title,body,fetched_at) VALUES (?,?,?,?,?)', [
		SITE.id, link, 'Costs', 'The service is free. Hosting and other costs vary with usage. Check your plan for details.', 1,
	]);
	const res = await run(start);
	await Promise.all(jobs);
	const { json } = await run({ id: res.json.id, action: 'status' });
	const reviews = seen.filter(e => e.body.model === 'grok-4.3')
		.map(e => JSON.parse(e.body.messages[1].content)).filter(e => e.transcript.length === 4);
	assert.equal(reviews.length, 2);
	assert.deepEqual(reviews[0].passages, reviews[1].passages);
	assert.notEqual(reviews[0].transcript[1].text, reviews[1].transcript[1].text);
	for (const row of json.rows as any[]) {
		assert.equal(row.stage, 'done');
		assert.equal(row.report.findings[0].source.url, link);
		assert.equal(row.score, 3);
	}
});
test('comparison rejects duplicates, unconfigured keys, stale settings and untrusted models before spending', async () => {
	const { call, run, seen } = await fixture();
	assert.equal((await call('POST', path, start)).status, 404);
	assert.equal((await run({ ...start, revision: 2 })).status, 409);
	for (const extra of [
		{ models: models.slice(0, 1) },
		{ models: [...models, models[0]] },
		{ models: [models[0], { ...models[1], ref: 'another-site' }] },
		{ models: [models[0], { ...models[1], model: 'other' }] },
		{ shopperModel: 'claude-haiku-5-5' },
		{ mode: 'published' },
		{ profile: 'invalid' },
	]) {
		assert.equal((await run({ ...start, ...extra })).status, 400);
	}
	assert.equal(seen.length, 0);
});
test('one unavailable model preserves the other result and never scores a fallback', async () => {
	const { run, jobs, seen } = await fixture(true);
	const {
		json: { id },
	} = await run({ ...start, profile: 'comparing' });
	await Promise.all(jobs);
	const rows = (await run({ id, action: 'status' })).json.rows as any[];
	assert.equal(rows[0].stage, 'done');
	assert.equal(rows[1].stage, 'answer_failed');
	assert.equal(rows[1].score, undefined);
	const prompts = seen.filter(e => e.body.model === start.shopperModel).map(e => e.body.messages[0].content);
	assert.match(prompts[0], /what each includes and costs/);
	assert.match(prompts[1], /first action or requirement/);
	assert.doesNotMatch(prompts[2], /first action or requirement/);
});
test('a long review that still fails keeps the measured replies without a score or an automatic paid retry', async () => {
	const { run, jobs, seen } = await fixture(false, true);
	const { json: { id } } = await run(start);
	await Promise.all(jobs);
	const rows = (await run({ id, action: 'status' })).json.rows as any[];
	assert.equal(seen.length, 8);
	assert.equal(rows[0].stage, 'done');
	assert.equal(rows[1].stage, 'review_failed');
	assert.equal(rows[1].score, undefined);
	assert.equal(rows[1].replies.length, 2);
	assert.equal(rows[1].usage.usd, 0.0003);
	assert.equal(rows[1].review, undefined);
});
test('only remove a repeated opening question when it precedes a standalone follow-up', () => {
	const first = 'What are the trade-offs between joining your database and becoming a paying client, including what each includes and costs';
	const next = 'What first requirement starts each option?';
	assert.equal(sharedFollowUp(first + ', and how do I start?', first + '? ' + next), next);
	assert.equal(sharedFollowUp(first + '?', next), next);
	assert.equal(sharedFollowUp(first + '?', first + '?'), first + '?');
	assert.equal(sharedFollowUp(first, 'Is it free? How do I get started?'), 'Is it free? How do I get started?');
});
test('a cancelled comparison does not start later steps', async () => {
	const { run, jobs, seen } = await fixture();
	const {
		json: { id },
	} = await run(start);
	await run({ id, action: 'cancel' });
	await Promise.all(jobs);
	assert.equal((await run({ id, action: 'status' })).json.state, 'cancelled');
	assert.ok(seen.length < 8);
});
test('native Claude sends system, tools and results, strips hidden blocks and does not leak the bearer header', async () => {
	const [site] = sitesFromEnv(
		JSON.stringify([
			{ id: 'test', domain: 'test.com', website: 'https://test.com', name: 'Test', ai: { base_url: CLAUDE_BASE } },
		])
	);
	assert.equal(site.ai.api_key_env, 'ANTHROPIC_API_KEY');
	assert.equal(site.ai.model, 'claude-haiku-5-5');
	const post = chatTransport(async (url, h, raw) => {
		assert.equal(url, CLAUDE_BASE + '/messages');
		assert.equal(h.Authorization, undefined);
		assert.equal(h['x-api-key'], 'test');
		const data = raw as any;
		assert.equal(data.system, 'instructions');
		assert.equal(data.tools[0].input_schema.type, 'object');
		assert.equal(data.messages[2].content[0].tool_use_id, 'id');
		assert.deepEqual(data.messages[1].content[0].input, { name: 'item' });
		return response({
			stop_reason: 'tool_use',
			content: [
				{ type: 'thinking', thinking: 'private' },
				{ type: 'tool_use', id: 'new', name: 'find', input: {} },
			],
		});
	});
	const result = await post(
		CLAUDE_BASE + '/chat/completions',
		{ Authorization: 'Bearer test' },
		{
			model: site.ai.model,
			tools: [{ function: { name: 'find', parameters: { type: 'object' } } }],
			messages: [
				{ role: 'system', content: 'instructions' },
				{ role: 'user', content: 'hi' },
				{ role: 'assistant', tool_calls: [{ id: 'id', function: { name: 'find', arguments: '{"name":"item"}' } }] },
				{ role: 'tool', tool_call_id: 'id', content: 'ok' },
			],
		}
	);
	// The thinking is carried only for the next request; it is never part of the reply text.
	assert.equal(JSON.parse(result!.body).choices[0].message.content, '');
	assert.equal(JSON.parse(result!.body).choices[0].message.tool_calls[0].id, 'new');
});
test('native Claude keeps its own turn with the tool results, late pages, cache control and a switched-off last round', async () => {
	const blocks = [
		{ type: 'thinking', thinking: 'private', signature: 'sig' },
		{ type: 'tool_use', id: 'one', name: 'find', input: {} },
	];
	let sent: any;
	const post = chatTransport(async (_url, _h, raw) => {
		sent = raw;
		return response({ stop_reason: 'tool_use', content: blocks });
	});
	const call = (model: string, messages: object[], extra: object = {}) =>
		post(CLAUDE_BASE + '/chat/completions', { Authorization: 'Bearer test' }, { model, messages, ...extra } as any);
	const first = await call('claude-haiku-5-5', [{ role: 'user', content: 'hi' }], {
		tools: [{ function: { name: 'find', description: '', parameters: { type: 'object' } } }],
	});
	const message = JSON.parse(first!.body).choices[0].message;
	assert.deepEqual(JSON.parse(message.anthropic_content), blocks);

	const history = [
		{ role: 'assistant', content: 'stray' },
		{ role: 'system', content: 'instructions' },
		{ role: 'user', content: 'hi' },
		{ role: 'system', content: 'late pages' },
		{ role: 'assistant', content: null, tool_calls: [{ id: 'one', function: { name: 'find', arguments: 'nope' } }], anthropic_content: message.anthropic_content },
		{ role: 'tool', tool_call_id: 'one', content: 'ok' },
		{ role: 'assistant', content: '' },
	];
	const tools = [{ function: { name: 'find', description: '', parameters: { type: 'object' } } }];
	await call('claude-haiku-5-5', history, { tools, tool_choice: 'none' });
	assert.equal(sent.system, 'instructions');
	assert.deepEqual(sent.cache_control, { type: 'ephemeral' });
	assert.deepEqual(sent.tool_choice, { type: 'none' });
	assert.deepEqual(
		sent.messages.map((m: any) => m.role),
		['user', 'system', 'assistant', 'user']
	);
	assert.equal(sent.messages[1].content, 'late pages');
	assert.deepEqual(sent.messages[2].content, blocks);

	// Turns that do not match the calls kept for them are rebuilt without the saved blocks; other models fold late system text in.
	history[4].tool_calls![0].id = 'other';
	await call('claude-other', history);
	assert.equal(sent.system, 'instructions\n\nlate pages');
	assert.equal(sent.tool_choice, undefined);
	assert.deepEqual(sent.messages[1].content, [{ type: 'tool_use', id: 'other', name: 'find', input: {} }]);
});
test('incomplete usage or custom rates do not become free answers', async () => {
	for (const [provider, usage] of [
		['xai', {}],
		['custom', { prompt_tokens: 1, completion_tokens: 1 }],
	] as const) {
		const m = meter(provider, 'grok-4.7', async () => response({ usage }));
		await m.post('url', {}, {});
		assert.equal(m.usage.usd, null);
	}
});

test('a tested and saved site Claude key works for draft, comparison and published chat only', async () => {
	const seen: string[] = [];
	const { call, jobs } = await testApp({
		env: { ...env, ANTHROPIC_API_KEY: undefined, DOORMAN_PUBLISH: 'enabled', DOORMAN_KEYS_MASTER: 'a'.repeat(64) },
		post: async (url: string, h: Record<string, string>, data: any) => {
			if (url === CLAUDE_BASE + '/messages') {
				seen.push(h['x-api-key']);
				return native('OK');
			}
			assert.equal(h.Authorization, 'Bearer test-key');
			const content =
				data.model === 'grok-4.3'
					? ['First?', 'Second?', null, null, review][JSON.parse(data.messages[1].content).transcript.length]
					: 'Answer';
			return response({ choices: [{ message: { content } }] });
		},
	});
	const candidate = {
		revision: 0,
		provider: 'anthropic',
		model: 'claude-haiku-5-5',
		channel: 'chat',
		value: 'claude-test-secret',
		ref: '',
	};
	const key = '/v1/console/keys';
	assert.equal((await call('POST', key, { ...candidate, action: 'test', channel: 'voice' }, auth)).status, 400);
	const test = await call('POST', key, { ...candidate, action: 'test' }, auth);
	assert.equal(test.json.result, 'connected');
	const saved = await call(
		'POST',
		key,
		{ ...candidate, action: 'save', proof: test.json.proof, until: test.json.until },
		auth
	);
	assert.equal(saved.json.result, 'saved');
	const changes = { chat_provider: 'anthropic', model: candidate.model, chat_key: saved.json.id };
	const messages = [{ role: 'user', content: 'Hi' }];
	const preview = await call(
		'POST',
		'/v1/console/playground',
		{ changes, revision: 0, mode: 'draft', messages, scenario: 'normal', channel: 'agent' },
		auth
	);
	assert.equal(preview.json.answer, 'OK');
	const compare = await call(
		'POST',
		path,
		{ ...start, models: [models[0], { ...models[1], ref: saved.json.id }] },
		auth
	);
	await Promise.all(jobs);
	const state = await call(
		'POST',
		path,
		{ id: compare.json.id, revision: 0, mode: 'published', changes: {}, action: 'status' },
		auth
	);
	assert.equal((state.json.rows as any[])[1].stage, 'done');
	assert.doesNotMatch(JSON.stringify(state.json), /claude-test-secret/);
	assert.equal((await call('POST', '/v1/console', { revision: 0, changes }, auth)).status, 200);
	await call('POST', '/v1/chat', { messages }, { Origin: SITE.origins[0] });
	assert.deepEqual(seen, Array(5).fill(candidate.value));
});
