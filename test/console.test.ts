import { test } from 'node:test';
import assert from 'node:assert/strict';
import { leadSignature } from '../src/leads.ts';
import { testApp, SITE } from './helpers.ts';

const other = { ...SITE, id: 'second', domain: 'second.example.test', name: 'Second' };
const key = 'test-key-for-controls-only-000000000000000';
const env = {
	DOORMAN_PUBLISH: 'enabled',
	DOORMAN_CONTROL_HOSTS: SITE.domain + ',' + other.domain,
	DOORMAN_CONTROL_KEY: key,
};

test('management is opt-in, site scoped and excludes private configuration', async () => {
	const { call, app } = await testApp({ sites: [SITE, other], env });
	const headers = { Authorization: 'Bearer ' + key };
	const path = '/v1/console';
	assert.equal((await call('GET', path)).status, 404);
	assert.equal((await call('GET', path + '?site=unknown', undefined, headers)).status, 404);
	const initial = await call('GET', path, undefined, headers);
	assert.equal(initial.status, 200);
	assert.equal(initial.headers.get('access-control-allow-origin'), null);
	assert.equal(initial.json.revision, 0);
	assert.doesNotMatch(JSON.stringify(initial.json), /api_key|webhook|owner_email|test-key/);
	const save = (changes: object, revision = 0) => call('POST', path, { changes, revision }, headers);
	for (const changes of [
		{ ai: {} },
		{ website: 'https://example.org' },
		{ title: '' },
		{ invite_delay: 121 },
		{ daily_replies: SITE.limits.daily_replies + 1 },
		{ voice: 0 },
	])
		assert.equal((await save(changes)).status, 400);
	assert.equal((await save({ title: 'First only', agents: false, position: 'middle-left', voice: false })).status, 200);
	assert.equal((await save({ chat: false })).status, 409);
	assert.equal((await call('GET', '/.well-known/poppy.json')).status, 404);
	const embed = async (host: string) =>
		(await app.fetch(new Request('https://' + host + '/embed.js', { headers: { Host: host } }))).text();
	assert.match(await embed(SITE.domain), /First only/);
	assert.doesNotMatch(await embed(other.domain), /First only/);
	assert.equal((await call('GET', path + '?site=' + other.domain, undefined, headers)).json.revision, 0);
	assert.equal((await save({ title: SITE.text.title, agents: true }, 1)).status, 200);
	assert.equal((await call('GET', '/.well-known/poppy.json')).status, 200);
	assert.doesNotMatch(await embed(SITE.domain), /First only/);
});

test('one aggregate per successful chat or voice grant, no sample traffic', async () => {
	const { call, jobs } = await testApp({ env });
	const headers = { Authorization: 'Bearer ' + key };
	const origin = { Origin: SITE.origins[0] };
	assert.equal((await call('POST', '/v1/chat', { messages: [{ role: 'user', content: 'Hi' }] }, origin)).status, 200);
	assert.equal((await call('POST', '/v1/voice/session', {}, origin)).status, 200);
	assert.equal((await call('POST', '/v1/chat', {})).status, 403);
	await Promise.all(jobs);
	const response = await call('GET', '/v1/console', undefined, headers);
	const usage = response.json.usage as { rows: { kind: string; total: number }[]; replies: number; voice: number };
	assert.deepEqual(usage.rows.map((r) => r.kind).sort(), ['chat', 'voice']);
	assert.equal(usage.replies, 1);
	assert.equal(usage.voice, 1);
});

test('the control key is read-only unless publishing is explicitly enabled', async () => {
	const { call } = await testApp({ env: { ...env, DOORMAN_PUBLISH: undefined } });
	const headers = { Authorization: 'Bearer ' + key };
	assert.equal((await call('GET', '/v1/console', undefined, headers)).status, 200);
	assert.equal((await call('POST', '/v1/console', { revision: 0, changes: { chat: false } }, headers)).status, 403);
});

