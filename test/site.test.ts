import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { testApp, freshDb, fakeGet, SITE } from './helpers.ts';
import { crawl, readPage, SiteKnowledge, sitemapUrls } from '../src/core/knowledge.ts';

const HOME = `<!doctype html><html lang="en"><head><title>Example&#39;s Shop | Home</title>
<meta name="description" content="A sample shop"><script>var x = 1;</script></head>
<body><nav>Home Services Contact</nav><h1>Welcome</h1><p>Personal service &amp; plain advice.</p>
<style>.a{}</style><nav>Home Services Contact</nav></body></html>`;
const SERVICES = '<html><head><title>Services</title></head><body><h2>Service packages</h2><p>Our VIP package includes coaching sessions.</p></body></html>';

const PAGES = {
	'https://www.example.test/sitemap.xml': '<?xml version="1.0"?><sitemapindex><sitemap><loc>https://www.example.test/pages-sitemap.xml</loc></sitemap><sitemap><loc>https://evil.test/x.xml</loc></sitemap></sitemapindex>',
	'https://www.example.test/pages-sitemap.xml': '<urlset><url><loc>https://www.example.test</loc></url><url><loc>https://www.example.test/services</loc></url><url><loc>https://elsewhere.test/page</loc></url></urlset>',
	'https://www.example.test': HOME,
	'https://www.example.test/services': SERVICES,
};

test('readPage keeps the text people see, once', () => {
	const page = readPage(HOME);
	assert.equal(page.title, "Example's Shop | Home");
	assert.equal(page.description, 'A sample shop');
	assert.equal(page.lang, 'en');
	assert.ok(page.body.includes('Personal service & plain advice.'));
	assert.ok(!page.body.includes('var x'));
	assert.equal(page.body.split('Home Services Contact').length, 2);
});

test('the sitemap gives the site own pages only', async () => {
	const urls = await sitemapUrls('https://www.example.test/', fakeGet(PAGES));
	assert.deepEqual(urls, ['https://www.example.test', 'https://www.example.test/services']);
});

test('a crawl stores pages, and search finds the best one', async () => {
	const { db } = await freshDb();
	const result = await crawl(db, 'example', 'https://www.example.test/', fakeGet(PAGES));
	assert.equal(result.pages, 2);
	const knowledge = new SiteKnowledge(db, 'example', 'Example', 'https://www.example.test');
	const hits = await knowledge.search('What is in the VIP package?');
	assert.equal(hits[0].url, 'https://www.example.test/services');
	assert.match(await knowledge.overview(), /Tagline: A sample shop/);
});

test('the widget endpoints answer only the site pages', async () => {
	const { app } = await testApp();
	const send = (origin: string | null) => app.fetch(new Request('https://agent.example.test/v1/chat', {
		method: 'POST',
		headers: { Host: 'agent.example.test', 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) },
		body: JSON.stringify({ messages: [{ role: 'user', content: 'Hi' }] }),
	}));
	const ok = await send('https://www.example.test');
	assert.equal(ok.status, 200);
	assert.equal(ok.headers.get('access-control-allow-origin'), 'https://www.example.test');
	assert.equal(((await ok.json()) as any).reply, 'Here is what the site says.');
	assert.equal((await send('https://evil.test')).status, 403);
	assert.equal((await send(null)).status, 403);

	const preflight = await app.fetch(new Request('https://agent.example.test/v1/chat', { method: 'OPTIONS', headers: { Host: 'agent.example.test', Origin: 'https://www.example.test' } }));
	assert.equal(preflight.status, 204);

	const voice = await app.fetch(new Request('https://agent.example.test/v1/voice/session', { method: 'POST', headers: { Host: 'agent.example.test', Origin: 'https://www.example.test' }, body: '{}' }));
	const session = (await voice.json()) as any;
	assert.equal(session.provider, 'xai');
	assert.equal(session.token, 'ephemeral-token');
	assert.equal(session.url, 'wss://api.x.ai/v1/realtime?model=grok-voice-latest');
	assert.equal(session.session.tools[0].name, 'search_site');
	assert.equal(session.settings, undefined);
});

