import { setTimeout as sleep } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { askAgent, type Transport } from './agent-bridge.ts';
import type { Credentials } from './provider-keys.ts';
import { chatProvider } from './providers.ts';
import { isProfile } from './shopper.ts';
import { runGuest, type Turn, type GuestDeps } from './guest-agent.ts';
import type { postJson } from './http.ts';
import { isTestMessage } from './core/conversations.ts';
import { sha256, type Json } from './core/jose.ts';
import { Limits } from './limits.ts';
import type { SiteConfig } from './sites.ts';
import { now, type Db, type Cache } from './store.ts';

const valid = (id: unknown): id is string => typeof id === 'string' && /^[\w-]{32}$/.test(id);
const runKey = (site: SiteConfig, id: string) => 'agent-test:' + site.domain + ':' + sha256(id);
const headers = { 'Cache-Control': 'private, no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' };
type Run = {
	via?: string; started?: number; reviewStarted?: number; next?: string; turns?: Turn[];
	audit?: GuestDeps['audit']; goal?: string; receipt?: string;
	state: 'waiting' | 'asking' | 'answered' | 'failed' | 'cancelled'; revision: number; expires: number;
};

export function agentTests(db: Db, cache: Cache, send: Transport, defer: (work: () => Promise<void>) => void,
	env: Record<string, string | undefined>, post?: typeof postJson) {
	// The same conditional write claims and cancels a test. Tabs, retries and link previews cannot spend it twice.
	async function transition(key: string, from: Run['state'], revision: number, patch: Json) {
		return await db.run(
			`UPDATE kv SET v=v || (?::text)::jsonb WHERE k=? AND expires>? AND v->>'state'=? AND v->>'revision'=?`,
			[JSON.stringify(patch), key, now(), from, String(revision)],
		) === 1;
	}

	async function manage(site: SiteConfig, data: Json, keys: Credentials) {
		const apiKey = keys.chat ?? env[site.ai.api_key_env];
		const { action, id, revision } = data;
		const reply = (body: Json, status = 200) => Response.json({ domain: site.domain, ...body }, { status, headers });
		const limits = new Limits(cache, site.id);
		const allow = async () => await limits.allow('playground', 20, 300) && await limits.allow('playground_daily', 300, 86400);
		const shopper = action === 'shopper';
		if ((data.mode !== 'published' && !((shopper || action === 'review') && data.mode === 'draft')) || typeof revision !== 'number') return reply({}, 400);
		if (action === 'start' || action === 'guest' || action === 'invite' || shopper) {
			const profile = shopper && isProfile(data.profile) ? data.profile : undefined;
			if (shopper && !profile) return reply({}, 400);
			const channel = profile && profile !== 'comparing' ? 'web' : 'agent';
			if (channel === 'web' ? !site.chat : !site.agents) return reply({}, 409);
			const guest = action === 'guest' || shopper;
			const audit = profile ? {
				profile, channel, mode: data.mode, provider: chatProvider(site), keyRef: keys.chatRef, model: site.ai.model,
				shopperModel: typeof data.shopperModel === 'string' ? data.shopperModel : site.ai.model,
				signed: channel === 'agent' && data.mode === 'published',
			} : undefined;
			const goal = publicQuestion(data.goal);
			if (guest && !apiKey) return reply({}, 503);
			if (guest && !goal) return reply({}, 400);
			// A share sheet must open in the original click, before an asynchronous request can finish.
			// The owner UI supplies a random reference. An existing reference can never be overwritten.
			const ref = action === 'invite' ? id : randomBytes(24).toString('base64url');
			if (!valid(ref)) return reply({}, 400);
			if (!await allow()) return reply({}, 429);
			const key = runKey(site, ref);
			const run = { expires: now() + 900, revision, ...(guest ?
				{ state: 'asking', via: 'guest', turns: [], goal, next: audit && !audit.signed ? 'guest' : 'discovery', started: now(), audit } :
				{ state: 'waiting' }) };
			if (!await db.run('INSERT INTO kv (k,v,expires) VALUES (?,(?::text)::jsonb,?) ON CONFLICT (k) DO NOTHING',
				[key, JSON.stringify(run), run.expires])) return reply({}, 409);
			if (guest && apiKey) {
				defer(() => runGuest({ site, revision, goal, cache, send, apiKey, post, allow, db, audit,
					update: patch => transition(key, 'asking', revision, patch) }));
			}
			return reply({ ...run, id: ref });
		}
		if (!valid(id) || !['status','cancel','relay','review'].includes(String(action))) return reply({}, 400);
		if (action === 'relay') {
			if (!site.agents) return reply({}, 409);
			const question = publicQuestion(data.question);
			if (!question) return reply({}, 400);
			const claimed = await claim(site, id, revision, question, 'relay');
			if (claimed) defer(async () => { await claimed(); });
		}
		const key = runKey(site, id);
		if (action === 'cancel') await transition(key, 'waiting', revision, { state: 'cancelled' });
		let run = await cache.get<Run>(key);
		if (action === 'review' && run?.revision === revision && run.state === 'failed') {
			// Resume only the last step. The console has checked the model against the current
			// allowlist. Neither a new goal nor a client-supplied transcript can replace evidence.
			const { audit, turns, goal, receipt } = run;
			if (!audit || !goal || turns?.length !== 4 || audit.shopperModel !== data.shopperModel ||
				audit.mode !== data.mode || audit.provider !== chatProvider(site) || (audit.keyRef ?? '') !== keys.chatRef || audit.model !== site.ai.model ||
				(audit.signed && !receipt)) return reply({}, 400);
			if (!apiKey) return reply({}, 503);
			if (!await transition(key, 'failed', revision, {
				state: 'asking', next: 'report', reason: null, reviewStarted: now(),
			})) return reply({}, 409);
			defer(async () => {
				const update = (patch: Json) => transition(key, 'asking', revision, patch);
				if (!await allow()) {
					await update({ state:'failed', reason:'limited', next:null });
					return;
				}
				await runGuest({ site, revision, goal, cache, send, apiKey, post, allow, db, audit, update }, { turns, receipt });
			});
			run = await cache.get<Run>(key);
		}
		// One bounded read waits for a change across instances. No provider calls or database
		// connections are held while sleeping. Stop, failure and expiry return immediately.
		const deadline = Date.now() + 9500;
		while (action === 'status' && run?.revision === revision && (run.state === 'waiting' || run.state === 'asking') &&
			data.seen === [run.state, run.next, run.turns?.length ?? 0].join('/') && Date.now() < deadline) {
			await sleep(run.state === 'waiting' ? 1900 : 950);
			run = await cache.get<Run>(key);
		}
		if (run?.state === 'asking' && run.via === 'guest' && (action === 'cancel' || (run.reviewStarted ?? run.started ?? 0) + 240 < now())) {
			await transition(key, 'asking', revision, { state: action === 'cancel' ? 'cancelled' : 'failed', next: null, reason: 'network' });
			run = await cache.get<Run>(key);
		}
		return run && run.revision === revision ? reply({ ...run }) : reply({ state: 'expired' });
	}

	async function ask(site: SiteConfig, revision: number, request: Request) {
		const fail = (status: number) => Response.json({ error: 'Test unavailable' }, { status, headers });
		if (!site.agents || request.headers.get('origin') !== 'https://' + site.domain ||
			request.headers.get('content-type') !== 'application/json') return fail(403);
		if (Number(request.headers.get('content-length')) > 4096) return fail(413);
		const body = await request.text();
		if (Buffer.byteLength(body) > 4096) return fail(413);
		let data;
		try { data = JSON.parse(body); } catch { return fail(400); }
		const question = publicQuestion(data?.question);
		if (!valid(data?.id) || !question) return fail(400);
		const claimed = await claim(site, data.id, revision, question, 'browser');
		if (!claimed) return fail(410);
		const result = await claimed();
		return result ? Response.json({ answer: result.answer, receipt: result.receipt }, { headers }) : fail(502);
	}

	function publicQuestion(input: unknown) {
		const text = typeof input === 'string' ? input.trim() : '';
		return text && text.length <= 600 && !isTestMessage(text) ? text : '';
	}

	async function claim(site: SiteConfig, id: string, revision: number, question: string, via: 'browser' | 'relay') {
		const key = runKey(site, id);
		if (!await transition(key, 'waiting', revision, { state: 'asking', question, via })) return null;
		return async () => {
			const start = Date.now();
			try {
				const result = await askAgent(site, revision, question, cache, send);
				await cache.set(key, { state: 'answered', revision, question, via, ...result, ms: Date.now() - start, expires: now() + 900 }, 900);
				return result;
			} catch (error) {
				const reason = error instanceof Error && ['discovery', 'session', 'answer'].includes(error.message) ? error.message : 'network';
				await transition(key, 'asking', revision, { state: 'failed', reason });
				return null;
			}
		};
	}
	return { manage, ask };
}

