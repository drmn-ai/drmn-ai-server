/**
 * Guest order lookup for website chat. Off unless a site sets `orders.url`.
 *
 * The server never talks to a shop platform itself. When a visitor gives an order number and the
 * email on the order, the chat tool POSTs both to the site's order service and signs the request
 * the same way as lead webhooks. The service answers with a short summary only when both match.
 * A missing order and a wrong email give the visitor the same sentence, so a reply cannot tell
 * which one was wrong.
 */
import { leadSignature, emailOk, leadWebhookProblem } from './leads.ts';
import { safePost, type HttpResponse } from './http.ts';
import type { Limits } from './limits.ts';

export interface OrderConfig {
	/** Explicit opt-in for the signed Shopify permission check on managed sites. */
	provider?: 'shopify';
	/** The order service. Empty turns order lookup off. */
	url: string;
	/** Environment variable that holds the shared HMAC secret. Required when `url` is set. */
	secret_env: string;
}

export const ORDER_DEFAULTS: OrderConfig = { url: '', secret_env: '' };

/** Lookups per visitor in ORDER_WINDOW seconds, the same cap as the WordPress plugin's guest lookup. */
export const ORDER_LIMIT = 8;
export const ORDER_WINDOW = 600;

/** Shown for a missing order and for an email that does not match. The two must not differ. */
export const ORDER_NOT_FOUND = 'No order matches that order number and email.';

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

type Fail = (field: string, why: string) => never;

/** Reads the optional `orders` object. The secret is an environment variable name, never the secret itself. */
export function readOrderConfig(input: unknown, allowPrivate: boolean, fail: Fail): OrderConfig {
	if (input === undefined) {
		return { ...ORDER_DEFAULTS };
	}
	if (input === null || typeof input !== 'object' || Array.isArray(input)) {
		return fail('orders', 'must be an object');
	}
	const group = input as Record<string, unknown>;
	const url = group.url === undefined ? '' : typeof group.url === 'string' ? group.url.trim() : fail('orders.url', 'must be an https:// address');
	const secretEnv = group.secret_env === undefined ? '' : typeof group.secret_env === 'string' ? group.secret_env.trim() : fail('orders.secret_env', 'must be an environment variable name such as ACME_ORDERS_SECRET');
	if (url === '') {
		return { url: '', secret_env: '' };
	}
	const problem = leadWebhookProblem(url, allowPrivate);
	if (problem !== null) {
		fail('orders.url', problem);
	}
	if (secretEnv === '') {
		fail('orders.secret_env', 'is required when orders.url is set, because a lookup carries an email address');
	}
	if (!ENV_NAME.test(secretEnv)) {
		fail('orders.secret_env', 'must be an environment variable name such as ACME_ORDERS_SECRET');
	}
	return group.provider === 'shopify' ? { url, secret_env: secretEnv, provider: 'shopify' } : { url, secret_env: secretEnv };
}

export const LOOKUP_ORDER_TOOL = {
	name: 'lookup_guest_order',
	description: 'Look up one order for a visitor. Requires the order number and the email address used on the order, both from the visitor. Returns a short summary only when both match. A missing order and a wrong email look the same.',
	parameters: {
		type: 'object',
		properties: {
			order_number: { type: 'string', description: 'The order number the visitor gave, such as #1001 or 1001' },
			email: { type: 'string', description: 'The email address the visitor gave for the order' },
		},
		required: ['order_number', 'email'],
	},
} as const;

/** Added to website chat instructions when order lookup is on. */
export function orderInstructions(): string {
	return `When a visitor asks about an order, ask for the order number and the email address used on the order, then call ${LOOKUP_ORDER_TOOL.name} with both. Tell them only what the tool returns. If it reports no match, say the order number and email did not match. Do not guess which one was wrong, and do not say whether an order with that number exists. Looking up an order is the only thing you can do with it: you cannot cancel, change, refund, or return it.`;
}

/**
 * Keeps `#1001`, `1001`, `A-1001`, `1001#`: shops let a store add a prefix or suffix with symbols, so
 * any visible ASCII is allowed except `"` and `\\`, up to 32 characters. A leading `#` is dropped.
 * Anything else is refused before it leaves the server.
 */