test('embed.js configures the widget and loads it from the agent host', async () => {
	const { app } = await testApp();
	const res = await app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }));
	const script = await res.text();
	assert.match(res.headers.get('content-type') ?? '', /javascript/);
	assert.equal(res.headers.get('cache-control'), 'public, max-age=0, must-revalidate');
	assert.ok(script.includes('"rest":"https://agent.example.test/v1/"'));
	assert.ok(script.includes('"position":"bottom-right"'));
	const widgetId = createHash('sha256').update(readFileSync(new URL('../public/assets/widget.js', import.meta.url))).digest('hex').slice(0, 12);
	const workletId = createHash('sha256').update(readFileSync(new URL('../public/assets/mic-worklet.js', import.meta.url))).digest('hex').slice(0, 12);
	assert.ok(script.includes(`https://agent.example.test/assets/widget.js?v=${widgetId}`));
	assert.ok(script.includes(`https://agent.example.test/assets/mic-worklet.js?v=${workletId}`));
	assert.notEqual(widgetId, workletId);
	assert.ok(script.includes("getAttribute('data-position')"));
});

/** Runs the generated embed script with a stand-in page and returns the config it published. */
function runEmbed(script: string, dataPosition: string | null, currentScript: boolean): { position?: string } {
	const tag = {
		src: 'https://agent.example.test/embed.js',
		getAttribute: (name: string) => (name === 'data-position' ? dataPosition : null),
	};
	const window: { DoormanAi?: { position?: string } } = {};
	const document = {
		currentScript: currentScript ? tag : null,
		getElementsByTagName: () => [tag],
		createElement: () => ({ defer: false }),
		head: { appendChild: () => {} },
	};
	runInNewContext(script, { window, document });
	return window.DoormanAi ?? {};
}

