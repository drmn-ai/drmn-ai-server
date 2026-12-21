import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes} from 'node:crypto';
import {SITE, testApp} from './helpers.ts';
import {sitesFromEnv} from '../src/sites.ts';
import {providerOptions} from '../src/providers.ts';
import {vapiSession} from '../src/voice/vapi.ts';
import type {postJson} from '../src/http.ts';

const key = 'fixture-vapi-private';
const env = { DOORMAN_CONTROL_HOSTS:SITE.domain, DOORMAN_PUBLISH:'enabled', DOORMAN_CONTROL_KEY:'only-test-controls-'.repeat(3),
	DOORMAN_KEYS_MASTER:randomBytes(32).toString('hex') };
const auth = {Authorization:'Bearer '+env.DOORMAN_CONTROL_KEY};
const origin = {Origin:SITE.origins[0]};
const url = 'wss://api.vapi.ai/abc/transport';
const transport = {provider:'vapi.websocket',websocketCallUrl:url};
const result = {status:201,headers:new Headers(),body:JSON.stringify({transport,assistant:{private:key}})};
const changes = {voice_provider:'vapi',voice_model:'claude-haiku-5-5',voice_name:'Kai'};
const site = {id:'acme',domain:'agent.acme.test',website:'https://www.acme.test/',name:'Acme',voice_provider:'vapi'};

test('Vapi env defaults and restrictions are independent of text chat', () => {
	const [s] = sitesFromEnv(JSON.stringify([site]), false,{});
	assert.equal(s.ai.voice_model,'gpt-4.1-mini');
	assert.equal(s.ai.voice_name,'Clara');
	assert.equal(providerOptions(s,{XAI_API_KEY:'test'}).voice.find(p=>p.id==='vapi')?.status,'missing');
	const [siteKey] = sitesFromEnv(JSON.stringify([{...site,ai:{voice_key_env:'SITE_VAPI',voice_models:[]}}]),false,{});
	const opt = providerOptions(siteKey,{SITE_VAPI:key}).voice.find(p=>p.id==='vapi');
	assert.equal(opt?.status,'configured');
	assert.deepEqual(opt?.models,['gpt-4.1-mini']);
	assert.throws(()=>sitesFromEnv(JSON.stringify([{...site,ai:{voice_name:'rex'}}]),false,{}),/Vapi/);
	assert.throws(()=>sitesFromEnv(JSON.stringify([{...site,ai:{voice_model:'unknown'}}]),false,{}),/Vapi/);
});

test('Vapi fails closed on provider errors, bad hosts, leaked credentials or non-web calls', async () => {
	const args={apiKey:key, model:'grok-4.3', voice:'Kai', maxSeconds:60, instructions:'test', greeting:'hello'};
	for (const u of ['https://api.vapi.ai/a','wss://api.vapi.ai.other.test/a','wss://api.vapi.ai@other.test/a','wss://api.vapi.ai/'+key]){
		const res=await vapiSession(async()=>({...result,body:JSON.stringify({transport:{...transport,websocketCallUrl:u}})}),args);
		assert.equal(res,null);
	}
	assert.equal(await vapiSession(async()=>({...result,status:403}),args),null);
	assert.equal(await vapiSession(async()=>{throw Error(key)},args),null);
	assert.equal(await vapiSession(async()=>({...result,body:'{"transport":{"provider":"twilio"}}'}),args),null);
});

