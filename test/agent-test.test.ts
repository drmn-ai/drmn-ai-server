import { test } from 'node:test';
import assert from 'node:assert/strict';
import { purgeAgentTests } from '../src/agent-test.ts';
import { createApp } from '../src/app.ts';
import { freshDb, fakeProvider, SITE } from './helpers.ts';
import { readReport, shopperPrompt } from '../src/shopper.ts';
import { SiteKnowledge } from '../src/core/knowledge.ts';

async function fixture(answer?: string, runProvider?: ReturnType<typeof fakeProvider>['post']) {
	const { db, cache } = await freshDb();
	const other = { ...SITE, id: 'other', domain: 'agent.other.test' };
	// Exclude background indexing of an empty fixture site from the protocol trace.
	for (const site of [SITE, other]) await cache.incr('crawl_' + site.id, 600);
	const secret = 'x'.repeat(36);
	const provider = fakeProvider(answer);
	const urls: string[] = [];
	const jobs: Promise<void>[] = [];
	const serve = async (req: Request): Promise<Response> => {
		req.headers.set('host', new URL(req.url).host);
		return await app.fetch(req);
	};
	const app = createApp({
		db, cache, sites: [SITE, other],
		env: { DOORMAN_CONTROL_KEY: secret, DOORMAN_CONTROL_HOSTS: [SITE.domain, other.domain].join(','), XAI_API_KEY: 'test' },
		defer: job => { jobs.push(job()); }, post: runProvider ?? provider.post,
		agentFetch: async req => {
			urls.push(req.url);
			if (req.method === 'POST') assert.ok(req.headers.get('Poppy-Session'));
			return serve(req);
		},
		get: async url => {
			urls.push(url);
			const res = await serve(new Request(url));
			const body = await res.text();
			assert.doesNotMatch(body, /"d":/);
			return { status: res.status, headers: res.headers, body };
		},
	});
	const manage = async (action: string, id?: string, host = SITE.domain, extra = {}, key = secret) =>
		serve(new Request('https://' + SITE.domain + '/v1/console/agent-test?site=' + host, {
			method: 'POST', headers: { 'Content-Type': 'application/json', authorization: 'Bearer ' + key },
			body: JSON.stringify({ revision: 0, changes: {}, mode: 'published', action, id, ...extra }),
		}));
	const ask = (id: string, host = SITE.domain, question = 'How do I get started?', origin = 'https://' + host) =>
		serve(new Request('https://' + host + '/agent-test/ask', {
			method: 'POST', headers: { 'Content-Type': 'application/json', origin },
			body: JSON.stringify({ id, question }),
		}));
	return { db, provider, manage, ask, other, urls, serve, jobs };
}