test('model overrides are site-scoped, previewable, enforced and removed on reset', async () => {
	const { call, db, provider } = await testApp({ sites: [SITE, other], env });
	const headers = { Authorization: 'Bearer ' + key };
	const path = '/v1/console';
	const save = (changes: object, revision = 0) => call('POST', path, { changes, revision }, headers);
	const initial = (await call('GET', path, undefined, headers)).json;
	const draft = { model: 'grok-4.3', voice_model: 'grok-voice-3.0' };
	const origin = { Origin: SITE.origins[0] };
	const messages = [{ role: 'user', content: 'Hello' }];
	for (const edits of [{ model: 'invalid' }, { voice_model: 'grok-4.7' }, { api_key_env: 'OTHER' }])
		assert.equal((await save(edits)).status, 400);
	const preview = await call('POST', path + '/playground', {
		mode:'draft', revision:0, changes:draft, scenario:'normal', channel:'web', messages,
	}, headers);
	assert.equal(preview.json.model, draft.model);
	assert.equal(provider.calls.at(-1)?.json.model, draft.model);
	await call('POST','/v1/chat',{ messages }, origin);
	assert.equal(provider.calls.at(-1)?.json.model, SITE.ai.model);
	assert.equal((await save(draft)).json.model, draft.model);
	assert.equal((await call('GET', path + '?site=' + other.domain, undefined, headers)).json.model, SITE.ai.model);
	await call('POST','/v1/chat',{ messages }, origin);
	assert.equal(provider.calls.at(-1)?.json.model, draft.model);
	const voice = await call('POST', '/v1/voice/session', {}, origin);
	assert.match(JSON.stringify(voice.json), /model=grok-voice-3\.0/);
	assert.equal((await save(initial.defaults as object, 1)).status, 200);
	assert.deepEqual((await db.all('SELECT changes FROM doorman_settings'))[0].changes, {});
	assert.equal((await call('GET',path,undefined,headers)).json.model,SITE.ai.model);
});

test('deployment allowlists replace built-in options, including when locked to the default', async () => {
	const site = { ...SITE, ai: { ...SITE.ai, model:'deployment-model', models:['internal-alt'], voice_models:[] } };
	const { call } = await testApp({ sites:[site], env });
	const headers = { Authorization: 'Bearer ' + key };
	const path = '/v1/console';
	assert.deepEqual((await call('GET',path,undefined,headers)).json.models, {
		model:['deployment-model','internal-alt'], voice_model:[site.ai.voice_model],
	});
	for (const changes of [{ model:'grok-4.3' },{ voice_model:'grok-voice-3.0' }])
		assert.equal((await call('POST',path,{ revision:0, changes },headers)).status,400);
	assert.equal((await call('POST',path,{ revision:0, changes:{ model:'internal-alt' } },headers)).status,200);
});

test('only an owner can refresh the configured public site, without applying drafts, and it returns the indexed count', async () => {
	const { call, db } = await testApp({ env, pages: { [SITE.website]: '<html><h1>Updated visitor data</h1></html>' } });
	const headers = {Authorization:'Bearer ' + key};
	const path = '/v1/console/refresh';
	const data = {mode:'published',revision:0,changes:{}};
	assert.equal((await call('POST',path,data)).status,404);
	assert.equal((await call('POST',path,{ ...data,mode:'draft' },headers)).status,400);
	assert.equal((await call('POST',path,{ ...data,changes:{chat:false} },headers)).status,400);
	await db.run("INSERT INTO pages(site,url,title,description,body,lang,fetched_at) VALUES (?,'https://old.page/','Old','','Old page','en',0)",[SITE.id]);
	const refreshed=await call('POST',path,data,headers);
	assert.equal(refreshed.status,200);
	// No sitemap could be read, so the page read before is kept and counted.
	assert.deepEqual([refreshed.json.pages,refreshed.json.failed,refreshed.json.indexed],[1,0,2]);
	assert.equal((await call('POST',path,data,headers)).status,429);
	assert.equal((await db.all('SELECT * FROM doorman_settings')).length,0);
});