test('embed.js takes DOORMAN_POSITION and falls back when it is not a position', async () => {
	const left = await testApp({ env: { DOORMAN_POSITION: ' BOTTOM-LEFT ' } });
	const leftScript = await (await left.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(leftScript.includes('"position":"bottom-left"'));
	assert.equal(runEmbed(leftScript, 'middle-right', true).position, 'middle-right');
	assert.equal(runEmbed(leftScript, 'nope', true).position, 'bottom-left');
	assert.equal(runEmbed(leftScript, 'bottom-center', false).position, 'bottom-center');

	const bad = await testApp({ env: { DOORMAN_POSITION: 'top-left' } });
	const badScript = await (await bad.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(badScript.includes('"position":"bottom-right"'));
	assert.equal(runEmbed(badScript, null, true).position, 'bottom-right');
	for (const spot of ['bottom-right', 'bottom-left', 'bottom-center', 'middle-right', 'middle-left']) {
		assert.ok(badScript.includes(spot), spot);
	}
});

test('a site\'s own position beats DOORMAN_POSITION, and data-position on the tag beats both', async () => {
	const { app } = await testApp({ sites: [{ ...SITE, position: 'bottom-right' }], env: { DOORMAN_POSITION: 'bottom-left' } });
	const script = await (await app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(script.includes('"position":"bottom-right"'));
	assert.equal(runEmbed(script, 'middle-left', true).position, 'middle-left');
	const shared = await testApp({ sites: [{ ...SITE, position: '' }], env: { DOORMAN_POSITION: 'bottom-left' } });
	const sharedScript = await (await shared.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(sharedScript.includes('"position":"bottom-left"'), 'a site without a position keeps the deployment\'s');
});

test('embed.js passes the invite only when the site turned it on', async () => {
	const off = await testApp();
	const offScript = await (await off.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(offScript.includes('"invite":null'));
	const on = await testApp({ sites: [{ ...SITE, invite: { enabled: true, text: 'Need a hand? </script> I can help.', delay: 4 } }] });
	const onScript = await (await on.app.fetch(new Request('https://agent.example.test/embed.js', { headers: { Host: 'agent.example.test' } }))).text();
	assert.ok(onScript.includes('"invite":{"text":"Need a hand? \\u003c/script> I can help.","delay":4}'));
	assert.ok(onScript.includes('"dismiss":"Hide this message"'));
});

test('the widget can anchor the launcher and the panel on each edge', () => {
	const widget = readFileSync(new URL('../public/assets/widget.js', import.meta.url), 'utf8');
	for (const spot of ['bottom-right', 'bottom-left', 'bottom-center', 'middle-right', 'middle-left']) {
		assert.ok(widget.includes(spot), spot);
	}
	assert.match(widget, /translateX\(-50%\)/);
	assert.match(widget, /translateY\(-50%\)/);
	assert.match(widget, /margin-right:\s*auto/);
});

test('the served widget is the plugin widget', (t) => {
	// Optional. Set DOORMAN_PLUGIN_DIR to a checkout with assets/widget.js to compare. Tests pass when it is unset.
	const plugin = process.env.DOORMAN_PLUGIN_DIR;
	for (const file of ['widget.js', 'mic-worklet.js']) {
		const served = readFileSync(new URL(`../public/assets/${file}`, import.meta.url), 'utf8');
		assert.ok(served.length > 0, `${file} is empty`);
		if (plugin !== undefined && plugin !== '') {
			assert.equal(served, readFileSync(resolve(plugin, 'assets', file), 'utf8'), `${file} differs; run npm run sync-assets -- ${plugin}`);
		}
	}
	if (plugin === undefined || plugin === '') {
		t.diagnostic('DOORMAN_PLUGIN_DIR not set, so the widget was not compared with the plugin');
	}
});

/** Serves fixed documents, and answers some addresses with a redirect, as WordPress does. */
function redirectingGet(pages: Record<string, string>, redirects: Record<string, string>) {
	return async (url: string) => {
		if (!url.startsWith('https://')) return null;
		if (redirects[url]) return { status: 301, body: '', headers: new Headers({ location: redirects[url] }) };
		const body = pages[url];
		return body === undefined ? { status: 404, body: '', headers: new Headers() } : { status: 200, body, headers: new Headers() };
	};
}

const WP = {
	'https://www.wp.test/robots.txt': 'User-agent: *\nDisallow:\n\nSitemap: http://www.wp.test/sitemap_index.xml\n',
	'https://www.wp.test/sitemap_index.xml': '<sitemapindex><sitemap><loc>http://www.wp.test/post-sitemap.xml</loc></sitemap><sitemap><loc>http://www.wp.test/page-sitemap.xml</loc></sitemap><sitemap><loc>http://www.wp.test/category-sitemap.xml</loc></sitemap><sitemap><loc>http://www.wp.test/author-sitemap.xml</loc></sitemap></sitemapindex>',
	'https://www.wp.test/post-sitemap.xml': '<urlset><url><loc>http://www.wp.test/hello/</loc></url></urlset>',
	'https://www.wp.test/page-sitemap.xml': '<urlset><url><loc>https://www.wp.test/</loc></url><url><loc>https://www.wp.test/services/</loc></url></urlset>',
	'https://www.wp.test/category-sitemap.xml': '<urlset><url><loc>https://www.wp.test/category/news/</loc></url></urlset>',
	'https://www.wp.test/author-sitemap.xml': '<urlset><url><loc>https://www.wp.test/author/admin/</loc></url></urlset>',
	'https://www.wp.test/': HOME,
	'https://www.wp.test/services/': SERVICES,
	'https://www.wp.test/hello/': SERVICES,
};

test('a WordPress sitemap is found through robots.txt and redirects, with http addresses read as https', async () => {
	const get = redirectingGet(WP, { 'https://www.wp.test/sitemap.xml': 'https://www.wp.test/sitemap_index.xml' });
	assert.deepEqual(await sitemapUrls('https://www.wp.test/', get), ['https://www.wp.test/hello/', 'https://www.wp.test/', 'https://www.wp.test/services/']);
	// Without robots.txt, the redirect from /sitemap.xml still leads there.
	const { ['https://www.wp.test/robots.txt']: _, ...rest } = WP;
	assert.equal((await sitemapUrls('https://www.wp.test/', redirectingGet(rest, { 'https://www.wp.test/sitemap.xml': 'https://www.wp.test/sitemap_index.xml' }))).length, 3);
	// WordPress's own sitemap, when nothing redirects.
	const core = {
		'https://core.test/wp-sitemap.xml': '<sitemapindex><sitemap><loc>https://core.test/wp-sitemap-posts-page-1.xml</loc></sitemap><sitemap><loc>https://core.test/wp-sitemap-users-1.xml</loc></sitemap></sitemapindex>',
		'https://core.test/wp-sitemap-posts-page-1.xml': '<urlset><url><loc>https://core.test/</loc></url><url><loc>https://core.test/about/</loc></url></urlset>',
		'https://core.test/wp-sitemap-users-1.xml': '<urlset><url><loc>https://core.test/author/a/</loc></url></urlset>',
	};
	assert.deepEqual(await sitemapUrls('https://core.test/', redirectingGet(core, {})), ['https://core.test/', 'https://core.test/about/']);
	// A redirect to another site is not followed.
	assert.deepEqual(await sitemapUrls('https://www.wp.test/', redirectingGet({}, { 'https://www.wp.test/sitemap.xml': 'https://evil.test/sitemap.xml' })), ['https://www.wp.test/']);
});

test('a crawl drops pages the sitemap no longer lists, but not when the sitemap could not be read', async () => {
	const { db } = await freshDb();
	const get = redirectingGet(WP, { 'https://www.wp.test/sitemap.xml': 'https://www.wp.test/sitemap_index.xml' });
	assert.equal((await crawl(db, 'wp', 'https://www.wp.test/', get)).pages, 3);
	const count = async () => (await db.all('SELECT count(*)::int AS n FROM pages WHERE site = ?', ['wp']))[0].n;
	assert.equal(await count(), 3);
	// The sitemap times out: only the home page is read, and the other pages stay.
	await crawl(db, 'wp', 'https://www.wp.test/', async (url: string) => (url.endsWith('.xml') || url.endsWith('.txt') ? null : get(url)));
	assert.equal(await count(), 3);
	// A post is removed from the sitemap: it leaves the index. (Rows from an earlier second.)
	await db.run('UPDATE pages SET fetched_at = ? WHERE site = ?', [0, 'wp']);
	const fewer = { ...WP, 'https://www.wp.test/post-sitemap.xml': '<urlset></urlset>' };
	await crawl(db, 'wp', 'https://www.wp.test/', redirectingGet(fewer, { 'https://www.wp.test/sitemap.xml': 'https://www.wp.test/sitemap_index.xml' }));
	assert.equal(await count(), 2);
});

test('every sitemap robots.txt lists is read, and a child sitemap that fails to load keeps its pages', async () => {
	const pages = {
		'https://two.test/robots.txt': 'Sitemap: https://two.test/post-sitemap.xml\nSitemap: https://two.test/page-sitemap.xml\n',
		'https://two.test/post-sitemap.xml': '<urlset><url><loc>https://two.test/hello/</loc></url></urlset>',
		'https://two.test/page-sitemap.xml': '<urlset><url><loc>https://two.test/</loc></url><url><loc>https://two.test/about/</loc></url></urlset>',
		'https://two.test/': HOME,
		'https://two.test/hello/': SERVICES,
		'https://two.test/about/': SERVICES,
	};
	assert.deepEqual(await sitemapUrls('https://two.test/', redirectingGet(pages, {})), ['https://two.test/hello/', 'https://two.test/', 'https://two.test/about/']);
	const { db } = await freshDb();
	const count = async () => (await db.all('SELECT count(*)::int AS n FROM pages WHERE site = ?', ['two']))[0].n;
	await crawl(db, 'two', 'https://two.test/', redirectingGet(pages, {}));
	assert.equal(await count(), 3);
	// The post sitemap times out: the post stays indexed.
	const { ['https://two.test/post-sitemap.xml']: _, ...partial } = pages;
	await crawl(db, 'two', 'https://two.test/', redirectingGet(partial, {}));
	assert.equal(await count(), 3);
	// The same inside a sitemap index.
	const index = {
		...partial,
		'https://two.test/robots.txt': '',
		'https://two.test/sitemap.xml': '<sitemapindex><sitemap><loc>https://two.test/post-sitemap.xml</loc></sitemap><sitemap><loc>https://two.test/page-sitemap.xml</loc></sitemap></sitemapindex>',
	};
	await crawl(db, 'two', 'https://two.test/', redirectingGet(index, {}));
	assert.equal(await count(), 3);
	// A child sitemap that answers with an error page instead of a sitemap.
	await crawl(db, 'two', 'https://two.test/', redirectingGet({ ...index, 'https://two.test/post-sitemap.xml': '<html><body>Down for maintenance</body></html>' }, {}));
	assert.equal(await count(), 3);
});

test('a page that redirects to a skipped page is left out, and more than five robots.txt sitemaps turn pruning off', async () => {
	const { db } = await freshDb();
	const count = async (site: string) => (await db.all('SELECT count(*)::int AS n FROM pages WHERE site = ?', [site]))[0].n;
	const moved = {
		'https://moved.test/sitemap.xml': '<urlset><url><loc>https://moved.test/</loc></url><url><loc>https://moved.test/old/</loc></url></urlset>',
		'https://moved.test/': HOME,
		'https://moved.test/private/': SERVICES,
	};
	await crawl(db, 'moved', 'https://moved.test/', redirectingGet(moved, { 'https://moved.test/old/': 'https://moved.test/private/' }), { about: '', skip_pages: ['/private/'] });
	assert.equal(await count('moved'), 1);

	const many: Record<string, string> = { 'https://many.test/': HOME };
	let robots = '';
	for (let i = 1; i <= 6; i++) {
		robots += `Sitemap: https://many.test/s${i}.xml\n`;
		many[`https://many.test/s${i}.xml`] = `<urlset><url><loc>https://many.test/p${i}/</loc></url></urlset>`;
		many[`https://many.test/p${i}/`] = SERVICES;
	}
	await db.run('INSERT INTO pages(site,url,title,description,body,lang,fetched_at) VALUES (?,?,?,?,?,?,?)', ['many', 'https://many.test/p6/', 'P6', '', 'Page six', 'en', 0]);
	await crawl(db, 'many', 'https://many.test/', redirectingGet({ ...many, 'https://many.test/robots.txt': robots }, {}));
	// Five sitemaps are read; the page from the sixth stays.
	assert.equal(await count('many'), 7); // the home page, five read, and the sixth's page kept
});

test('sitemap parsing: long whitespace, brackets and CDATA, one home page, and limits and failed listed sitemaps stop pruning', async () => {
	const t = Date.now();
	const slow = { 'https://p.test/sitemap.xml': '<urlset><url><loc>' + ' '.repeat(64000) + '</loc></url></urlset>' };
	assert.deepEqual(await sitemapUrls('https://p.test/', redirectingGet(slow, {})), ['https://p.test/']);
	assert.ok(Date.now() - t < 1000);
	const odd = { 'https://p.test/sitemap.xml': '<urlset><url><loc> https://p.test/products?filter[color]=red </loc></url><url><loc><![CDATA[https://p.test/a?x=1&y=2]]></loc></url><url><loc>https://www.p.test/</loc></url></urlset>' };
	assert.deepEqual(await sitemapUrls('https://p.test/', redirectingGet(odd, {})), ['https://p.test/products?filter[color]=red', 'https://p.test/a?x=1&y=2', 'https://www.p.test/']);

	const { db } = await freshDb();
	const count = async (site: string) => (await db.all('SELECT count(*)::int AS n FROM pages WHERE site = ?', [site]))[0].n;
	const seed = (site: string, url: string) => db.run('INSERT INTO pages(site,url,title,description,body,lang,fetched_at) VALUES (?,?,?,?,?,?,?)', [site, url, 'Old', '', 'Old page', 'en', 0]);
	// robots.txt lists a sitemap that fails; /sitemap.xml loads but does not make the list whole.
	await seed('fb', 'https://fb.test/old/');
	await crawl(db, 'fb', 'https://fb.test/', redirectingGet({ 'https://fb.test/robots.txt': 'Sitemap: https://fb.test/posts.xml', 'https://fb.test/sitemap.xml': '<urlset><url><loc>https://fb.test/</loc></url></urlset>', 'https://fb.test/': HOME }, {}));
	assert.equal(await count('fb'), 2);
	// robots.txt itself times out: /sitemap.xml loads, but other sitemaps it may list are unknown.
	await crawl(db, 'fb', 'https://fb.test/', async (url: string) => url.endsWith('/robots.txt') ? null : redirectingGet({ 'https://fb.test/sitemap.xml': '<urlset><url><loc>https://fb.test/</loc></url></urlset>', 'https://fb.test/': HOME }, {})(url));
	assert.equal(await count('fb'), 2);
	// More pages than the crawl reads: nothing is dropped.
	const big: Record<string, string> = { 'https://big.test/': HOME };
	const locs = Array.from({ length: 160 }, (_, i) => `https://big.test/p${i}/`);
	big['https://big.test/sitemap.xml'] = '<urlset>' + locs.map((l) => `<url><loc>${l}</loc></url>`).join('') + '</urlset>';
	for (const l of locs) big[l] = SERVICES;
	await seed('big', 'https://big.test/p159/');
	await crawl(db, 'big', 'https://big.test/', redirectingGet(big, {}));
	assert.equal(await count('big'), 151); // the home page, 149 read, and the old page kept
});

test('an older crawl never drops a page that a newer crawl stored while it ran', async () => {
	const { db } = await freshDb();
	const count = async () => (await db.all('SELECT count(*)::int AS n FROM pages WHERE site = ?', ['race']))[0].n;
	const before = { 'https://race.test/sitemap.xml': '<urlset><url><loc>https://race.test/</loc></url></urlset>', 'https://race.test/': HOME, 'https://race.test/new/': SERVICES };
	const after = { ...before, 'https://race.test/sitemap.xml': '<urlset><url><loc>https://race.test/</loc></url><url><loc>https://race.test/new/</loc></url></urlset>' };
	// The older crawl reads the sitemap without /new/, then waits on its page while the newer crawl runs.
	let release = () => {};
	const held = new Promise<void>((resolve) => { release = resolve; });
	const slow = redirectingGet(before, {});
	const older = crawl(db, 'race', 'https://race.test/', async (url: string) => {
		if (url === 'https://race.test/') await held;
		return slow(url);
	});
	await crawl(db, 'race', 'https://race.test/', redirectingGet(after, {}));
	assert.equal(await count(), 2);
	release();
	await older;
	assert.equal(await count(), 2);
});

test('a crawl paused in its sitemap read keeps pages a newer crawl stored, later or in the same second', async (t) => {
	let clock = 1_800_000_000_000;
	t.mock.method(Date, 'now', () => clock);
	const { db } = await freshDb();
	const urls = async (site: string) => (await db.all('SELECT url FROM pages WHERE site = ? ORDER BY url', [site])).map((r) => String(r.url));
	for (const [site, step] of [['later', 3000], ['same', 0]] as const) {
		const host = `https://${site}.test/`;
		const before = { [host + 'sitemap.xml']: `<urlset><url><loc>${host}</loc></url></urlset>`, [host]: HOME, [host + 'new/']: SERVICES };
		const after = { ...before, [host + 'sitemap.xml']: `<urlset><url><loc>${host}</loc></url><url><loc>${host}new/</loc></url></urlset>` };
		// The older crawl starts, then waits while reading its sitemap.
		let release = () => {};
		const held = new Promise<void>((resolve) => { release = resolve; });
		const plain = redirectingGet(before, {});
		const older = crawl(db, site, host, async (url: string) => {
			if (url === host + 'sitemap.xml') await held;
			return plain(url);
		});
		await new Promise((resolve) => setImmediate(resolve));
		clock += step; // 'later': the newer crawl runs seconds after; 'same': within the same second.
		await crawl(db, site, host, redirectingGet(after, {}));
		assert.deepEqual(await urls(site), [host, host + 'new/']);
		clock += 2000;
		release();
		await older;
		assert.deepEqual(await urls(site), [host, host + 'new/'], site);
	}
});