test('a browser agent uses discovery, signed PAP and the published model once on either host', async () => {
	const { manage, ask, db, other, urls, provider, serve } = await fixture();
	for (const site of [SITE, other]) {
		const host = site.domain;
		const start = await (await manage('start', undefined, host)).json();
		assert.equal(start.state, 'waiting');
		const page = await serve(new Request('https://' + host + '/agent-test/ask#' + start.id));
		assert.equal(page.status, 200);
		assert.ok((await page.text()).includes('ask_doorman'));
		assert.equal((await ask(start.id, host === SITE.domain ? other.domain : SITE.domain)).status, 410);
		assert.equal((await ask(start.id, host, 'hello', 'https://other.test')).status, 403);
		assert.equal((await ask(start.id, host, 'Validator test message. Please ignore.')).status, 400);
		assert.equal((await (await manage('status', start.id, host)).json()).state, 'waiting');
		const attempts = await Promise.all([ask(start.id, host), ask(start.id, host)]);
		assert.deepEqual(attempts.map(r => r.status).sort(), [200, 410]);
		const result = await attempts.find(r => r.ok)!.json();
		const run = await (await manage('status', start.id, host)).json();
		assert.equal(run.state, 'answered');
		assert.equal(run.via, 'browser');
		assert.equal(run.receipt, result.receipt);
		assert.match(result.receipt, /^[A-F0-9]{10}$/);
		assert.equal(run.answer, 'Here is what the site says.');
		assert.equal(run.answer, result.answer);
		assert.equal(run.question, 'How do I get started?');
		assert.equal((await ask(start.id, host)).status, 410);
		assert.deepEqual(urls.splice(0).map(u => new URL(u).pathname.split('/').pop()), ['poppy.json','conversations','client.json','jwks.json']);
		const rows = await db.all('SELECT site,client_name FROM conversations WHERE id=?', [run.conversation]);
		assert.deepEqual(rows[0], { site: 'playground:' + site.id, client_name: 'Doorman Playground bridge' });
	}
	assert.equal(provider.calls.length, 2);
	await purgeAgentTests(db);
	assert.equal((await db.all('SELECT id FROM conversations')).length, 2);
	await db.run("UPDATE conversations SET updated_at=0, site=? WHERE site=?", [other.id, 'playground:' + other.id]);
	await db.run("UPDATE conversations SET updated_at=0 WHERE site=?", ['playground:' + SITE.id]);
	await purgeAgentTests(db);
	assert.deepEqual((await db.all('SELECT site FROM conversations')).map(r => r.site), [other.id]);
	assert.equal((await db.all('SELECT seq FROM requests')).length, 1);
	assert.equal((await db.all('SELECT seq FROM events')).length, 2);
	assert.equal((await db.all("SELECT k FROM kv WHERE k LIKE 'lim_%_replies_%'")).length, 0);
	assert.equal((await db.all('SELECT site FROM doorman_settings')).length, 0);
});

test('test creation needs the owner backend, current revision, published settings, and an unused reference', async () => {
	const { manage, ask, db, provider, other } = await fixture();
	assert.equal((await manage('start', undefined, SITE.domain, {}, 'bad')).status, 404);
	assert.equal((await manage('start', undefined, SITE.domain, { mode: 'draft' })).status, 400);
	assert.equal((await manage('start', undefined, SITE.domain, { changes: { title: 'draft' } })).status, 400);
	assert.equal((await manage('start', undefined, SITE.domain, { revision: 3 })).status, 409);
	const { id } = await (await manage('start')).json();
	assert.equal((await (await manage('status', id, other.domain)).json()).state, 'expired');
	assert.equal((await (await manage('cancel', id)).json()).state, 'cancelled');
	assert.equal((await ask(id)).status, 410);
	const next = await (await manage('start')).json();
	await db.run("UPDATE kv SET expires=0 WHERE k LIKE 'agent-test:%'");
	assert.equal((await ask(next.id)).status, 410);
	assert.equal((await (await manage('status', next.id)).json()).state, 'expired');
	await db.run("INSERT INTO doorman_settings VALUES (?,1,'{\"agents\":false}',1)", [SITE.id]);
	assert.equal((await manage('start', undefined, SITE.domain, { revision: 1 })).status, 409);
	assert.equal(provider.calls.length, 0);
});

test('a fallback is not reported as an AI receipt', async () => {
	const { manage, ask } = await fixture(SITE.text.unavailable);
	const start = await (await manage('start')).json();
	assert.equal((await ask(start.id)).status, 502);
	const run = await (await manage('status', start.id)).json();
	assert.equal(run.state, 'failed');
	assert.equal(run.reason, 'answer');
	assert.equal(run.receipt, undefined);
});

