import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeProvider, SITE, testApp } from './helpers.ts';
import { randomBytes } from 'node:crypto';
import { credentials, type StoredKey } from '../src/provider-keys.ts';

const second = { ...SITE, id:'other', domain:'agent.other.test' };
const env = {
	DOORMAN_CONTROL_HOSTS: [SITE.domain,second.domain].join(','), DOORMAN_PUBLISH:'enabled',
	DOORMAN_CONTROL_KEY:'test-controls-'.repeat(4), DOORMAN_KEYS_MASTER:randomBytes(32).toString('hex'),
};
const headers = { Authorization:'Bearer ' + env.DOORMAN_CONTROL_KEY };
const base = '/v1/console';
const chat = { provider:'openai', channel:'chat', model:'gpt-5.5', ref:'' };
const value = 'test-only-provider-credential';
const messages = [{ role:'user', content:'Hello' }];
const origin = { Origin:SITE.origins[0] };

async function fixture(extra = {}) {
	const history: {url:string; key:string; body:unknown}[] = [];
	const fake = fakeProvider('OK');
	const post: typeof fake.post = async (url, hdr, body) => {
		const key = hdr.Authorization ?? hdr['x-goog-api-key'];
		history.push({url, key, body});
		if (key.includes('reject')) return {status:401, headers:new Headers(), body:'Failure with ' + key};
		if (key.includes('timeout')) throw new Error(key);
		if (url.endsWith('auth_tokens') || url.endsWith('auth/grant'))
			return {status:200,headers:new Headers(),body:JSON.stringify({name:'voice-grant',access_token:'temporary-grant'})};
		return fake.post(url,hdr,body);
	};
	const { call,db } = await testApp({ sites:[SITE,second],env:{...env,...extra},post });
	const keys = (request:object, target=SITE.domain, auth=headers) =>
		call('POST',base+'/keys?site='+target,{revision:0,...chat,...request},auth);
	const save = (changes:object,revision=0,domain=SITE.domain) => call('POST',base+'?site='+domain,{revision,changes},headers);
	const preview = (changes:object,revision=0) => call('POST',base+'/playground',
		{mode:'draft',revision,changes,channel:'web',scenario:'normal',messages},headers);
	const snapshot = async () => (await call('GET',base,undefined,headers)).json;
	const add = async (params:object = {}) => {
		const checked = await keys({action:'test',value,...params});
		assert.equal(checked.json.result,'connected');
		const {proof,until} = checked.json;
		const saved = await keys({action:'save',value,...params,proof,until});
		assert.equal(saved.json.result,'saved');
		assert.doesNotMatch(JSON.stringify(saved.json), /sealed|test-only|Bearer|temporary-grant/);
		return saved.json.id as string;
	};
	return { call,db,keys,save,preview,history,snapshot,add };
}

test('owner-only checks never save, echo failed keys or send site data. A test is bound to its exact input', async () => {
	const {db,keys,history} = await fixture();
	assert.equal((await keys({action:'test',value},SITE.domain,{Authorization:'Bearer bad'})).status,404);
	for (const change of [{provider:'custom'}, {provider:'deepgram'}, {model:'other'}, {provider:'__proto__'}, {value:'reject\nme-now'}])
		assert.equal((await keys({action:'test',value,...change})).status,400);
	assert.equal(history.length,0);
	for (const err of ['reject','timeout']) {
		const result = await keys({action:'test',value:err+value});
		assert.equal(result.json.result,err==='reject'?'denied':'unavailable');
		assert.doesNotMatch(JSON.stringify(result.json),/test-only|Bearer|timeout|reject/);
		assert.equal(result.json.proof,undefined);
	}
	const checked = await keys({action:'test',value});
	assert.match(checked.headers.get('cache-control') ?? '',/no-store/);
	assert.equal(history.at(-1)?.url,'https://api.openai.com/v1/chat/completions');
	assert.deepEqual((history.at(-1)?.body as {messages:unknown}).messages,[{role:'user',content:'Reply with OK.'}]);
	const save = {action:'save',value,proof:checked.json.proof,until:checked.json.until};
	for (const change of [{value:value+'2'}, {proof:''}, {until:1}, {model:'gpt-5.4-mini'}, {channel:'voice',model:'gpt-realtime-2.1'}])
		assert.equal((await keys({...save,...change})).status,400);
	assert.equal((await keys(save,second.domain)).status,400);
	assert.equal((await db.all('SELECT * FROM doorman_settings')).length,0);
	assert.equal(history.length,3);
});