test('privacy controls default to off and daily expiry respects site, resolution time and reopening',async()=>{
	const {maintain}=await import('../src/maintain.ts');
	const {managedSites}=await import('../src/console.ts');
	const {call,app,db}=await testApp({sites:[SITE,other],env});
	const save=(changes:object,revision=0)=>call('POST','/v1/console',{changes,revision},{Authorization:'Bearer '+key});
	for(const changes of [{resolved_days:-1},{resolved_days:1},{resolved_days:'30'},{require_ack:true},{privacy_notice:'a'.repeat(301)}])
		assert.equal((await save(changes)).status,400);
	const now=Math.floor(Date.now()/1000);
	const old=now-86400*31;
	for (const [id,site,resolved] of [[1,SITE.id,old],[2,other.id,old],[3,SITE.id,now],[4,SITE.id,0],[5,SITE.id,old]] as const)
		await db.run("INSERT INTO leads(id,site,email,summary,channel,created_at,resolved_at) VALUES (?,?,'a@example.test','visit','web',?,?)",[id,site,old,resolved]);
	const run=(e:Record<string,string>=env)=>maintain(db,[SITE,other],managedSites([SITE,other],e),async()=>null);
	const ids=async()=>(await db.all("SELECT id::text AS key FROM leads ORDER BY id")).map(r=>r.key);
	await run();
	assert.deepEqual(await ids(),['1','2','3','4','5']);
	assert.equal((await save({privacy_notice:'Use of sample chat',require_ack:true,resolved_days:30})).status,200);
	const embed=async(host:string)=>(await app.fetch(new Request('https://'+host+'/embed.js',{headers:{Host:host}}))).text();
	assert.match(await embed(SITE.domain),/Use of sample chat/);
	assert.doesNotMatch(await embed(other.domain),/Use of sample chat/);
	assert.equal((await save({privacy_notice:''},1)).status,400);
	await db.run('UPDATE leads SET resolved_at=0 WHERE id=5');
	await run();
	assert.deepEqual(await ids(),['2','3','4','5']);
	// Removing the site from management returns it to its deployment setting, where expiry is off.
	await db.run('UPDATE leads SET resolved_at=? WHERE id=5',[old]);
	await run({...env,DOORMAN_CONTROL_HOSTS:other.domain});
	await run({...env,DOORMAN_CONTROL_KEY:'short'});
	assert.deepEqual(await ids(),['2','3','4','5']);
	await run({...env,DOORMAN_CONTROL_HOSTS:other.domain+','+SITE.domain});
	assert.deepEqual(await ids(),['2','3','4']);
});

test('one site failing to expire leads does not stop the other sites or the daily cleanup',async()=>{
	const {maintain}=await import('../src/maintain.ts');
	const {managedSites}=await import('../src/console.ts');
	const {db}=await testApp({sites:[SITE,other],env});
	const now=Math.floor(Date.now()/1000);
	await db.run("INSERT INTO doorman_settings(site,revision,changes,updated) VALUES (?,1,'{\"resolved_days\":30}'::jsonb,?)",[other.id,now]);
	await db.run("INSERT INTO leads(site,email,summary,channel,created_at,resolved_at) VALUES (?,'a@example.test','visit','web',?,?)",[other.id,now-86400*40,now-86400*31]);
	await db.run("INSERT INTO kv(k,v,expires) VALUES ('stale','1'::jsonb,?)",[now-10]);
	const failing={
		run:(sql:string,params?:(string|number|null)[])=>sql.includes('DELETE FROM leads')&&params?.[0]===SITE.id?Promise.reject(new Error('expiry failed')):db.run(sql,params),
		all:(sql:string,params?:(string|number|null)[])=>db.all(sql,params),
	};
	const report=await maintain(failing,[SITE,other],managedSites([SITE,other],env),async()=>null) as Record<string,Record<string,unknown>>;
	assert.match(String(report[SITE.id].expiry_error),/expiry failed/);
	assert.equal(report[SITE.id].pages,0);
	assert.equal(report[other.id].expired,1);
	assert.equal((await db.all('SELECT * FROM leads')).length,0);
	assert.equal((await db.all("SELECT * FROM kv WHERE k='stale'")).length,0);
});