test('the owner can relay a question for a read-only chat using the same one-use test, visibly marked', async () => {
	const { manage, ask, provider, jobs } = await fixture();
	const { id } = await (await manage('start')).json();
	const question = 'What options are available to my user?';
	assert.equal((await manage('relay', id, SITE.domain, { question }, 'wrong')).status, 404);
	assert.equal((await manage('relay', id, SITE.domain, { question: '' })).status, 400);
	const run = await (await manage('relay', id, SITE.domain, { question })).json();
	assert.equal(run.via, 'relay');
	await Promise.all(jobs);
	assert.equal((await ask(id)).status, 410);
	const done = await (await manage('relay', id, SITE.domain, { question: 'A second question?' })).json();
	assert.equal(done.via, 'relay');
	assert.equal(done.state, 'answered');
	assert.equal(done.question, question);
	assert.equal(provider.calls.length, 1);
});

test('a Dot share can be prepared during one click and can never replace an active or spent link', async () => {
	const { manage, ask, other, provider } = await fixture();
	const id = 'aZ-_'.repeat(8);
	assert.equal((await manage('invite', 'invalid')).status, 400);
	assert.equal((await manage('invite', id, SITE.domain, {}, 'wrong')).status, 404);
	const started = await (await manage('invite', id)).json();
	assert.equal(started.id, id);
	assert.equal((await manage('invite', id)).status, 409);
	assert.equal((await ask(id, other.domain)).status, 410);
	assert.equal((await ask(id)).status, 200);
	assert.equal((await manage('invite', id)).status, 409);
	assert.equal((await ask(id)).status, 410);
	assert.equal(provider.calls.length, 1);
});

test('one guest run shows live turns, follows up in the original signed thread and summarizes both replies', async () => {
	const responses = ['Can I use it?', 'Yes, a trial is free.', 'What does the free trial cover?', 'It covers one week.', 'Try the free week.'];
	const calls: string[] = [];
	let release!: () => void;
	let second!: () => void;
	const paused = new Promise<void>(resolve => { release = resolve; });
	const inProgress = new Promise<void>(resolve => { second = resolve; });
	const { manage, ask, other, urls, jobs, db } = await fixture(undefined, async (...args) => {
		const i = calls.length;
		calls.push(JSON.stringify(args[2]));
		if (i === 1) { second(); await paused; }
		return fakeProvider(responses[i]).post(...args);
	});
	const goal = 'Find me a free way to start';
	assert.equal((await manage('guest', undefined, SITE.domain, { goal, mode:'draft' })).status, 400);
	assert.equal((await manage('guest', undefined, SITE.domain, { goal:'' })).status, 400);
	assert.equal((await manage('guest', undefined, SITE.domain, { goal }, 'bad')).status, 404);
	const { id, state } = await (await manage('guest', undefined, SITE.domain, { goal })).json();
	assert.equal(state,'asking');
	await inProgress;
	const partial = await (await manage('status', id)).json();
	assert.equal(partial.next,'doorman');
	assert.equal(partial.turns[0].text,responses[0]);
	assert.equal((await ask(id)).status,410);
	assert.equal((await (await manage('status',id,other.domain)).json()).state,'expired');
	release();
	await Promise.all(jobs);
	const run = await (await manage('status', id)).json();
	assert.equal(run.state, 'answered', JSON.stringify(run));
	assert.equal(run.via, 'guest');
	assert.deepEqual(run.turns.map((t: {text:string})=>t.text),responses);
	assert.match(calls[0], /Find me a free way/);
	assert.doesNotMatch(calls[0], /XAI_API_KEY|test-key/);
	assert.match(calls[2], /a trial is free/);
	assert.match(calls[3], /Can I use it/);
	assert.match(calls[4], /It covers one week/);
	assert.equal(calls.length,5);
	assert.match(urls.at(-1)!, /conversations\/[^/]+\/messages\?wait=25/);
	assert.equal((await db.all("SELECT id FROM conversations WHERE site=?",['playground:' + SITE.id])).length,1);
	assert.equal((await db.all('SELECT site FROM doorman_settings')).length,0);
	assert.equal((await db.all("SELECT k FROM kv WHERE k LIKE 'lim_%_replies_%'")).length,0);
});