test('saved keys are encrypted, site and provider scoped, draft first and separately removable', async () => {
	const {db,keys,save,preview,history,snapshot,add,call} = await fixture();
	const id = await add();
	assert.equal(history.length,1);
	const [row] = await db.all('SELECT * FROM doorman_settings');
	assert.equal(row.revision,0);
	assert.deepEqual(row.changes,{});
	assert.doesNotMatch(JSON.stringify(row),/test-only-provider/);
	const stored = row.provider_keys as StoredKey[];
	const changes = { chat_key:id,chat_provider:'openai',model:chat.model };
	const config = {...SITE,ai:{...SITE.ai,base_url:'https://api.openai.com/v1'}};
	assert.equal(credentials(second,env,stored,changes).chat,'');
	assert.equal(credentials({...config,id:second.id},env,stored,changes).chat,'');
	assert.equal(credentials(config,{...env,DOORMAN_KEYS_MASTER:'1'.repeat(64)},stored,changes).chat,'');
	assert.equal(credentials(config,env,[{...stored[0],sealed:'modified'}],changes).chat,'');
	assert.equal((await save(changes,0,second.domain)).status,400);
	assert.equal((await save({chat_key:id})).status,400);
	assert.equal((await save({chat_key:value})).status,400);
	const data = await snapshot();
	assert.doesNotMatch(JSON.stringify(data),/test-only|sealed|provider_keys|DOORMAN_KEYS/);
	assert.match(JSON.stringify(data.providers),new RegExp(id));
	assert.equal((await preview(changes)).status,200);
	assert.equal(history.at(-1)?.key,'Bearer '+value);
	await call('POST','/v1/chat',{messages},origin);
	assert.equal(history.at(-1)?.key,'Bearer test-key');
	assert.equal((await save(changes)).status,200);
	await call('POST','/v1/chat',{messages},origin);
	assert.equal(history.at(-1)?.key,'Bearer '+value);
	assert.equal((await keys({action:'remove',ref:id,revision:1})).json.result,'in-use');
	assert.equal((await keys({action:'test',ref:id,revision:1})).json.result,'connected');
	assert.equal((await save(data.defaults as object,1)).status,200);
	assert.equal((await keys({action:'remove',ref:id,revision:2})).json.result,'removed');
	assert.deepEqual((await db.all('SELECT provider_keys FROM doorman_settings'))[0].provider_keys,[]);
	assert.equal((await preview(changes,2)).status,400);
});

test('an Admin key replaces only the selected channel after publication, even when chat and voice share the same provider', async () => {
	const {call,history,add,save,keys} = await fixture();
	const xai = { provider:'xai',model:SITE.ai.model };
	const first = await add(xai);
	assert.equal((await save({chat_key:first})).status,200);
	await call('POST','/v1/voice/session',{},origin);
	assert.equal(history.at(-1)?.key,'Bearer test-key');
	const second = await add({...xai,revision:1,channel:'voice',model:SITE.ai.voice_model,value:value+'2'});
	await call('POST','/v1/chat',{messages},origin);
	assert.equal(history.at(-1)?.key,'Bearer '+value);
	assert.equal((await save({voice_key:second},1)).status,200);
	await call('POST','/v1/voice/session',{},origin);
	assert.equal(history.at(-1)?.key,'Bearer '+value+'2');
	await call('POST','/v1/chat',{messages},origin);
	assert.equal(history.at(-1)?.key,'Bearer '+value);
	assert.equal((await keys({...xai,action:'test',revision:2})).json.result,'connected');
	assert.equal(history.at(-1)?.key,'Bearer test-key');
});

test('voice tests discard grants and use each fixed provider. Deepgram live reads its published reference', async () => {
	const {keys,history,add,save,call} = await fixture();
	for (const [provider,model,host] of [
		['xai','grok-voice-latest','api.x.ai'],['openai','gpt-realtime-2.1','api.openai.com'],
		['gemini','gemini-3.8-live','generativelanguage.googleapis.com'],['deepgram','nova-3','api.deepgram.com'],
	]) {
		const r = await keys({action:'test',channel:'voice',provider,model,value});
		assert.equal(r.json.result,'connected');
		assert.equal(new URL(history.at(-1)!.url).hostname,host);
		assert.doesNotMatch(JSON.stringify(r.json),/grant|test-only|token/);
	}
	const id=await add({provider:'deepgram',model:'nova-3',channel:'voice'});
	const saved = await save({voice_key:id,voice_provider:'deepgram',voice_model:'nova-3',voice_name:'aura-2-thalia-en'});
	assert.equal(saved.status,200);
	await call('POST','/v1/voice/session',{},origin);
	assert.equal(history.at(-1)?.key,'Token '+value);
});

