import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SITE, testApp} from './helpers.ts';

const env = {
	DOORMAN_CONTROL_HOSTS:SITE.domain, DOORMAN_CONTROL_KEY:'only-test-controls-'.repeat(3),
	OPENAI_API_KEY:'test-openai', GEMINI_API_KEY:'test-gemini', DEEPGRAM_API_KEY:'test-deepgram',
};
const auth = { Authorization:'Bearer '+env.DOORMAN_CONTROL_KEY };
const path='/v1/console/voice';
const body = {action:'session', revision:0, mode:'draft', changes:{voice_name:'ara'}};

test('only authorized, current voice previews work, with no publication or visitor usage',async()=>{
	const {call,provider} = await testApp({env});
	const read = async () => (await call('GET','/v1/console',undefined,auth)).json;
	const before = await read();
	const run = (changes={})=>call('POST',path,{...body,...changes},auth);
	assert.notEqual((await call('POST',path,body)).status,200);
	for(const bad of [{changes:{voice_name:'unknown'}},{mode:'published'},{action:['session']},{action:'send'}])
		assert.equal((await run(bad)).status,400);
	assert.equal((await run({revision:1})).status,409);
	assert.equal((await run({changes:{voice:false}})).json.outcome,'disabled');
	assert.equal(provider.calls.length,0);
	const draft=await run();
	assert.equal(draft.json.voice,'ara');
	assert.equal(draft.json.outcome,'session');
	assert.match(String(draft.headers.get('cache-control')), /no-store/);
	assert.match(JSON.stringify(draft.json.session),/ephemeral-token/);
	assert.doesNotMatch(JSON.stringify(draft.json.session),/test-key|capture_lead/);
	assert.equal((await run({mode:'published',changes:{}})).json.voice,SITE.ai.voice_name);
	assert.equal((await run({action:'search',query:'wedding'})).json.outcome,'search');
	for(let i=0;i<6;++i) await run();
	assert.equal((await run()).status,429);
	assert.deepEqual(await read(),before);
});

test('samples send fixed text only and calls get scoped credentials and read-only search',async()=>{
	const calls:string[]=[];
	const sampleFetch = async(url:string, init:RequestInit) => {
		calls.push(url);
		assert.match(String(init.body),/Thanks for stopping by/);
		assert.doesNotMatch(String(init.body),/private words/);
		assert.equal(init.redirect,'error');
		if (url.includes('googleapis')) return Response.json({candidates:[{content:{parts:[{inlineData:{data:'AAAAAA=='}}]}}]});
		return new Response('ID3-fake');
	};
	const post=async()=>({status:200,headers:new Headers(),body:JSON.stringify({value:'temporary',access_token:'temporary',name:'temporary'})});
	const {call}=await testApp({env, sampleFetch, post});
	for(const [voice_provider,voice_name,voice_model,host] of [
		['xai','ara','grok-voice-3.0','api.x.ai'],
		['openai','cedar','gpt-realtime-1.5','api.openai.com'],
		['gemini','Puck','gemini-3.8-live','generativelanguage.googleapis.com'],
		['deepgram','aura-2-apollo-en','nova-3','api.deepgram.com'],
	]) {
		const draft={...body,changes:{voice_provider,voice_name,voice_model}};
		const sample=await call('POST',path,{...draft,action:'sample',text:'private words'},auth);
		assert.equal(sample.json.outcome,'sample',JSON.stringify(sample.json));
		assert.equal(sample.json.type,voice_provider==='gemini'?'audio/wav':'audio/mpeg');
		assert.equal(new URL(calls.at(-1)!).hostname,host);
		const session=await call('POST',path,draft,auth);
		assert.equal(session.json.outcome,'session');
		const info=JSON.stringify(session.json.session);
		assert.match(info,/search_site/);
		assert.match(info,/temporary/);
		assert.match(info,/"max_seconds":120/);
		assert.doesNotMatch(info,/test-key|test-openai|test-gemini|test-deepgram/);
	}
});

test('upstream errors cannot pass the provider response to Admin',async()=>{
	const {call}=await testApp({env,sampleFetch:async()=>new Response('sensitive',{status:403})});
	const {json}=await call('POST',path,{...body,action:'sample'},auth);
	assert.equal(json.outcome,'denied');
	assert.doesNotMatch(JSON.stringify(json),/sensitive/);
});
