import type { postJson } from './http.ts';

// Standard text API list prices per million tokens, in USD. See README for sources.
// The provider is part of the key. A custom endpoint with a familiar model ID may bill differently.
type Rates = [input: number, cached: number, output: number];
const rates: Record<string, Record<string, Rates>> = {
	xai: { 'grok-4.7': [2, 0.5, 6], 'grok-4.6': [2, 0.5, 6], 'grok-4.3': [1.25, 0.2, 2.5] },
	openai: {
		'gpt-6.3-astra': [8, 0.4, 40],
		'gpt-6.2-sol': [2, 0.1, 10],
		'gpt-6-luna': [0.1, 0.01, 0.5],
		'gpt-5.5': [5, 0.5, 30],
		'gpt-5.4-mini': [0.75, 0.075, 4.5],
	},
	anthropic: {
		'claude-haiku-5-5': [0.1, 0.01, 0.5],
		'claude-sonnet-5-5': [2, 0.1, 10],
		'claude-opus-5-5': [4, 0.2, 20],
	},
	gemini: {
		'gemini-4-argon': [4, 0.2, 20],
		'gemini-3.5-flash-lite': [0.3, 0.03, 2.5],
		'gemini-3.8-flash': [0.75, 0.075, 3.75],
	},
	meta: {
		'muse-spark-1.3': [1.25, 0.15, 4.25],
		'muse-spark-1.2': [1.25, 0.15, 4.25],
		'muse-spark-1.1': [1.25, 0.15, 4.25],
		'muse-ember-1.1': [0.07, 0.002, 0.35],
		'muse-ember-1.0': [0.1, 0.004, 0.5],
		'muse-wonder-1.0': [4, 0.2, 20],
	},
};
function price(provider: string, model: string, input: number): Rates | null {
	if (!Object.hasOwn(rates, provider) || !Object.hasOwn(rates[provider], model)) return null;
	if (provider === 'anthropic' && model === 'claude-haiku-5-5' && input > 100000) return [0.5, 0.05, 2.5];
	if (provider === 'meta' && model === 'muse-ember-1.0' && input > 200000) return [0.3, 0.012, 1.5];
	if (provider === 'gemini' && model === 'gemini-3.8-flash' && Date.now() >= Date.UTC(2027, 0, 1))
		return [1.5, 0.15, 7.5];
	const [i, c, o] = rates[provider][model];
	if (provider === 'openai' && input > 272000) return model.startsWith('gpt-6') ? [2 * i, 2 * c, 1.5 * o] : null;
	return [i, c, o];
}

export type Usage = { input: number; cached: number; output: number; usd: number | null; requests: number };
const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
export function meter(provider: string, model: string, send: typeof postJson) {
	const usage: Usage = { input: 0, cached: 0, output: 0, usd: 0, requests: 0 };
	const post: typeof postJson = async (...args) => {
		const res = await send(...args);
		if (res?.status !== 200) return res;
		usage.requests++;
		try {
			const u = JSON.parse(res.body).usage;
			const claude = provider === 'anthropic';
			const cached = claude ? (u.cache_read_input_tokens ?? 0) : (u.prompt_tokens_details?.cached_tokens ?? 0);
			const input = claude ? u.input_tokens + cached : u.prompt_tokens;
			let output = claude ? u.output_tokens : u.completion_tokens;
			if (
				!count(input) ||
				!count(cached) ||
				!count(output) ||
				cached > input ||
				!input ||
				u.cache_creation_input_tokens
			)
				throw Error();
			// Some APIs include reasoning in completion_tokens. Other totals include it separately.
			if (count(u.total_tokens) && u.total_tokens > input + output) output = u.total_tokens - input;
			usage.input += input;
			usage.cached += cached;
			usage.output += output;
			const rate = price(provider, model, input);
			if (!rate) usage.usd = null;
			else if (usage.usd !== null)
				usage.usd += ((input - cached) * rate[0] + cached * rate[1] + output * rate[2]) / 1e6;
		} catch {
			usage.usd = null;
		}
		return res;
	};
	return { post, usage };
}