test('no storage without explicit configuration and no unbounded probes', async () => {
	for (const setting of [{DOORMAN_KEYS_MASTER:''},{DOORMAN_PUBLISH:''}]) {
		const {keys,history} = await fixture(setting);
		assert.equal((await keys({action:'test',value})).status,403);
		assert.equal(history.length,0);
	}
	const {keys,history} = await fixture();
	for(let i=0;i<13;i++) await keys({action:'test',value});
	assert.equal(history.length,12);
});

test('Muse key test and preview stay on Meta chat and leave voice independent',async()=>{
	const {add,history,preview,keys,call} = await fixture();
	const muse={provider:'meta',model:'muse-ember-1.1'};
	assert.equal((await keys({...muse,channel:'voice',action:'test',value})).status,400);
	const chat_key=await add(muse);
	const changes={chat_provider:'meta',model:muse.model,chat_key};
	assert.equal((await preview(changes)).json.model,muse.model);
	for(const entry of history) {
		assert.equal(entry.key,'Bearer '+value);
		assert.equal(entry.url,'https://api.meta.ai/v1/chat/completions');
		assert.match(JSON.stringify(entry.body),/"reasoning_effort":"low"/);
	}
	await call('POST',base+'/voice',{changes,revision:0,action:'session',mode:'draft'},headers);
	assert.equal(history.at(-1)?.key,'Bearer test-key');
});

test('Claude probes distinguish authentication, permissions, billing and limits without leaking upstream data', async () => {
	const model = 'claude-haiku-5-5';
	const credential = 'synthetic-key-'.repeat(9) + 'Tail_X-Y';
	const cases = [
		[401, 'authentication', 'authentication_error'],
		[403, 'permission', 'permission_error'],
		[402, 'billing', 'billing_error'],
		[400, 'billing', 'billing_error'],
		[429, 'rate', 'rate_limit_error'],
		[429, 'spend', 'rate_limit_error'],
		[400, 'request', 'invalid_request_error'],
		[404, 'model', 'not_found_error'],
		[503, undefined, 'api_error'],
	] as const;
	let sent = 0;
	const calls: {url:string; hdr:Record<string,string>; json:unknown}[] = [];
	const post = async (url: string, hdr: Record<string,string>, json: unknown) => {
		calls.push({url,hdr,json});
		const [status, expected, type] = cases[sent++];
		const details = {error_code:expected === 'spend' ? 'enforced_spend_limit_reached' : credential};
		const body = status === 401 ? 'not-json ' + credential : JSON.stringify({error:{type,message:credential,details}});
		return { status, headers:new Headers({'request-id':credential}), body };
	};
	const { call, db } = await testApp({env,post});
	for (const [status, issue] of cases) {
		const res = await call('POST',base+'/keys?site='+SITE.domain,{
			...chat, provider:'anthropic', model, revision:0, action:'test', value:credential,
		},headers);
		assert.equal(res.status,200);
		assert.equal(res.json.issue,issue);
		if (status === 401 || status === 403) assert.equal(res.json.result,'denied');
		assert.equal(res.json.proof,undefined);
		assert.ok(!JSON.stringify(res.json).includes(credential));
	}
	assert.equal(sent,cases.length);
	for (const {url,hdr,json} of calls) {
		assert.equal(url, 'https://api.anthropic.com/v1/messages');
		assert.equal(hdr['x-api-key'], credential);
		assert.equal(hdr.Authorization, undefined);
		assert.equal(hdr['anthropic-version'], '2026-10-21');
		assert.deepEqual(json, {
			model, messages: [{role:'user',content:[{type:'text',text:'Reply with OK.'}]}],
			max_tokens:600, cache_control:{type:'ephemeral'}, output_config:{effort:'low'},
		});
	}
	assert.equal((await db.all('SELECT * FROM doorman_settings')).length,0);
});