export function orderNumber(raw: unknown): string {
	if (typeof raw !== 'string') {
		return '';
	}
	const value = raw.trim().replace(/^#/, '');
	return /^[!#-[\]-~]{1,32}$/.test(value) ? value : '';
}

const OPENERS = new Set(['(', '<', '[', '{', "'"]);
const NUMBER_TAIL = new Set(['.', ',', ';', ':', '!', '?', ')', '>', ']', '}', "'"]);
const PUNCTUATION = new Set(['.', ',', ';', ':', '!', '?']);
const EMAIL_OPENERS = new Set(['<', '(']);
const EMAIL_CLOSERS = new Set(['>', ')']);

/** Drops characters in `set` from the start, in one pass, so long visitor words cost linear time. */
function trimStart(word: string, set: Set<string>): string {
	let i = 0;
	while (i < word.length && set.has(word[i])) {
		i++;
	}
	return word.slice(i);
}

/** Drops characters in `set` from the end, in one pass. */
function trimEnd(word: string, set: Set<string>): string {
	let j = word.length;
	while (j > 0 && set.has(word[j - 1])) {
		j--;
	}
	return word.slice(0, j);
}

/** The words the visitor typed, cut at spaces and quotes, in lower case. */
function typedWords(userText: string): string[] {
	return userText.split(/[\s"]+/).filter((w) => w !== '').map((w) => w.toLowerCase());
}

/**
 * True when the visitor typed this whole order number as one word. `number` is the value that is
 * signed and sent, as `orderNumber` returns it, and a typed word matches it once one leading `#` is
 * taken off, so `#1001` and `1001` both give `1001`, and `##1001` gives `#1001`. Brackets around the
 * word and sentence punctuation after it are also taken off, so `(#1001),` counts. Letters, digits and
 * other symbols stay, so `1001` does not match `1001#` or `ACME-1001`. Case is ignored, so services
 * should match order names without case.
 */
export function numberWasGiven(number: string, userText: string): boolean {
	const want = number.toLowerCase();
	return want !== '' && typedWords(userText).some((w) => {
		const bare = trimEnd(trimStart(w, OPENERS), NUMBER_TAIL);
		return w.replace(/^#/, '') === want || bare.replace(/^#/, '') === want;
	});
}

/**
 * True when the visitor typed this whole email address as one word. Only `<`, `(`, `>`, `)` around it
 * and sentence punctuation after it are taken off; characters that may start an address, such as
 * `{`, stay, so `{ada@example.com` does not authorize `ada@example.com`.
 */
export function emailWasTyped(email: string, userText: string): boolean {
	const want = email.trim().toLowerCase();
	return want !== '' && typedWords(userText).some((w) => {
		const bare = trimEnd(trimEnd(trimEnd(trimStart(w.replace(/^mailto:/, ''), EMAIL_OPENERS), PUNCTUATION), EMAIL_CLOSERS), PUNCTUATION);
		return bare === want;
	});
}

/** The fields the assistant may repeat. Text is cut short; anything else the service sends is dropped. */
export interface OrderSummary {
	order_number: string;
	status: string;
	date: string;
	items: string;
	total: string;
	shipping: string;
	tracking: string[];
}

function short(value: unknown, max: number): string {
	return typeof value === 'string' ? [...value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim()].slice(0, max).join('') : '';
}

export function cleanSummary(value: unknown): OrderSummary | null {
	if (value === null || typeof value !== 'object' || Array.isArray(value)) {
		return null;
	}
	const o = value as Record<string, unknown>;
	const tracking = Array.isArray(o.tracking) ? o.tracking.map((t) => short(t, 300)).filter((t) => t !== '').slice(0, 8) : [];
	const summary: OrderSummary = {
		order_number: short(o.order_number, 32),
		status: short(o.status, 120),
		date: short(o.date, 40),
		items: short(o.items, 1000),
		total: short(o.total, 40),
		shipping: short(o.shipping, 300),
		tracking,
	};
	return summary.order_number === '' ? null : summary;
}

export interface OrderDeps {
	siteId: string;
	orders: OrderConfig;
	limits: Limits;
	env: Record<string, string | undefined>;
	post?: (url: string, headers: Record<string, string>, json: unknown, timeoutMs?: number) => Promise<HttpResponse | null>;
	permitPrivate?: boolean;
	now?: () => number;
}

export interface OrderRequest {
	order_number: unknown;
	email: unknown;
	/** Everything the visitor typed in this chat. The order number and the email must appear in it. */
	userText: string;
	/** Rate-limit bucket for this visitor. */
	visitor: string;
}

/** Runs one lookup and returns what the model is told, as JSON text. */
export async function lookupGuestOrder(deps: OrderDeps, req: OrderRequest): Promise<string> {
	const say = (body: Record<string, unknown>) => JSON.stringify(body);
	const number = orderNumber(req.order_number);
	if (number === '') {
		return say({ found: false, message: 'That order number cannot be used. Ask the visitor for the order number exactly as it appears on their confirmation, such as #1001.' });
	}
	if (!numberWasGiven(number, req.userText)) {
		return say({ found: false, message: "That order number does not appear in the visitor's own words. Ask them to type it, and wait. Do not invent an order number." });
	}
	const email = typeof req.email === 'string' ? req.email.trim().toLowerCase() : '';
	if (!emailOk(email)) {
		return say({ found: false, message: 'That email address cannot be used. Ask the visitor for the email used on the order and wait until they give it.' });
	}
	if (!emailWasTyped(email, req.userText)) {
		return say({ found: false, message: "That email does not appear in the visitor's own words. Ask them to type it, and wait. Do not invent an email." });
	}
	if (!(await deps.limits.allow(`orders_${req.visitor}`, ORDER_LIMIT, ORDER_WINDOW))) {
		return say({ found: false, message: 'Too many order lookups from this visitor. Ask them to try again in a few minutes.' });
	}
	const secret = (deps.env[deps.orders.secret_env] ?? '').trim();
	if (deps.orders.url === '' || secret === '' || /[\r\n\0]/.test(secret) || secret.length > 256) {
		console.error(`order lookup for site ${deps.siteId} is not set up: the secret in ${deps.orders.secret_env || 'orders.secret_env'} is missing or not one line`);
		return say({ found: false, message: 'Order lookup is not available right now. Point the visitor to the order confirmation email or the contact page.' });
	}
	const payload = { site_id: deps.siteId, order_number: number, email };
	const body = JSON.stringify(payload);
	const timestamp = String(Math.floor((deps.now ?? Date.now)() / 1000));
	const headers = { 'X-Doorman-Timestamp': timestamp, 'X-Doorman-Signature': leadSignature(secret, timestamp, body) };
	const permit = deps.permitPrivate ?? false;
	const post = deps.post ?? ((url: string, hdrs: Record<string, string>, json: unknown, timeoutMs?: number) => safePost(url, hdrs, json, timeoutMs, permit));
	let response: HttpResponse | null = null;
	try {
		response = await post(deps.orders.url, headers, payload, 10000);
	} catch (e) {
		console.error(`order lookup failed for site ${deps.siteId}: ${(e as Error).message}`);
	}
	if (response === null || response.status < 200 || response.status >= 300) {
		console.error(`order lookup failed for site ${deps.siteId}: status ${response?.status ?? 'no response'}`);
		return say({ found: false, message: 'Order lookup is not available right now. Point the visitor to the order confirmation email or the contact page.' });
	}
	let parsed: unknown = null;
	try {
		parsed = JSON.parse(response.body);
	} catch {
		parsed = null;
	}
	const found = parsed !== null && typeof parsed === 'object' && (parsed as { found?: unknown }).found === true;
	const summary = found ? cleanSummary((parsed as { order?: unknown }).order) : null;
	if (summary === null) {
		return say({ found: false, message: ORDER_NOT_FOUND });
	}
	return say({
		found: true,
		message: 'Order found. Tell the visitor only what is in `order`. Do not add an address, phone number, or email.',
		order: summary,
	});
}

/** Private setup check. Never send an order number, email or arbitrary browser input. */
export async function checkShopify(
	orders: OrderConfig, siteId: string, env: OrderDeps['env'], post?: OrderDeps['post'], permitPrivate = false,
): Promise<{ orders: boolean; history: boolean } | null> {
	const secret = (env[orders.secret_env] ?? '').trim();
	if (orders.provider !== 'shopify' || !orders.url || !secret || /[\r\n\0]/.test(secret) || secret.length > 256) return null;
	const payload = { site_id: siteId, check: 'shopify.access.v1' };
	const timestamp = String(Math.floor(Date.now() / 1000));
	const headers = { 'X-Doorman-Timestamp': timestamp, 'X-Doorman-Signature': leadSignature(secret, timestamp, JSON.stringify(payload)) };
	try {
		const result = post ? await post(orders.url, headers, payload, 20000) : await safePost(orders.url, headers, payload, 20000, permitPrivate);
		if (result?.status !== 200) return null;
		const value = JSON.parse(result.body);
		if (value?.provider !== 'shopify' || typeof value.orders !== 'boolean' || typeof value.history !== 'boolean' ||
			(value.history && !value.orders)) return null;
		return { orders: value.orders, history: value.history };
	} catch {
		return null;
	}
}