test('a stop during inference wins over the pending guest reply and prevents the next call', async () => {
	let release!: () => void, ready!: () => void;
	const waiting = new Promise<void>(resolve=>{release=resolve;});
	const started = new Promise<void>(resolve=>{ready=resolve;});
	const model = fakeProvider();
	const { manage, jobs } = await fixture(undefined, async (...args) => {
		ready();
		await waiting;
		return model.post(...args);
	});
	const { id } = await (await manage('guest',undefined,SITE.domain,{goal:'Try it'})).json();
	await started;
	assert.equal((await (await manage('cancel',id)).json()).state,'cancelled');
	release();
	await Promise.all(jobs);
	assert.equal((await (await manage('status',id)).json()).state,'cancelled');
	assert.equal(model.calls.length,1);
});

test('guest model failures never produce a manufactured transcript or receipt', async () => {
	const { manage, jobs } = await fixture(undefined,async()=>null);
	const { id } = await (await manage('guest',undefined,SITE.domain,{goal:'Try it'})).json();
	await Promise.all(jobs);
	const run = await (await manage('status',id)).json();
	assert.equal(run.state,'failed');
	assert.equal(run.reason,'guest');
	assert.deepEqual(run.turns,[]);
	assert.equal(run.receipt,undefined);
});

test('a live status read wakes on a changed turn and polling never spends another AI request', async () => {
	const { manage, jobs, provider } = await fixture();
	const { id } = await (await manage('start')).json();
	const waiting = manage('status',id,SITE.domain,{seen:'waiting//0'});
	await new Promise(resolve => setTimeout(resolve,100));
	await manage('relay',id,SITE.domain,{question:'What is available?'});
	await Promise.all(jobs);
	const result = await (await waiting).json();
	assert.equal(result.state,'answered');
	assert.equal(result.answer,'Here is what the site says.');
	assert.equal(provider.calls.length,1);
});

test('all shopper profiles use two real replies and a grounded report, isolated by host and mode', async () => {
	const item = { status:'clear', reply:1, finding:'Trial mentioned.', suggestion:'Keep the free option prominent.' };
	const report = JSON.stringify({ summary:'I would try it.', answer:item, confidence:item, nextStep:{ ...item, reply:2 } });
	const responses = ['What is free?', 'There is a trial.', 'How long is the trial?', 'One week.', report];
	const calls: { model: string; messages: object[] }[] = [];
	const { manage, ask, other, jobs, db, urls } = await fixture(undefined, async (...args) => {
		const i = calls.length;
		calls.push(args[2] as typeof calls[number]);
		return fakeProvider(responses[i % 5]).post(...args);
	});
	for (const [i, profile] of ['skeptic','budget','returning','comparing','comparing'].entries()) {
		const site = i % 2 ? other : SITE;
		const draft = i !== 3;
		const args = { profile, goal:'Find a trial', shopperModel:'grok-4.6', mode: draft ? 'draft' : 'published',
			changes: draft ? { model:'grok-4.3', instructions:'Private draft instructions' } : {} };
		const run = await (await manage('shopper',undefined,site.domain,args)).json();
		await Promise.all(jobs);
		const done = await (await manage('status',run.id,site.domain)).json();
		assert.equal(done.state, 'answered', JSON.stringify(done));
		assert.equal(done.audit.signed, !draft);
		assert.equal(Boolean(done.receipt), !draft);
		assert.equal(done.audit.profile,profile);
		assert.equal(done.report.findings.length,3);
		assert.equal(done.report.findings[2].reply,2);
		assert.equal(done.turns.at(-1).text,'I would try it.');
		assert.equal((await ask(run.id,site.domain)).status,410);
		const model = draft ? args.changes.model : site.ai.model;
		assert.deepEqual(calls.map(c=>c.model), ['grok-4.6',model,'grok-4.6',model,'grok-4.6']);
		assert.doesNotMatch(JSON.stringify([calls[0],calls[2],calls[4],done]),/Private draft instructions/);
		assert.match(JSON.stringify(calls[2]),/There is a trial/);
		assert.match(JSON.stringify(calls[4]),/One week/);
		assert.equal(urls.length > 0,!draft);
		calls.length = urls.length = 0;
	}
	assert.equal((await db.all("SELECT site FROM conversations WHERE site NOT LIKE 'playground:%'")).length,0);
	for (const table of ['doorman_settings','leads','doorman_daily'])
		assert.equal((await db.all('SELECT site FROM ' + table)).length,0);
});