// Test traffic lives under a reserved prefix (configured site IDs cannot contain a colon).
// Purge the protocol log alongside expired test receipts during daily maintenance.
export async function purgeAgentTests(db: Db) {
	await db.run(`WITH old AS (SELECT id FROM conversations WHERE site LIKE 'playground:%' AND updated_at < ?),
		removed_events AS (DELETE FROM events USING old WHERE conversation_id=old.id),
		removed_requests AS (DELETE FROM requests USING old WHERE conversation_id=old.id)
		DELETE FROM conversations USING old WHERE conversations.id=old.id`, [now() - 1800]);
}

export function agentPage() {
	const nonce = randomBytes(18).toString('base64');
	return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Ask the doorman · Playground</title>
<style nonce="${nonce}">
*{box-sizing:border-box}body{margin:0;background:#0d1120;color:#f9f1e6;font:16px/1.55 system-ui;display:grid;min-height:100svh;place-items:center;padding:20px}
main{background:#171d30;border:1px solid #333b52;width:min(100%,560px);padding:clamp(20px,5vw,36px);border-radius:20px}
small,strong{color:#e3c47d}h1{font: bold 32px Georgia;margin:12px 0}p{color:#c0c9dc}
textarea,input,button{display:block;width:100%;border-radius:10px;font:inherit;padding:12px;margin:8px 0 16px}
textarea,input{background:#0d1120;color:inherit;border:1px solid #55647f}button{background:#e3c47d;color:#0d1120;font-weight:bold;border:0;cursor:pointer}
#reply{white-space:pre-wrap;overflow-wrap:anywhere}button:disabled{opacity:.6}
</style></head><body><main>
<small>DOORMAN.AI · PLAYGROUND</small><h1>Ask the doorman</h1>
<strong id="site"></strong>
<form><p>One public question. Leave out personal details. Only the site owner can see this test in the Playground.</p>
<label id="manual">Test reference<input autocomplete="off" required pattern="[a-zA-Z0-9_-]{32}"></label>
<label>Question<textarea required maxlength="600" rows="4"></textarea></label>
<button>Ask doorman</button></form>
<section aria-live="polite"><p id="reply"></p><strong id="receipt"></strong></section></main>
<script nonce="${nonce}">
const find=s=>document.querySelector(s), form=find('form'), ref=find('input'), query=find('textarea'), submit=find('button'), reply=find('#reply');
find('#site').textContent=location.hostname;
window.addEventListener('hashchange',()=>location.reload());
const id=location.hash.slice(1);
if(/^[a-zA-Z0-9_-]{32}$/.test(id)){ref.value=id;find('#manual').hidden=true;}
async function ask(question){
 if(submit.disabled || !ref.checkValidity() || typeof question!=='string' || !question.trim() || question.length>600) return 'Check the test reference and question.';
 query.value=question; submit.disabled=true; query.readOnly=true; reply.textContent='Waiting for the doorman…';
 try {
  const res=await fetch('/agent-test/ask',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'omit',body:JSON.stringify({id:ref.value,question})});
  if(!res.ok) throw Error(res.status===410?'This test was used, cancelled or expired.':'The doorman could not complete the test.');
  const result=await res.json();
  form.hidden=true;
  reply.textContent=result.answer;
  find('#receipt').textContent='Receipt '+result.receipt;
  return JSON.stringify(result);
 } catch(e) {reply.textContent=e.message+' Request a new link from the Playground.'; return reply.textContent;}
}
form.onsubmit=e=>{e.preventDefault();ask(query.value)};
const context=document.modelContext || navigator.modelContext;
if(ref.value && context?.registerTool) context.registerTool({
 name:'ask_doorman',description:'Ask this site’s doorman one public question. Returns an answer and a receipt. No personal information.',
 inputSchema:{type:'object',properties:{question:{type:'string',minLength:1,maxLength:600}},required:['question'],additionalProperties:false},
 execute:async ({question})=>({content:[{type:'text',text:await ask(question)}]})
});
</script></body></html>`, { headers: { ...headers, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy':
		`default-src 'none'; connect-src 'self'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` } });
}
