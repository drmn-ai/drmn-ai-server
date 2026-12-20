import { SiteKnowledge } from './core/knowledge.ts';
/** Owner-only controlled comparison. Each participant uses the same isolated preview as the Playground. */
import { randomBytes } from 'node:crypto';
import { chatProvider } from './providers.ts';
import { postJson } from './http.ts';
import { isTestMessage } from './core/conversations.ts';
import { isProfile, readReport, sharedFollowUp } from './shopper.ts';
import { write, type Turn } from './guest-agent.ts';
import { playground } from './playground.ts';
import { meter, type Usage } from './cost.ts';
import { Limits } from './limits.ts';
import { now, type Db, type Cache } from './store.ts';
import type { SiteConfig } from './sites.ts';

type Participant = { site: SiteConfig; apiKey: string };
type Deps = { db: Db; cache: Cache; post?: typeof postJson; defer: (job: () => Promise<void>) => void };
type Row = {
	provider: string;
	model: string;
	stage: string;
	replies: { text: string; ms: number }[];
	report?: ReturnType<typeof readReport>;
	score?: number;
	usage?: Usage;
	review?: Usage;
};
type Run = {
	id: string;
	revision: number;
	mode: string;
	state: string;
	started: number;
	expires: number;
	profile: string;
	goal: string;
	reviewer: string;
	reviewProvider: string;
	questions: string[];
	rows: Row[];
	shopper?: Usage;
	reason?: string;
};

