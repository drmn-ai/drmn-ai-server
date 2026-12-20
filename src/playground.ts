/**
 * A text-only owner preview. No visitor session, public endpoint, real tool handler,
 * conversation store, or reporting hook is used. Only the separate throttle is persisted.
 */
import { chatWindow, type ChatMessage, type ChatTool } from './core/brain.ts';
import { isTestMessage, TEST_REPLY } from './core/conversations.ts';
import { SiteKnowledge } from './core/knowledge.ts';
import { postJson } from './http.ts';
import { CAPTURE_LEAD_TOOL } from './leads.ts';
import { Limits } from './limits.ts';
import { LOOKUP_ORDER_TOOL } from './orders.ts';
import { siteBrain } from './site-brain.ts';
import type { SiteConfig } from './sites.ts';
import type { Cache, Db } from './store.ts';

const AGENT_PREFIX = "[The user's personal agent] ";

function history(input: unknown, agent: boolean): ChatMessage[] | null {
	if (!Array.isArray(input) || !input.length || input.length > 31 || input.length % 2 !== 1) return null;
	const messages: ChatMessage[] = [];
	for (const [i, entry] of input.entries()) {
		const role = i % 2 === 0 ? 'user' : 'assistant';
		if (entry?.role !== role || typeof entry.content !== 'string') return null;
		const text = entry.content.trim();
		if (!text || [...text].length > (role === 'user' ? 2000 : 8000)) return null;
		const content = agent && role === 'user' ? AGENT_PREFIX + text : text;
		messages.push({ role, content });
	}
	return agent ? chatWindow(messages, 30, 10) : chatWindow(messages, 16, 6);
}

export async function playground(
	site: SiteConfig,
	input: Record<string, unknown>,
	db: Db,
	cache: Cache,
	apiKey: string,
	post: typeof postJson = postJson,
): Promise<Response> {
	const { channel, scenario } = input;
	const agent = channel === 'agent';
	const messages = history(input.messages, agent);
	const agentName = input.agentName ?? 'Personal assistant';
	const pages: { title: string; url: string }[] = [];
	const blocked = new Set<string>();
	const result = (status: number, outcome: string, answer = '') => Response.json({
		domain: site.domain, model: site.ai.model, revision: input.revision, mode: input.mode, channel, outcome, answer, pages, blocked: [...blocked],
	}, { status, headers: { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
	if ((!agent && channel !== 'web') || !messages ||
		typeof agentName !== 'string' || !agentName.trim() || agentName.length > 80 || /[\r\n]/.test(agentName) ||
		(scenario !== 'normal' && scenario !== 'unavailable' && !(agent && scenario === 'handoff'))) {
		return result(400, 'invalid');
	}
	if (agent ? !site.agents : !site.chat) return result(200, 'disabled');
	if (scenario === 'unavailable') return result(200, 'unavailable', site.text.unavailable);
	if (scenario === 'handoff') return result(200, 'handoff', site.text.no_person);
	if (agent && isTestMessage(messages.at(-1)!.content.slice(AGENT_PREFIX.length))) {
		return result(200, 'validator', TEST_REPLY);
	}
	if (!apiKey) return result(503, 'disconnected');
	const limits = new Limits(cache, site.id);
	if (!(await limits.allow('playground', 20, 300)) || !(await limits.allow('playground_daily', 300, 86400))) {
		return result(429, 'limited');
	}

	// Include the same tool descriptions as website chat, with inert handlers. Never
	// dispatch arguments to a CRM, order service, lead database, or webhook.
	const tools: ChatTool[] = [];
	function simulate(spec: Omit<ChatTool, 'call'>) {
		tools.push({
			...spec,
			async call() {
				blocked.add(spec.name);
				return JSON.stringify({ saved: false, delivered: false, message: 'Preview only. No action was taken and no customer records were accessed.' });
			},
		});
	}
	if (!agent && site.leads.enabled) simulate(CAPTURE_LEAD_TOOL);
	if (!agent && site.orders.url) simulate(LOOKUP_ORDER_TOOL);

	const knowledge = new SiteKnowledge(db, site.id, site.name, site.website, { about: site.about, skip_pages: site.skip_pages });
	const deadline = Date.now() + 21000;
	const brain = siteBrain(site, {
		overview: () => knowledge.overview(),
		async search(query, limit) {
			const hits = await knowledge.search(query, limit);
			for (const { title, url } of hits) pages.push({ title, url });
			return hits;
		},
	}, apiKey, async (url, headers, body) => {
		const ms = deadline - Date.now();
		return ms > 0 ? post(url, headers, body, ms) : null;
	});
	try {
		const answer = (await brain.reply(messages, agent
			? { channel: 'agent', agent: agentName.trim(), human: false, direct: false }
			: { channel: 'web', tools })).trim();
		if (answer) return result(200, 'model', answer);
	} catch {
		// Keep provider details private and make the fallback explicit in the console.
	}
	return result(200, 'fallback', site.text.unavailable);
}
