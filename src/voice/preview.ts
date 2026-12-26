/** Owner-only voice Playground. No widget counters, visitor sessions or write tools. */
import { SiteKnowledge } from '../core/knowledge.ts';
import { Limits } from '../limits.ts';
import { postJson } from '../http.ts';
import { providerFields, urls, voiceKey } from '../providers.ts';
import { siteBrain } from '../site-brain.ts';
import type { SiteConfig } from '../sites.ts';
import type { Db, Cache } from '../store.ts';
import { grantDeepgramToken, deepgramProtocols, deepgramSettings, DEEPGRAM_SAMPLE_RATE } from './deepgram.ts';
import { geminiTools, realtimeSession } from './realtime.ts';
import { vapiSession } from './vapi.ts';
import { voiceSample, type OpenAISampleSocket } from './samples.ts';

const search = {
	type:'function' as const, name:'search_site', description:'Search public pages of this website for the answer.',
	parameters:{ type:'object', properties:{ query:{ type:'string', description:'A few keywords' } }, required:['query'] },
};

type PreviewDeps = {db:Db; cache:Cache; post?:typeof postJson; sampleFetch?:typeof fetch; sampleSocket?:OpenAISampleSocket};
export async function voicePreview(site:SiteConfig, input:Record<string,unknown>, deps:PreviewDeps,
	env:Record<string,string | undefined>, override?:string) {
	const { action, revision, mode } = input;
	const { voice_provider:provider, voice_name:voice, voice_model:model } = providerFields(site);
	const reply = (result:object,status=200) => Response.json({domain:site.domain, revision, mode, provider, model, voice, ...result},
		{status, headers:{'Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}});
	const limits = new Limits(deps.cache,site.id);
	const limited = () => reply({outcome:'limited'},429);
	if (typeof action !== 'string' || !['session','sample','search'].includes(action)) return reply({outcome:'invalid'},400);
	if (action !== 'sample' && !site.voice) return reply({outcome:'disabled'});
	const key = override ?? env[provider === 'deepgram' ? 'DEEPGRAM_API_KEY' : voiceKey(site,provider)]?.trim();
	if (!key) return reply({outcome:'missing'});
	if (action === 'sample') {
		if (provider === 'vapi') return reply({outcome:'unavailable'});
		if (!await limits.allow('voice_sample',24,300) || !await limits.allow('voice_sample_daily',120,86400)) return limited();
		return reply(await voiceSample(provider,voice,key,deps.sampleFetch,deps.sampleSocket));
	}
	const knowledge = new SiteKnowledge(deps.db,site.id,site.name,site.website,{about:site.about,skip_pages:site.skip_pages});
	if (action === 'search') {
		if (typeof input.query !== 'string' || input.query.length > 400) return reply({outcome:'invalid'},400);
		if (!await limits.allow('voice_preview_search',40,300)) return limited();
		const query = input.query.trim().slice(0,200);
		return reply({outcome:'search', pages:query ? await knowledge.search(query,3) : []});
	}
	if (!await limits.allow('voice_preview',8,300) || !await limits.allow('voice_preview_daily',40,86400)) return limited();
	const maxSeconds = Math.min(site.limits.voice_minutes * 60,120);
	const post = deps.post ?? postJson;
	// Only build the system prompt. No chat call or fallback to a chat model.
	const brain = siteBrain({...site, leads:{...site.leads,enabled:false}},knowledge,'',post);
	if (provider === 'vapi') {
		const session = await vapiSession(post, {
			apiKey:key, model, voice, greeting:site.text.greeting, maxSeconds,
			allowedModels:site.ai.voice_models,
			instructions:(await brain.system({channel:'voice'})) + '\nThis is a private test.',
		});
		return session ? reply({outcome:'session',session}) : reply({outcome:'unavailable'});
	}
	const instructions = (await brain.system({channel:'voice'})) +
		'\n\nSearch the public site with search_site when needed. This is a private test. Never collect contact details, take actions or claim a request was sent.';
	try {
		if (provider === 'deepgram') {
			const token = await grantDeepgramToken(post,key,site.deepgram.endpoint);
			if (!token) return reply({outcome:'unavailable'});
			return reply({outcome:'session', session:{
				provider, token, url:site.deepgram.endpoint, protocols:deepgramProtocols(token),
				max_seconds:maxSeconds, sample_rate:DEEPGRAM_SAMPLE_RATE,
				settings:deepgramSettings(site.deepgram,instructions,site.text.greeting),
			}});
		}
		const session = await realtimeSession(post,{
			provider, apiKey:key, baseUrl:urls[provider], model, voice, instructions, tools:[search], maxSeconds,
		});
		if (!session) return reply({outcome:'unavailable'});
		if (provider === 'gemini') {
			session.setup = {...session.setup as object, systemInstruction:{parts:[{text:instructions}]}, tools:geminiTools([search])};
			delete session.session;
		}
		return reply({outcome:'session',session});
	} catch { return reply({outcome:'unavailable'}); }
}