test('a scoped Vapi key only affects live calls after the local test site applies its draft', async () => {
	let probes=0;
	const calls:object[]=[];
	const post:typeof postJson=async (target,headers,body)=>{
		if(target!=='https://api.vapi.ai/call') return {status:200,headers:new Headers(),body:'{"value":"temporary-token"}'};
		calls.push({target,headers,body});
		return result;
	};
	const {call} = await testApp({env,post,sampleFetch:async (target:string, init:RequestInit)=>{
		probes++;
		assert.equal(target,'https://api.vapi.ai/assistant?limit=1');
		assert.equal(new Headers(init.headers).get('Authorization'),'Bearer '+key);
		assert.equal(init.redirect,'error');
		return Response.json([{id:key}]);
	}});
	const body={revision:0,model:changes.voice_model,channel:'voice',provider:'vapi',ref:'',value:key};
	const keys=(edits:object)=>call('POST','/v1/console/keys',{...body,...edits},auth);
	assert.equal((await keys({action:'test',channel:'chat'})).status,400);
	const check=await keys({action:'test'});
	assert.equal(check.json.result,'connected');
	assert.equal(probes,1);
	assert.equal(calls.length,0);
	assert.ok(!JSON.stringify(check.json).includes(key));
	const saved=await keys({action:'save',proof:check.json.proof,until:check.json.until});
	assert.equal(saved.json.result,'saved');
	const preview={revision:0,action:'session',mode:'draft',changes:{...changes,voice_key:saved.json.id}};
	const p=await call('POST','/v1/console/voice',preview,auth);
	assert.equal(p.json.outcome,'session');
	assert.deepEqual(p.json.session,{provider:'vapi',url,sample_rate:24000,max_seconds:Math.min(120,SITE.limits.voice_minutes*60)});
	assert.ok(!JSON.stringify(p.json).includes(key));
	assert.equal(calls.length,1);
	assert.match(JSON.stringify(calls[0]),/private test/);
	assert.equal((await call('POST','/v1/voice/session',{},origin)).json.provider,'xai');
	assert.equal(calls.length,1);
	const apply=await call('POST','/v1/console?site='+SITE.domain,{revision:0,changes:preview.changes},auth);
	assert.equal(apply.status,200);
	assert.equal((await call('POST','/v1/voice/session',{},origin)).json.provider,'vapi');
	assert.equal(calls.length,2);
	assert.match(JSON.stringify(calls[1]),/Bearer fixture-vapi-private/);
	assert.doesNotMatch(JSON.stringify(calls[1]),/private test/);
});

test('an invalid Vapi key cannot create a session or reveal a provider error', async () => {
	const {call}=await testApp({env,sampleFetch:async()=>new Response(key,{status:401})});
	const body={action:'test',revision:0,model:changes.voice_model,channel:'voice',provider:'vapi',ref:'',value:key};
	const denied=await call('POST','/v1/console/keys',body,auth);
	assert.equal(denied.json.result,'denied');
	assert.ok(!JSON.stringify(denied.json).includes(key));
	assert.equal(denied.json.proof,undefined);
});

test('Vapi visitor call is origin scoped, uses site facts, enforces duration and returns no key', async () => {
	const selected={...SITE,leads:{...SITE.leads,enabled:true},voice_provider:'vapi',ai:{...SITE.ai,voice_model:'claude-haiku-5-5',voice_name:'Emma'},about:'Open on Saturdays.'};
	const calls:unknown[]=[];
	const post:typeof postJson=async (target,headers,body)=>{calls.push({target,headers,body});return result};
	const {call}=await testApp({sites:[selected],env:{VAPI_API_KEY:key},post});
	assert.equal((await call('POST','/v1/voice/session',{}, {Origin:'https://other.test'})).status,403);
	const r=await call('POST','/v1/voice/session',{assistantId:'override'},origin);
	assert.equal(r.status,200);
	assert.equal(calls.length,1);
	assert.equal(r.json.url,url);
	assert.equal(r.json.provider,'vapi');
	assert.ok(!JSON.stringify(r.json).includes(key));
	assert.match(r.headers.get('cache-control')??'',/no-store/);
	const {target,headers,body}=JSON.parse(JSON.stringify(calls[0]));
	assert.equal(target,'https://api.vapi.ai/call');
	assert.equal(headers.Authorization,'Bearer '+key);
	assert.deepEqual(body.transport.audioFormat,{format:'pcm_s16le',container:'raw',sampleRate:24000});
	assert.equal(body.assistant.model.provider,'anthropic');
	assert.equal(body.assistant.voice.voiceId,'Emma');
	assert.equal(body.assistant.maxDurationSeconds,r.json.max_seconds);
	assert.equal(body.assistant.artifactPlan.recordingEnabled,false);
	assert.equal(body.assistant.artifactPlan.transcriptPlan.enabled,false);
	assert.match(body.assistant.model.messages[0].content,/Open on Saturdays/);
	assert.doesNotMatch(body.assistant.model.messages[0].content,/capture_lead/);
	assert.equal(body.assistant.model.tools,undefined);
	assert.equal(body.assistantId,undefined);
});