test('chat and voice reject missing or outdated agreement before issuing provider requests', async () => {
	const { call, db, jobs } = await testApp({ env });
	const origin = { Origin: SITE.origins[0] };
	const chat = (notice_ack?: unknown) => call('POST', '/v1/chat', {
		messages: [{ role: 'user', content: 'Hello' }], notice_ack,
	}, origin);
	const voice = (notice_ack?: unknown) => call('POST', '/v1/voice/session', { notice_ack }, origin);
	const version = async () => /"noticeVersion":"([a-f0-9]{64})"/.exec(String((await call('GET', '/embed.js')).json.text))?.[1];
	assert.equal(await version(), undefined);
	// Simulate publication from a different instance, leaving this server's cache warm.
	await db.run(`INSERT INTO doorman_settings(site,revision,changes,updated) VALUES (?,1,'{"require_ack":true,"privacy_notice":"First"}',1)`, [SITE.id]);
	assert.equal((await chat()).status, 409);
	assert.equal((await voice()).status, 409);
	const first = await version();
	assert.ok(first);
	await db.run(`UPDATE doorman_settings SET revision=2, changes='{"require_ack":true,"privacy_notice":"Second"}' WHERE site=?`, [SITE.id]);
	for (const stale of [first, true, '', null]) {
		assert.equal((await voice(stale)).status, 409);
		assert.equal((await chat(stale)).status, 409);
	}
	await Promise.all(jobs);
	assert.equal((await db.all('SELECT * FROM doorman_daily')).length, 0);
	const current = await version();
	assert.ok(current && current !== first);
	assert.equal((await chat(current)).status, 200);
	assert.equal((await voice(current)).status, 200);
});

test('a refusal carries the current notice so the widget can ask in place, and call leads need it too', async () => {
	const { call, db } = await testApp({ env });
	const origin = { Origin: SITE.origins[0] };
	const lead = { email: 'a@example.test', summary: 'Call me back', channel: 'voice' };
	assert.notEqual((await call('POST', '/v1/leads', lead, origin)).status, 409);
	await db.run(`INSERT INTO doorman_settings(site,revision,changes,updated) VALUES (?,1,'{"require_ack":true,"privacy_notice":"Calls are processed by AI."}',1)`, [SITE.id]);
	for (const [path, body] of [['/v1/chat', { messages: [{ role: 'user', content: 'Hi' }] }], ['/v1/voice/session', {}], ['/v1/leads', lead]] as const) {
		const refused = await call('POST', path, body, origin);
		assert.equal(refused.status, 409, path);
		assert.equal(refused.json.error, 'notice_required');
		assert.equal(refused.json.notice, 'Calls are processed by AI.');
		assert.match(String(refused.json.notice_version), /^[0-9a-f]{64}$/);
		assert.match(String(refused.json.message), /reload/);
		assert.equal(refused.headers.get('access-control-allow-origin'), SITE.origins[0]);
	}
	const version = String((await call('POST', '/v1/leads', lead, origin)).json.notice_version);
	assert.equal((await db.all('SELECT * FROM leads')).length, 1);
	assert.equal((await call('POST', '/v1/leads', { ...lead, notice_ack: version }, origin)).status, 200);
	assert.equal((await db.all('SELECT * FROM leads')).length, 2);
});