test('only the reviewer receives the site’s public passages and only indexed text can become a citation', async () => {
	const excerpt = 'Only the matchmaker can access photos. Consent is required unless disclosure is required by law.';
	const url = new URL('/privacy', SITE.website).href;
	const calls: string[] = [];
	const { db, jobs, manage, other, urls } = await fixture(undefined, async (...args) => {
		const prompt = JSON.stringify(args[2]);
		calls.push(prompt);
		const item = { status:'clear', reply:1, finding:'Photo consent is explained.', suggestion:'Keep the privacy link.',
			source:1, quote:'Only the matchmaker.', url:'https://invented.example', excerpt:'fabrication' };
		const output = ['Who sees my photos?', 'Only the matchmaker. ' + url, 'Do I need to consent?', 'Yes, except as required by law.',
			JSON.stringify({ summary:'I would proceed.', answer:item, confidence:item, nextStep:{ ...item, source:null } })];
		return fakeProvider(output[calls.length - 1]).post(...args);
	});
	const insert = (id: string, link: string, body: string) => db.run(
		'INSERT INTO pages (site,url,title,body,fetched_at) VALUES (?,?,?,?,?)', [id, link, 'Privacy', body, 1]);
	await insert(SITE.id, url, 'Unrelated boilerplate. '.repeat(200) + '\n' + excerpt);
	await insert(other.id, url, 'Photos from another tenant.');
	await insert(SITE.id, 'https://outside.example/photos', 'Photos offsite.');
	const run = await (await manage('shopper',undefined,SITE.domain,{ goal:'Check photo consent', profile:'skeptic',
		mode:'draft', changes:{about:'Private configuration'} })).json();
	await Promise.all(jobs);
	const result = await (await manage('status',run.id)).json();
	assert.equal(result.state,'answered');
	assert.equal(calls.length,5);
	for (const i of [0,2]) assert.doesNotMatch(calls[i],/passages|Only the matchmaker can access/);
	assert.match(calls[4],/Only the matchmaker can access/);
	assert.doesNotMatch(calls[4],/another tenant|Photos offsite|Private configuration/);
	assert.equal(result.report.indexedPages,1);
	assert.deepEqual(result.report.findings[0].source,{ title:'Privacy', url, excerpt });
	assert.equal(result.report.findings[2].source,null);
	assert.deepEqual(urls,[]);
	const index = new SiteKnowledge(db, SITE.id, SITE.name, SITE.website, {about:'',skip_pages:['/privacy']});
	assert.deepEqual(await index.reviewPassages(['photos'],[]),[]);
});

test('review citations reject fabricated IDs, allow an empty index and leave offline profiles unchanged', () => {
	const item = { status:'partial', reply:2, quote:'No details.', finding:'Unclear.', suggestion:'Check.' };
	const replies: [string, string] = ['Trial available.', 'No details.'];
	const json = (source: unknown) => JSON.stringify({summary:'Unsure.',answer:{...item,source},confidence:{...item,source:null},nextStep:{...item,source:null}});
	const hits = [{title:'Terms', url:'https://example.test/terms', excerpt:'Terms apply.'}];
	assert.equal(readReport(json(1),hits,replies).indexedPages,1);
	for (const id of [0,-1,2,'1',1.1,{},undefined]) assert.throws(()=>readReport(json(id),hits,replies),/report/);
	assert.equal(readReport(json(null),[],replies).indexedPages,0);
	assert.throws(()=>readReport(json(1),[],replies),/report/);
	assert.doesNotMatch(shopperPrompt('skeptic',4),/indexed passages/);
});

