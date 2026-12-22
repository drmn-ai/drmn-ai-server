import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testApp, SITE } from './helpers.ts';
import { migrate } from '../src/store.ts';

const key = 'only-for-test-'.repeat(3);
const env = { DOORMAN_CONTROL_KEY: key, DOORMAN_CONTROL_HOSTS: SITE.domain };
const headers = { Authorization: 'Bearer ' + key };
const path = '/v1/console/records?site=' + SITE.domain;
const domain = SITE.domain;

test('overlapping migration attempts leave the Inbox index usable and preserve existing leads', async () => {
	const { db } = await testApp({ env });
	await db.run("INSERT INTO leads(site,email,summary,channel,created_at,delivered) VALUES (?,'old@example.test','test','voice',1,1)", [SITE.id]);
	await Promise.all([migrate(db), migrate(db), migrate(db)]);
	const [row] = await db.all(`SELECT resolved_at::text AS at, inbox_version, delivered,
		to_regclass('leads_open') IS NOT NULL AS indexed FROM leads WHERE site=?`, [SITE.id]);
	assert.deepEqual(row, { at: '0', inbox_version: 0, delivered: 1, indexed: true });
});

test('visitor records require managed write access and a matching site', async () => {
	const { call } = await testApp({ env });
	const body = { action:'list', kind:'lead', domain };
	assert.equal((await call('POST',path,body)).status,404);
	assert.equal((await call('POST',path,body,headers)).status,403);
	assert.equal((await call('POST',path+'-other',body,headers)).status,404);
});

test('lead management lists masked, paginates, exports and deletes only the selected site and record', async () => {
	const { call,db } = await testApp({env:{...env, DOORMAN_PUBLISH:'enabled'}});
	const send = (body:object) => call('POST',path,{ kind:'lead',domain,...body },headers);
	await db.run(`INSERT INTO leads(id,site,email,summary,channel,created_at)
		SELECT n,CASE WHEN n=1 THEN 'other' ELSE ? END,'fixture'||n||'@example.com','private','chat',100 FROM generate_series(1,19) n`,[SITE.id]);
	const page = await send({ action:'list' });
	assert.equal(page.json.more,true);
	assert.doesNotMatch(JSON.stringify(page.json),/private|@example/);
	assert.match(page.headers.get('cache-control') ?? '', /no-store/);
	const later = await send({action:'list',cursor:{ at:100,id:'5' }});
	assert.deepEqual((later.json.items as { id:string }[]).map(r=>r.id),['4','3','2']);
	assert.equal((await send({ action:'list',email:'FIXTURE2@example.com' })).json.more,false);
	assert.equal((await send({ action:'export',domain:'other',id:'2' })).status,400);
	assert.equal((await send({ action:'export',id:'1' })).status,404);
	assert.equal((await send({ action:'delete',id:'1',confirm:domain+'/lead/1' })).status,404);
	assert.equal((await send({ action:'delete',id:'2' })).status,400);
	assert.equal((await send({ action:'delete',id:'2',confirm:domain+'/lead/3' })).status,400);
	assert.match(JSON.stringify((await send({ action:'export',id:'2' })).json), /fixture2@example.com/);
	assert.equal((await send({ action:'delete',id:'2',confirm:domain+'/lead/2' })).json.deleted,'2');
	assert.equal((await send({ action:'export',id:'2' })).status,404);
	assert.equal((await db.all('SELECT id FROM leads')).length,18);
});

test('conversation export omits owner keys, deletion requires closure and clears child rows atomically', async () => {
	const { call,db } = await testApp({env:{...env, DOORMAN_PUBLISH:'enabled'}});
	const send = (body:object) => call('POST',path,{kind:'conversation',domain,...body},headers);
	const id = 'cnv_'+'a'.repeat(20);
	const remove = () => send({action:'delete',id,confirm:domain+'/conversation/'+id});
	await db.run("INSERT INTO conversations(id,site,owner_key,client_id,client_name,version,created_at,updated_at) VALUES(?,?,'private-key','id','test','1',1,1)",[id,SITE.id]);
	await db.run(`INSERT INTO events(conversation_id,event_id,type,body,created_at) VALUES(?,'evt','message','{"message":"example"}',1)`,[id]);
	await db.run("INSERT INTO requests(rkey,conversation_id,path,body_hash,kind,status) VALUES('key',?,'/','hash','message',201)",[id]);
	assert.equal((await remove()).status,409);
	const result = JSON.stringify((await send({action:'export',id})).json);
	assert.match(result,/example/);
	assert.doesNotMatch(result,/private-key|owner_key/);
	await db.run("UPDATE conversations SET closed=1,site='other'");
	assert.equal((await remove()).status,409);
	assert.equal((await send({action:'export',id})).status,404);
	await db.run('UPDATE conversations SET site=?',[SITE.id]);
	assert.equal((await remove()).json.deleted,id);
	for (const table of ['conversations','events','requests']) assert.equal((await db.all('SELECT * FROM '+table)).length,0);
});