export async function comparison(
	site: SiteConfig,
	input: Record<string, unknown>,
	apiKey: string | undefined,
	resolve: (provider: string, model: string, ref: string) => Participant | null,
	deps: Deps
) {
	const { action, revision, mode, goal, profile, models, shopperModel } = input;
	const { db, cache } = deps;
	const send = deps.post ?? postJson;
	const reply = (body: object, status = 200) =>
		Response.json({ domain: site.domain, ...body }, { status, headers: { 'Cache-Control': 'private, no-store' } });
	const invalid = () => reply({ field: 'models' }, 400);
	if (typeof revision !== 'number' || typeof mode !== 'string') return invalid();
	const id = action === 'start' ? randomBytes(24).toString('base64url') : input.id;
	if (typeof id !== 'string' || !/^[\w-]{32}$/.test(id)) return invalid();
	const key = 'compare:' + site.domain + ':' + id;
	const patch = async (body: object) =>
		(await db.run(
			"UPDATE kv SET v=v || (?::text)::jsonb WHERE k=? AND expires>? AND v->>'revision'=? AND v->>'state'='running'",
			[JSON.stringify(body), key, now(), String(revision)]
		)) === 1;
	if (action === 'status' || action === 'cancel') {
		if (action === 'cancel') await patch({ state: 'cancelled' });
		let run = await cache.get<Run>(key);
		if (!run || run.revision !== revision) return reply({ state: 'expired' });
		if (run.state === 'running' && now() - run.started > 230) {
			await patch({ state: 'failed', reason: 'timeout' });
			run = await cache.get<Run>(key);
		}
		return reply(run ?? { state: 'expired' });
	}
	if (
		action !== 'start' ||
		!isProfile(profile) ||
		typeof goal !== 'string' ||
		!goal.trim() ||
		goal.length > 600 ||
		isTestMessage(goal) ||
		typeof shopperModel !== 'string' ||
		!shopperModel ||
		!Array.isArray(models) ||
		models.length < 2 ||
		models.length > 4
	)
		return invalid();
	const channel = profile === 'comparing' ? 'agent' : 'web';
	if (!apiKey || (channel === 'web' ? !site.chat : !site.agents)) return invalid();
	const distinct = new Set<string>();
	const participants: Participant[] = [];
	for (const spec of models) {
		if (!spec || typeof spec.provider !== 'string' || typeof spec.model !== 'string' || typeof spec.ref !== 'string')
			return invalid();
		const tag = JSON.stringify([spec.provider, spec.model]);
		if (distinct.has(tag)) return invalid();
		distinct.add(tag);
		const item = resolve(spec.provider, spec.model, spec.ref);
		if (!item) return invalid();
		participants.push(item);
	}
	const limits = new Limits(cache, site.id);
	const allow = async () =>
		(await limits.allow('playground', 20, 300)) && (await limits.allow('playground_daily', 300, 86400));
	if (!(await allow())) return reply({ reason: 'limited' }, 429);
	const run: Run = {
		id,
		revision,
		mode,
		profile,
		goal: goal.trim(),
		reviewer: shopperModel,
		reviewProvider: chatProvider(site),
		state: 'running',
		started: now(),
		expires: now() + 900,
		questions: [],
		rows: participants.map((p) => ({
			provider: chatProvider(p.site),
			model: p.site.ai.model,
			stage: 'waiting',
			replies: [],
		})),
	};
	await cache.set(key, run, 900);
	const initial = reply(run);
	deps.defer(async () => {
		// Serialize snapshots so a slower database write cannot erase another participant's progress.
		let saving = Promise.resolve(true);
		const save = () => {
			const snapshot = structuredClone(run);
			saving = saving.then((active) => (active ? patch(snapshot) : false));
			return saving;
		};
		const audit = {
			profile,
			channel,
			mode,
			provider: run.reviewProvider,
			model: site.ai.model,
			shopperModel,
			signed: false,
		};
		const reviewer = { site, apiKey, goal: run.goal, audit };
		const failure = (error: unknown, other: string) =>
			error instanceof Error && error.message === 'limited' ? 'limited' : other;
		try {
			const shopper = meter(run.reviewProvider, shopperModel, send);
			const prompts: Turn[] = [];
			for (let i = 0; i < 2; i++) {
				if (i && !(await allow())) throw Error('limited');
				const question = await write({ ...reviewer, post: shopper.post }, prompts, [], true);
				const text = i ? sharedFollowUp(run.questions[0], question) : question;
				if (text === run.questions[0]) throw Error('duplicate');
				run.questions.push(text);
				prompts.push({ speaker: 'guest', text, ms: 0 });
				run.shopper = shopper.usage;
				if (!(await save())) return;
			}
			// All reviewers get the same evidence, selected by the goal and shared questions.
			const index = new SiteKnowledge(db, site.id, site.name, site.website, { about: '', skip_pages: site.skip_pages });
			const passages = await index.reviewPassages([run.goal, ...run.questions], []);
			await Promise.all(
				participants.map(async (p, i) => {
					const row = run.rows[i];
					const turns: Turn[] = [];
					const answer = meter(row.provider, row.model, send);
					const review = meter(run.reviewProvider, shopperModel, send);
					try {
						for (const text of run.questions) {
							row.stage = 'answering';
							if (!(await save())) return;
							turns.push({ speaker: 'guest', text, ms: 0 });
							const start = Date.now();
							const response = await playground(
								p.site,
								{
									mode,
									revision,
									channel,
									scenario: 'normal',
									messages: turns.map((t) => ({
										role: t.speaker === 'guest' ? 'user' : 'assistant',
										content: t.text,
									})),
								},
								db,
								cache,
								p.apiKey,
								answer.post
							);
							const ms = Date.now() - start;
							if (response.status === 429) throw Error('limited');
							const result = await response.json();
							if (result.outcome !== 'model') throw Error('answer');
							row.replies.push({ text: result.answer, ms });
							turns.push({ speaker: 'doorman', text: result.answer, ms });
							row.usage = answer.usage;
						}
						row.stage = 'reviewing';
						if (!(await save())) return;
						if (!(await allow())) throw Error('limited');
						// Omit model identity, timing and cost from the review.
						row.report = readReport(
							await write({ ...reviewer, post: review.post }, turns, passages, true),
							passages,
							[row.replies[0].text, row.replies[1].text]
						);
						row.score = row.report.findings.reduce(
							(sum, f) => sum + (f.status === 'clear' ? 2 : f.status === 'partial' ? 1 : 0),
							0
						);
						row.stage = 'done';
					} catch (error) {
						row.stage = failure(error, row.replies.length === 2 ? 'review_failed' : 'answer_failed');
					}
					if (answer.usage.requests) row.usage = answer.usage;
					if (review.usage.requests) row.review = review.usage;
					await save();
				})
			);
			run.state = 'complete';
			await save();
		} catch (error) {
			await patch({ state: 'failed', reason: failure(error, 'questions') });
		}
	});
	return initial;
}
