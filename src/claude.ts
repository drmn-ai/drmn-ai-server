/** Translate the shared chat and tool contract only at Anthropic's native Messages endpoint. */
import type { postJson } from './http.ts';

export const CLAUDE_BASE = 'https://api.anthropic.com/v1';
export const CLAUDE_MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'];
type Tool = { name: string; description: string; parameters: object };
type Message = {
	role: string;
	content: string | null;
	tool_call_id?: string;
	tool_calls?: { id: string; function: { name: string; arguments: string } }[];
	anthropic_content?: string;
};
type Chat = {
	model: string;
	messages: Message[];
	max_tokens?: number;
	tools?: { function: Tool }[];
	tool_choice?: unknown;
};
type Turn = { role: string; content: string | object[] };

/** Claude's own turn as it came back, when it holds exactly the tool calls kept for it. */
function ownTurn(m: Message): object[] | null {
	if (typeof m.anthropic_content !== 'string') return null;
	let blocks: unknown;
	try {
		blocks = JSON.parse(m.anthropic_content);
	} catch {
		return null;
	}
	if (!Array.isArray(blocks) || blocks.some((b) => b === null || typeof b !== 'object')) return null;
	const sent = blocks
		.filter((b) => b.type === 'tool_use')
		.map((b) => String(b.id ?? ''))
		.sort();
	const kept = (m.tool_calls ?? []).map((c) => c.id).sort();
	return sent.length && sent.join('\n') === kept.join('\n') ? blocks : null;
}

function toolInput(args: string): object {
	try {
		const value = JSON.parse(args);
		return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
	} catch {
		return {};
	}
}

export function chatTransport(post: typeof postJson): typeof postJson {
	return async (url, headers, body, timeout) => {
		if (url !== CLAUDE_BASE + '/chat/completions') return post(url, headers, body, timeout);
		const chat = body as Chat;
		const preset = CLAUDE_MODELS.includes(chat.model);
		const system: string[] = [];
		const messages: Turn[] = [];
		for (const m of chat.messages) {
			if (m.role === 'system') {
				// On the preset models the pages for the latest question stay after it, so the start repeats and is cached.
				if (preset && m.content && messages.at(-1)?.role === 'user')
					messages.push({ role: 'system', content: m.content });
				else if (m.content) system.push(m.content);
				continue;
			}
			const role = m.role === 'assistant' ? 'assistant' : 'user';
			if (!messages.length && role === 'assistant') continue; // A conversation may not start with Claude's turn.
			const own = role === 'assistant' ? ownTurn(m) : null;
			if (own) {
				messages.push({ role, content: own });
				continue;
			}
			if (messages.at(-1)?.role !== role) messages.push({ role, content: [] });
			const blocks = messages.at(-1)!.content as object[];
			if (m.role === 'tool') blocks.push({ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content });
			else if (m.content) blocks.push({ type: 'text', text: m.content });
			for (const call of m.tool_calls ?? [])
				blocks.push({
					type: 'tool_use',
					id: call.id,
					name: call.function.name,
					input: toolInput(call.function.arguments),
				});
		}
		const res = await post(
			CLAUDE_BASE + '/messages',
			{
				'x-api-key': headers.Authorization.slice(7),
				'anthropic-version': '2026-10-21',
			},
			{
				model: chat.model,
				max_tokens: chat.max_tokens || 4096,
				// A turn with nothing in it is refused, so it is left out.
				messages: messages.filter((m) => m.role === 'system' || typeof m.content === 'string' || m.content.length),
				// Lets the next turn read the instructions and history at the cached rate.
				cache_control: { type: 'ephemeral' },
				...(system.length ? { system: system.join('\n\n') } : {}),
				...(preset ? { output_config: { effort: 'low' } } : {}),
				...(chat.tools?.length
					? {
							tools: chat.tools.map(({ function: t }) => ({
								name: t.name,
								description: t.description,
								input_schema: t.parameters,
							})),
						}
					: {}),
				...(chat.tool_choice === 'none' && chat.tools?.length ? { tool_choice: { type: 'none' } } : {}),
			},
			timeout
		);
		if (res?.status !== 200) return res;
		const raw = JSON.parse(res.body);
		if (
			!Array.isArray(raw.content) ||
			['refusal', 'pause_turn', 'model_context_window_exceeded'].includes(raw.stop_reason)
		)
			return null;
		const text: string[] = [],
			calls: object[] = [];
		for (const block of raw.content) {
			if (block.type === 'text' && typeof block.text === 'string') text.push(block.text);
			if (block.type === 'tool_use' && raw.stop_reason === 'tool_use')
				calls.push({
					type: 'function',
					id: block.id,
					function: { name: block.name, arguments: JSON.stringify(block.input) },
				});
		}
		return {
			...res,
			body: JSON.stringify({
				choices: [
					{
						message: {
							content: text.join('\n'),
							tool_calls: calls,
							// Sent back as is with the tool results, so Claude keeps the reasoning behind these calls.
							...(calls.length ? { anthropic_content: JSON.stringify(raw.content) } : {}),
						},
						finish_reason: raw.stop_reason === 'max_tokens' ? 'length' : calls.length ? 'tool_calls' : 'stop',
					},
				],
			}),
		};
	};
}