test('the owner inbox keeps delivery separate from resolution, including old leads, conflicts and other sites', async () => {
	const { call, db } = await testApp({ env: { ...env, DOORMAN_PUBLISH: 'enabled' } });
	const send = (body: object) => call('POST', path, { kind: 'lead', domain, ...body }, headers);
	const list = (view: string) => send({ action: 'inbox', view });
	const counts = async () => ((await call('GET', '/v1/console', undefined, headers)).json.usage as {inbox: object}).inbox;
	await db.run(`INSERT INTO leads (id,site,email,summary,channel,created_at,delivered)
		SELECT n, CASE WHEN n=1 THEN 'other' ELSE ? END,'visitor@example.com','private request','voice',100,n%2 FROM generate_series(1,18) n`, [SITE.id]);
	assert.deepEqual(await counts(), { open: 17, unsent: 9, resolved: 0 });
	const first = await list('open');
	assert.equal(first.json.more, true);
	assert.doesNotMatch(JSON.stringify(first.json), /visitor@|private request/);
	assert.deepEqual(first.json.counts, await counts());
	const rest = await send({ action: 'inbox', view: 'open', cursor: { at: 100, id: '4' } });
	assert.deepEqual((rest.json.items as {id:string}[]).map(i => i.id), ['3', '2']);
	assert.equal((await list('any')).status, 400);
	assert.equal((await send({ action:'inbox', view:'open', kind:'conversation' })).status, 400);
	assert.equal((await send({action:'detail',id:'1'})).status,404);
	const detail = (await send({action:'detail',id:'18'})).json.record;
	assert.deepEqual(detail, { id:'18', name:'', phone:'', email:'visitor@example.com', summary:'private request', page_url:'', version:0 });
	const resolve = { action: 'resolve', id: '18', version: 0 };
	assert.equal((await send({ ...resolve, id:'1' })).status, 409);
	assert.equal((await send({ ...resolve, version:'0' })).status, 400);
	assert.equal((await send({ ...resolve, domain:'other' })).status, 400);
	assert.equal((await send({ ...resolve, action:'reopen' })).status, 409);
	assert.equal((await send(resolve)).status, 200);
	assert.equal((await send(resolve)).status, 409);
	assert.deepEqual(await counts(), { open: 16, unsent: 8, resolved: 1 });
	const resolved = (await list('resolved')).json.items as {id:string;version:number;resolvedAt:number;delivered:boolean}[];
	assert.equal(resolved.length, 1);
	assert.equal(resolved[0].id, '18');
	assert.equal(resolved[0].version, 1);
	assert.equal(resolved[0].delivered, false);
	assert.ok(resolved[0].resolvedAt > 0);
	assert.equal(((await list('unsent')).json.items as unknown[]).length, 8);
	assert.equal((await send({ ...resolve, action:'reopen', version:1 })).status, 200);
	assert.equal((await send(resolve)).status, 409);
	assert.deepEqual(await counts(), { open: 17, unsent: 9, resolved: 0 });
	assert.match(JSON.stringify((await send({action:'export',id:'18'})).json),/private request/);
	assert.equal((await send({action:'delete',id:'18',confirm:domain+'/lead/18'})).status,200);
	assert.deepEqual(await counts(), { open: 16, unsent: 8, resolved: 0 });
});

test('request links are masked, site scoped and searchable outside the first page', async () => {
	const { call,db } = await testApp({env:{...env, DOORMAN_PUBLISH:'enabled'}});
	const send = (body:object) => call('POST',path,{ kind:'lead',domain,...body },headers);
	await db.run(`INSERT INTO leads (id,site,email,summary,channel,created_at,resolved_at)
		SELECT n, CASE WHEN n=1 THEN 'other' ELSE ? END,'jo@example.test','WordPress pricing 50% private','voice',100,CASE WHEN n=2 THEN 150 ELSE 0 END FROM generate_series(1,18) n`,[SITE.id]);
	const link=await send({action:'lookup',id:'2'});
	assert.equal(link.status,200);
	assert.equal((link.json.items as {resolvedAt:number}[])[0].resolvedAt,150);
	assert.doesNotMatch(JSON.stringify(link.json),/jo@|private|pricing/);
	assert.equal((await send({action:'lookup',id:'1'})).status,404);
	assert.equal((await send({action:'lookup',id:'2',kind:'conversation'})).status,400);
	assert.equal((await send({action:'inbox',view:'all',channel:'bad'})).status,400);
	const list = async (args:object) => (await send({action:'inbox',view:'all',...args})).json.items as {id:string;subject:string}[];
	assert.equal((await list({oldest:true,search:'50%',channel:'voice'}))[0].id,'2');
	assert.equal((await list({oldest:true,cursor:{at:100,id:'16'}}))[0].id,'17');
	assert.deepEqual(await list({search:'_'}),[]);
	assert.deepEqual(await list({channel:'chat'}),[]);
	const hit=await list({search:'#2'});
	assert.equal(hit.length,1);
	assert.equal(hit[0].subject,'WordPress setup');
	assert.doesNotMatch(JSON.stringify(hit),/jo@|private|pricing/);
});
