/**
 * Guest order lookup: the site setting, the chat tool, the signed request to the order service,
 * and the rule that a missing order and a wrong email read the same.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChatBrain } from '../src/core/brain.ts';
import type { Knowledge } from '../src/core/knowledge.ts';
import type { HttpResponse } from '../src/http.ts';
import { leadSignature } from '../src/leads.ts';
import { checkShopify, ORDER_NOT_FOUND, emailWasTyped, lookupGuestOrder, numberWasGiven, orderNumber, type OrderDeps } from '../src/orders.ts';
import { sitesFromEnv, type SiteConfig } from '../src/sites.ts';
import { SITE, testApp } from './helpers.ts';

const SECRET = 'orders-secret-should-stay-server-side';
const SERVICE = 'https://1.1.1.1/api/orders';
const ORDER = {
	order_number: '#1001',
	status: 'Paid, shipped',
	date: '2026-12-01',
	items: '1 x Wool scarf (Grey)',
	total: '49.00 USD',
	shipping: 'Standard',
	tracking: ['UPS 1Z999 https://ups.example/track/1Z999'],
	email: 'should-not-pass@example.com',
};

const base = { id: 'acme', domain: 'agent.acme.com', website: 'https://www.acme.com/', name: 'Acme' };

test('orders is off by default and needs an https url and a secret variable name', () => {
	const [plain] = sitesFromEnv(JSON.stringify([base]), false, {});
	assert.deepEqual(plain.orders, { url: '', secret_env: '' });
	const [on] = sitesFromEnv(JSON.stringify([{ ...base, leads: { enabled: false }, orders: { url: 'https://orders.acme.com/api/orders', secret_env: 'ACME_ORDERS_SECRET' } }]), false, {});
	assert.deepEqual(on.orders, { url: 'https://orders.acme.com/api/orders', secret_env: 'ACME_ORDERS_SECRET' });
	assert.throws(() => sitesFromEnv(JSON.stringify([{ ...base, orders: { url: 'https://orders.acme.com/api/orders', secret_env: 'ACME_ORDERS_SECRET' } }]), false, {}), /lead capture and order lookup cannot be on together/);
	assert.throws(() => sitesFromEnv(JSON.stringify([{ ...base, leads: { enabled: true }, orders: { url: 'https://orders.acme.com/api/orders', secret_env: 'ACME_ORDERS_SECRET' } }]), false, {}), /cannot be on together/);
	assert.throws(() => sitesFromEnv(JSON.stringify([{ ...base, leads: { enabled: false }, orders: { url: 'https://orders.acme.com/api/orders' } }]), false, {}), /orders\.secret_env is required/);
	assert.throws(() => sitesFromEnv(JSON.stringify([{ ...base, orders: { url: 'http://orders.acme.com/', secret_env: 'X' } }]), false, {}), /orders\.url/);
	assert.throws(() => sitesFromEnv(JSON.stringify([{ ...base, orders: { url: 'https://orders.acme.com/', secret_env: 'not-a-name' } }]), false, {}), /orders\.secret_env must be/);
	assert.throws(() => sitesFromEnv(JSON.stringify([{ ...base, orders: 'yes' }]), false, {}), /orders must be an object/);
});

test('order numbers keep a plain id and drop a leading #', () => {
	assert.equal(orderNumber('#1001'), '1001');
	assert.equal(orderNumber(' A-1001 '), 'A-1001');
	assert.equal(orderNumber('1001; DROP'), '');
	assert.equal(orderNumber('name:* OR 1'), '');
	assert.equal(orderNumber('1001#'), '1001#');
	assert.equal(orderNumber('1001"'), '');
	assert.equal(orderNumber('1001\\'), '');
	assert.equal(orderNumber('x'.repeat(33)), '');
	assert.equal(orderNumber(42), '');
});

test('the order number must be in the visitor\'s own words, not inside a longer number', () => {
	assert.equal(numberWasGiven('1001', 'where is order #1001?'), true);
	assert.equal(numberWasGiven('a-1001', 'Order A-1001 please'), true);
	assert.equal(numberWasGiven('1001#', 'it is 1001#, thanks'), true);
	assert.equal(numberWasGiven('1001', 'my order is 10010'), false);
	assert.equal(numberWasGiven('1001', 'I have no number'), false);
	assert.equal(numberWasGiven('ACME-1001', 'order (ACME-1001).'), true);
	assert.equal(numberWasGiven('1001', 'my order is ACME-1001'), false);
	assert.equal(numberWasGiven('1001', 'my order is 1001#'), false);
	assert.equal(numberWasGiven('#1001', 'order ##1001'), true);
	assert.equal(numberWasGiven('#1001', 'order #1001'), false);
	assert.equal(numberWasGiven('1001', 'order #1001'), true);
	assert.equal(emailWasTyped('ada@example.com', 'I am Ada@Example.com.'), true);
	assert.equal(emailWasTyped('ada@example.com', 'email: <ada@example.com>'), true);
	assert.equal(emailWasTyped('a@example.com', 'my email is ada@example.com'), false);
	assert.equal(emailWasTyped('ada@example.co', 'my email is ada@example.com'), false);
	assert.equal(emailWasTyped('ada@example.com', 'my email is {ada@example.com'), false);
	assert.equal(emailWasTyped('{ada@example.com', 'my email is {ada@example.com.'), true);
	assert.equal(emailWasTyped('ada@example.com', '(ada@example.com),'), true);
});

function deps(post: OrderDeps['post'], allow = true): OrderDeps {
	return {
		siteId: 'acme',
		orders: { url: SERVICE, secret_env: 'ACME_ORDERS_SECRET' },
		limits: { allow: async () => allow } as unknown as OrderDeps['limits'],
		env: { ACME_ORDERS_SECRET: SECRET },
		post,
		now: () => 1_800_000_000_000,
	};
}

test('a lookup is signed, carries only the site, number and email, and returns a trimmed summary', async () => {
	const seen: { url: string; headers: Record<string, string>; json: unknown }[] = [];
	const post = async (url: string, headers: Record<string, string>, json: unknown): Promise<HttpResponse> => {
		seen.push({ url, headers, json });
		return { status: 200, headers: new Headers(), body: JSON.stringify({ found: true, order: ORDER }) };
	};
	const out = JSON.parse(await lookupGuestOrder(deps(post), { order_number: '#1001', email: 'Ada@Example.com', userText: 'order #1001, my email is ada@example.com', visitor: 'v1' }));
	assert.equal(out.found, true);
	assert.equal(out.order.order_number, '#1001');
	assert.deepEqual(out.order.tracking, ['UPS 1Z999 https://ups.example/track/1Z999']);
	assert.equal(JSON.stringify(out).includes('should-not-pass'), false);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, SERVICE);
	assert.deepEqual(seen[0].json, { site_id: 'acme', order_number: '1001', email: 'ada@example.com' });
	const body = JSON.stringify(seen[0].json);
	assert.equal(seen[0].headers['X-Doorman-Timestamp'], '1800000000');
	assert.equal(seen[0].headers['X-Doorman-Signature'], leadSignature(SECRET, '1800000000', body));
});

test('a miss, a wrong email and a broken answer all read the same', async () => {
	for (const answer of [{ found: false }, { found: true, order: {} }, 'not json']) {
		const post = async (): Promise<HttpResponse> => ({ status: 200, headers: new Headers(), body: typeof answer === 'string' ? answer : JSON.stringify(answer) });
		const out = JSON.parse(await lookupGuestOrder(deps(post), { order_number: '1001', email: 'ada@example.com', userText: 'order 1001, ada@example.com', visitor: 'v1' }));
		assert.deepEqual(out, { found: false, message: ORDER_NOT_FOUND });
	}
});

test('the service is not called for an invented email, a bad number, or a visitor over the limit', async () => {
	let calls = 0;
	const post = async (): Promise<HttpResponse> => {
		calls++;
		return { status: 200, headers: new Headers(), body: '{"found":false}' };
	};
	const invented = JSON.parse(await lookupGuestOrder(deps(post), { order_number: '1001', email: 'ada@example.com', userText: 'where is my order 1001', visitor: 'v1' }));
	assert.match(invented.message, /own words/);
	const inventedNumber = JSON.parse(await lookupGuestOrder(deps(post), { order_number: '1002', email: 'ada@example.com', userText: 'my order is 1001, ada@example.com', visitor: 'v1' }));
	assert.match(inventedNumber.message, /order number does not appear/);
	const bad = JSON.parse(await lookupGuestOrder(deps(post), { order_number: '1001 OR email:*', email: 'ada@example.com', userText: 'order 1001, ada@example.com', visitor: 'v1' }));
	assert.match(bad.message, /order number cannot be used/);
	const limited = JSON.parse(await lookupGuestOrder(deps(post, false), { order_number: '1001', email: 'ada@example.com', userText: 'order 1001, ada@example.com', visitor: 'v1' }));
	assert.match(limited.message, /Too many/);
	assert.equal(calls, 0);
});

test('a missing secret or a failing service gives an unavailable message, not a miss', async () => {
	const post = async (): Promise<HttpResponse> => ({ status: 500, headers: new Headers(), body: '' });
	const failing = JSON.parse(await lookupGuestOrder(deps(post), { order_number: '1001', email: 'ada@example.com', userText: 'order 1001, ada@example.com', visitor: 'v1' }));
	assert.match(failing.message, /not available/);
	const noSecret = JSON.parse(await lookupGuestOrder({ ...deps(post), env: {} }, { order_number: '1001', email: 'ada@example.com', userText: 'order 1001, ada@example.com', visitor: 'v1' }));
	assert.match(noSecret.message, /not available/);
});

test('order instructions are in website chat only, and only when lookup is on', async () => {
	const knowledge = { search: async () => [], overview: async () => 'Home page.' } as unknown as Knowledge;
	const make = (orders: boolean) => new ChatBrain(knowledge, {
		base_url: 'https://api.x.ai/v1', api_key: 'k', model: 'grok-4.7', site_name: 'Acme', instructions: '', assistant_name: '', max_reply_tokens: 0, leads: true, orders,
	});
	assert.match(await make(true).system({ channel: 'web' }), /lookup_guest_order/);
	assert.doesNotMatch(await make(true).system({ channel: 'voice' }), /lookup_guest_order/);
	assert.doesNotMatch(await make(true).system({ channel: 'agent' }), /lookup_guest_order/);
	assert.doesNotMatch(await make(false).system({ channel: 'web' }), /lookup_guest_order/);
});

test('website chat offers lookup_guest_order and answers from the order service', async () => {
	const site: SiteConfig = { ...SITE, orders: { url: SERVICE, secret_env: 'ACME_ORDERS_SECRET' } };
	const calls: { url: string; json: Record<string, unknown> }[] = [];
	const post = async (url: string, _headers: Record<string, string>, json: unknown): Promise<HttpResponse> => {
		const body = json as { tools?: { function: { name: string } }[]; messages?: { role: string; content?: string }[] };
		calls.push({ url, json: json as Record<string, unknown> });
		if (url === SERVICE) {
			return { status: 200, headers: new Headers(), body: JSON.stringify({ found: true, order: ORDER }) };
		}
		const tool = body.messages?.find((m) => m.role === 'tool');
		if (!tool) {
			assert.ok(body.tools?.some((t) => t.function.name === 'lookup_guest_order'));
			return {
				status: 200,
				headers: new Headers(),
				body: JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_guest_order', arguments: '{"order_number":"#1001","email":"ada@example.com"}' } }] } }] }),
			};
		}
		return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message: { content: `Order #1001 is ${JSON.parse(tool.content ?? '{}').order.status}.` } }] }) };
	};
	const { app } = await testApp({ sites: [site], env: { ACME_ORDERS_SECRET: SECRET }, post });
	const res = await app.fetch(new Request('https://agent.example.test/v1/chat', {
		method: 'POST',
		headers: { Host: 'agent.example.test', Origin: 'https://www.example.test', 'Content-Type': 'application/json' },
		body: JSON.stringify({ messages: [{ role: 'user', content: 'Where is order #1001? My email is ada@example.com' }] }),
	}));
	const payload = await res.json() as { reply: string };
	assert.equal(res.status, 200);
	assert.equal(payload.reply, 'Order #1001 is Paid, shipped.');
	assert.equal(JSON.stringify(payload).includes(SECRET), false);
	assert.equal(calls.filter((c) => c.url === SERVICE).length, 1);
});

for (const [label, tail, calls] of [['a word cut off at the 2,000-character limit does not count as typed', ' ada@example.company.org', 0], ['a word that ends right at the 2,000-character limit still counts', ' ada@example.com and more', 1]] as const) {
	test(label, async () => {
		const site: SiteConfig = { ...SITE, orders: { url: SERVICE, secret_env: 'ACME_ORDERS_SECRET' } };
		const urls: string[] = [];
		const post = async (url: string, _headers: Record<string, string>, json: unknown): Promise<HttpResponse> => {
			urls.push(url);
			if (url === SERVICE) {
				return { status: 200, headers: new Headers(), body: JSON.stringify({ found: true, order: ORDER }) };
			}
			const body = json as { messages?: { role: string; content?: string }[] };
			if (!body.messages?.some((m) => m.role === 'tool')) {
				return {
					status: 200,
					headers: new Headers(),
					body: JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup_guest_order', arguments: '{"order_number":"1001","email":"ada@example.com"}' } }] } }] }),
				};
			}
			return { status: 200, headers: new Headers(), body: JSON.stringify({ choices: [{ message: { content: 'Done.' } }] }) };
		};
		const { app } = await testApp({ sites: [site], env: { ACME_ORDERS_SECRET: SECRET }, post });
		const head = 'Order 1001, email ';
		const content = head + 'x'.repeat(2000 - head.length - ' ada@example.com'.length) + tail;
		assert.equal(content.slice(0, 2000).endsWith(' ada@example.com'), true);
		const res = await app.fetch(new Request('https://agent.example.test/v1/chat', {
			method: 'POST',
			headers: { Host: 'agent.example.test', Origin: 'https://www.example.test', 'Content-Type': 'application/json' },
			body: JSON.stringify({ messages: [{ role: 'user', content }] }),
		}));
		assert.equal(res.status, 200);
		assert.equal(urls.filter((u) => u === SERVICE).length, calls);
	});
}

test('the typed-word checks take linear time on long runs of punctuation', () => {
	const text = 'Order 1001 ' + '.'.repeat(1900) + 'x ' + ')'.repeat(1900) + 'x ada@example.com';
	const start = performance.now();
	assert.equal(emailWasTyped('ada@example.com', text), true);
	assert.equal(numberWasGiven('1001', text), true);
	assert.equal(emailWasTyped('bob@example.com', text), false);
	assert.ok(performance.now() - start < 100);
	assert.equal(emailWasTyped('ada@example.com', '<ada@example.com>).'), true);
	assert.equal(emailWasTyped('ada@example.com', 'mailto:ada@example.com,'), true);
});

test('Shopify opt-in survives parsing, and ambiguous replies never count as verification', async () => {
	const [site] = sitesFromEnv(JSON.stringify([{ ...base, leads: { enabled: false }, orders: { url: SERVICE, secret_env: 'ACME_ORDERS_SECRET', provider: 'shopify' } }]), false, {});
	assert.equal(site.orders.provider, 'shopify');
	const env = { ACME_ORDERS_SECRET: SECRET };
	for (const body of ['{}', 'invalid', '{"provider":"shopify","orders":false,"history":true}', '{"provider":"another","orders":true,"history":true}']) {
		const reply = async () => ({ status: 200, body, headers: new Headers() });
		assert.equal(await checkShopify(site.orders, site.id, env, reply), null);
	}
});
