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
};
type Chat = { model: string; messages: Message[]; max_tokens?: number; tools?: { function: Tool }[] };

export function chatTransport(post: typeof postJson): typeof postJson {
	return async (url, headers, body, timeout) => {
		if (url !== CLAUDE_BASE + '/chat/completions') return post(url, headers, body, timeout);
		const chat = body as Chat;
		const system: string[] = [];
		const messages: { role: string; content: object[] }[] = [];
		for (const m of chat.messages) {
			if (m.role === 'system') {
				if (m.content) system.push(m.content);
				continue;
			}
			const role = m.role === 'assistant' ? 'assistant' : 'user';
			if (messages.at(-1)?.role !== role) messages.push({ role, content: [] });
			const blocks = messages.at(-1)!.content;
			if (m.role === 'tool') blocks.push({ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content });
			else if (m.content) blocks.push({ type: 'text', text: m.content });
			for (const call of m.tool_calls ?? [])
				blocks.push({
					type: 'tool_use',
					id: call.id,
					name: call.function.name,
					input: JSON.parse(call.function.arguments),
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
				messages,
				...(system.length ? { system: system.join('\n\n') } : {}),
				...(CLAUDE_MODELS.includes(chat.model) ? { output_config: { effort: 'low' } } : {}),
				...(chat.tools?.length
					? {
							tools: chat.tools.map(({ function: t }) => ({
								name: t.name,
								description: t.description,
								input_schema: t.parameters,
							})),
						}
					: {}),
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
						message: { content: text.join('\n'), tool_calls: calls },
						finish_reason: raw.stop_reason === 'max_tokens' ? 'length' : calls.length ? 'tool_calls' : 'stop',
					},
				],
			}),
		};
	};
}