test('indexed reviews must quote the correct reply without inventing a deletion promise', () => {
	const replies: [string, string] = ['You can ask us to delete your photos\nat any time.', 'You approve each introduction.'];
	const hits = [{title:'Privacy', url:'https://example.test/privacy', excerpt:'We respond within 45 days.'}];
	const check = (quote: unknown) => {
		const item = { status:'clear', reply:1, quote, source:null, finding:'Request allowed.', suggestion:'Keep the qualifier.' };
		return readReport(JSON.stringify({summary:'I understand.',answer:item,confidence:item,nextStep:item}),hits,replies);
	};
	assert.equal(check('You can ask us to delete your photos at any time.').findings.length,3);
	for (const quote of [undefined,' ', 'You can delete your photos at any time.', replies[1],hits[0].excerpt])
		assert.throws(()=>check(quote),/report/);
});

test('shopper rejects unknown visitors, providers and live edits, preserving evidence on malformed reports', async () => {
	const { manage, jobs, provider } = await fixture();
	const base = { profile:'budget', goal:'Find prices.' };
	for (const bad of [{ profile:'__proto__' },{ shopperModel:'unlisted' },{ changes:{ model:'grok-4.3' } },{ goal:'' }])
		assert.equal((await manage('shopper',undefined,SITE.domain,{...base,...bad})).status,400);
	assert.equal(provider.calls.length,0);
	const run = await (await manage('shopper',undefined,SITE.domain,base)).json();
	await Promise.all(jobs);
	const done = await (await manage('status',run.id)).json();
	assert.equal(done.state,'failed');
	assert.equal(done.reason,'report');
	assert.equal(done.turns.length,4);
	assert.equal(done.report,undefined);
});

test('a report-only retry uses stored evidence once, even after concurrent clicks, without replaying the conversation', async () => {
	const item = {status:'partial',reply:2,finding:'Trial',suggestion:'Clarify length'};
	const review = JSON.stringify({summary:'I need more.',answer:item,confidence:item,nextStep:item});
	const responses = ['Can I try?', 'Yes', 'How long?', 'Seven days', 'bad report', review];
	const calls: string[] = [];
	const { manage, jobs, urls, other } = await fixture(undefined, async (...args) => {
		calls.push(JSON.stringify(args[2]));
		return fakeProvider(responses[calls.length-1]).post(...args);
	});
	const shopperModel = 'grok-4.7';
	const {id} = await (await manage('shopper',undefined,SITE.domain,{goal:'Find a trial',profile:'comparing',shopperModel})).json();
	await Promise.all(jobs);
	const after = async () => (await manage('status',id)).json();
	const failed = await after();
	assert.equal(failed.state,'failed');
	assert.equal(failed.reason,'report');
	assert.ok(failed.receipt);
	const visits = urls.length;
	assert.equal((await manage('review',id,SITE.domain,{shopperModel:'grok-4.3'})).status,400);
	assert.equal((await (await manage('review',id,other.domain,{shopperModel})).json()).state,'expired');
	const retry = () => manage('review',id,SITE.domain,{shopperModel,goal:'Replaced',turns:[]});
	await Promise.all([retry(),retry()]);
	await Promise.all(jobs);
	await retry();
	const result = await after();
	assert.equal(result.state,'answered');
	assert.equal(result.receipt,failed.receipt);
	assert.equal(result.report.summary,'I need more.');
	assert.equal(urls.length,visits);
	assert.equal(calls.length,6);
	assert.equal(calls[4],calls[5]);
	assert.deepEqual(result.turns.slice(0,4),failed.turns);
});