test('repeated notice refusals are bounded before decoding and never consume provider budgets', async () => {
	const { call, db, jobs } = await testApp({ env });
	await db.run(`INSERT INTO doorman_settings(site,revision,changes,updated) VALUES (?,1,'{"require_ack":true,"privacy_notice":"First"}',1)`, [SITE.id]);
	for (const path of ['/v1/chat', '/v1/voice/session', '/v1/leads']) {
		for (let attempt = 1; attempt <= 21; attempt++) {
			const result = await call('POST', path, {}, { Origin: SITE.origins[0] });
			assert.equal(result.status, attempt <= 20 ? 409 : 429, path);
		}
	}
	await Promise.all(jobs);
	assert.equal((await db.all('SELECT * FROM doorman_daily')).length, 0);
	assert.equal((await db.all('SELECT * FROM leads')).length, 0);
});

test('every managed site expires its leads before any site is crawled', async () => {
	const { maintain } = await import('../src/maintain.ts');
	const { managedSites } = await import('../src/console.ts');
	const { db } = await testApp({ sites: [SITE, other], env });
	const now = Math.floor(Date.now() / 1000);
	await db.run(`INSERT INTO doorman_settings(site,revision,changes,updated) VALUES (?,1,'{"resolved_days":30}'::jsonb,?)`, [other.id, now]);
	await db.run("INSERT INTO leads(site,email,summary,channel,created_at,resolved_at) VALUES (?,'a@example.test','visit','web',?,?)", [other.id, now - 86400 * 40, now - 86400 * 31]);
	const left: number[] = [];
	// The first site's crawl sees the later site's expiry already done.
	await maintain(db, [SITE, other], managedSites([SITE, other], env), async () => {
		left.push((await db.all('SELECT * FROM leads')).length);
		return null;
	});
	assert.ok(left.length > 0);
	assert.ok(left.every((n) => n === 0));
});

test('checking Shopify requires a managed opt-in site and never returns service credentials or records', async () => {
	const shop = { ...other, orders: { provider: 'shopify', url: 'https://shop.example.test/api/orders', secret_env: 'SHOP_SECRET' } };
	const seen: { url: string; payload: unknown; timestamp: string; signature: string }[] = [];
	const post = async (url: string, signed: Record<string, string>, payload: unknown) => {
		seen.push({ url, payload, timestamp: signed['X-Doorman-Timestamp'], signature: signed['X-Doorman-Signature'] });
		return { status: 200, headers: new Headers(), body: JSON.stringify({ provider: 'shopify', orders: true, history: false, extra: 'private' }) };
	};
	const { call } = await testApp({ sites: [SITE, shop], env: { ...env, DOORMAN_PUBLISH: '', SHOP_SECRET: 'fixture' }, post });
	const headers = { Authorization: 'Bearer ' + key };
	const endpoint = '/v1/console/shopify';
	const path = endpoint + '?site=' + shop.domain;
	assert.equal((await call('GET', '/v1/console?site=' + shop.domain, undefined, headers)).json.shopifyCheck, true);
	assert.equal((await call('POST', endpoint, {}, headers)).status, 404);
	assert.equal((await call('POST', path, {})).status, 404);
	assert.equal((await call('POST', path, { url: 'https://other.example' }, headers)).status, 400);
	for (const invalid of ['[]', 'null', 'true', '0', '""', '{']) {
		assert.equal((await call('POST', path, invalid, headers)).status, 400, invalid);
	}
	assert.equal(seen.length, 0);
	const result = await call('POST', path, {}, headers);
	assert.equal(result.status, 200);
	assert.deepEqual(result.json, { domain: shop.domain, orders: true, history: false });
	assert.equal((await call('POST', path, '{\n}', headers)).status, 200);
	assert.equal(seen.length, 2);
	for (const { url, payload, timestamp, signature } of seen) {
		assert.equal(url, shop.orders.url);
		assert.deepEqual(payload, { site_id: shop.id, check: 'shopify.access.v1' });
		assert.match(timestamp, /^\d{10}$/);
		assert.equal(signature, leadSignature('fixture', timestamp, JSON.stringify(payload)));
	}
});
