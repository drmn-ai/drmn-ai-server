import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testApp, SITE } from './helpers.ts';

const key = 'only-for-test-'.repeat(3);
const env = { DOORMAN_CONTROL_KEY: key, DOORMAN_CONTROL_HOSTS: SITE.domain };
const headers = { Authorization: 'Bearer ' + key };
const path = '/v1/console/records?site=' + SITE.domain;
const domain = SITE.domain;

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
