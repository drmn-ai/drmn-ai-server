/**
 * The site content the assistant answers from. A WordPress site has its own database; a hosted site
 * is read from its public pages instead: the sitemap names them, a crawl stores their text, and a
 * question finds the best matches by keyword, like the plugin's search.
 */
import type { Db } from '../store.ts';
import { now } from '../store.ts';
import { safeGet, type HttpResponse } from '../http.ts';

export interface PageHit {
	title: string;
	url: string;
	excerpt: string;
}

export interface Knowledge {
	/** A short description of the site: name, tagline, and main pages. */
	overview(): Promise<string>;
	search(query: string, limit?: number): Promise<PageHit[]>;
}

const STOPWORDS = new Set(['the', 'and', 'for', 'are', 'with', 'you', 'your', 'that', 'this', 'what', 'when', 'where', 'which', 'how', 'can', 'does', 'have', 'has', 'from', 'about', 'user', 'users', 'wants', 'want', 'would', 'like', 'please', 'personal', 'agent', 'words', 'own', 'their', 'they', 'them', 'there', 'who', 'why', 'will', 'was', 'were', 'not', 'but', 'any', 'all', 'les', 'des', 'une', 'est', 'pour', 'que', 'qui', 'dans', 'avec', 'sur', 'vous', 'votre']);

const MAX_PAGES = 150;
const MAX_TEXT = 30000;

/** What the site owner tells the assistant about the business and which pages to leave out. */
export interface KnowledgeRules {
	/** The owner's own facts about the business. Read first, and preferred over the pages. */
	about: string;
	/** Pages to leave out: a path such as /home-classic/ or a full address on the site. */
	skip_pages: string[];
}

export const NO_RULES: KnowledgeRules = { about: '', skip_pages: [] };

const MAX_ABOUT = 8000;
const MAX_SKIP = 300;
const PLACEHOLDER = /\blorem\s+ipsum\b|\bdolor\s+sit\s+amet\b/i;
/** A page with less of its own text than this, once demo sentences are gone, counts as a demo page. */
const MIN_REAL_TEXT = 200;

/** The text with every sentence or line of demo copy taken out and the spaces collapsed. */
export function withoutPlaceholder(text: string): string {
	return text
		.split(/(?<=[.!?])\s+|\r?\n/u)
		.filter((part) => !PLACEHOLDER.test(part))
		.join(' ')
		.replace(/\s+/gu, ' ')
		.trim();
}

/** True when a page is mostly theme demo copy. A real page that keeps one demo section is not. */
export function isPlaceholder(text: string): boolean {
	return PLACEHOLDER.test(text) && [...withoutPlaceholder(text)].length < MIN_REAL_TEXT;
}

/** The path of an address or bare path: lower case, decoded, a slash at each end. Empty for the home page. */
export function pagePath(address: string): string {
	let path = address.trim();
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(path)) {
		try {
			path = new URL(path).pathname;
		} catch {
			return '';
		}
	} else {
		path = path.replace(/[?#][\s\S]*$/, '');
	}
	try {
		path = decodeURIComponent(path);
	} catch {
		// Keep it as written.
	}
	path = path.toLowerCase().replace(/^[/ \t]+|[/ \t]+$/g, '');
	return path === '' ? '' : `/${path}/`;
}

/** The paths to skip. Blank and # lines are ignored, and the home page can't be skipped. */
export function skipPaths(entries: string[]): Set<string> {
	const paths = new Set<string>();
	for (const entry of entries.slice(0, MAX_SKIP)) {
		const line = entry.trim();
		const path = line === '' || line.startsWith('#') ? '' : pagePath(line);
		if (path !== '') {
			paths.add(path);
		}
	}
	return paths;
}

/** The owner's facts as a block of the site information, or empty when there are none. */
export function aboutBlock(about: string): string {
	const text = about.trim();
	return text === '' ? '' : `About the business, written by the site owner (most current; prefer it over the pages):\n${[...text].slice(0, MAX_ABOUT).join('')}`;
}

/** Keeps the lines of a page and takes out the demo sentences inside them. */
function cleanBody(body: string): string {
	return body
		.split('\n')
		.map((line) => (PLACEHOLDER.test(line) ? withoutPlaceholder(line) : line))
		.filter((line) => line !== '')
		.join('\n');
}

interface PageRow {
	url: string;
	title: string;
	description: string;
	body: string;
	lang: string;
}

export function words(text: string): string[] {
	const found = new Map<string, number>();
	for (const word of text.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
		if ([...word].length >= 3 && !STOPWORDS.has(word)) {
			found.set(word, [...word].length);
		}
	}
	return [...found.entries()].sort((a, b) => b[1] - a[1]).map(([w]) => w);
}

function clip(text: string, length: number): string {
	const chars = [...text];
	return chars.length > length ? chars.slice(0, length).join('') + '…' : text;
}

/** The part of a page around its best match, so a long page still gives the right passage. */
function passage(body: string, terms: string[], length: number): string {
	const lower = body.toLowerCase();
	let at = -1;
	for (const term of terms) {
		at = lower.indexOf(term);
		if (at >= 0) {
			break;
		}
	}
	if (at < 300 || body.length <= length) {
		return clip(body, length);
	}
	const start = body.lastIndexOf(' ', at - 300) + 1;
	return '…' + clip(body.slice(start), length);
}

export class SiteKnowledge implements Knowledge {
	private db: Db;
	private site: string;
	private name: string;
	private website: string;
	private rules: KnowledgeRules;

	constructor(db: Db, site: string, name: string, website: string, rules: KnowledgeRules = NO_RULES) {
		this.rules = rules;
		this.db = db;
		this.site = site;
		this.name = name;
		this.website = website;
	}

	async hasPages(): Promise<boolean> {
		return (await this.db.all('SELECT 1 FROM pages WHERE site = ? LIMIT 1', [this.site])).length > 0;
	}

	private async pages(): Promise<PageRow[]> {
		const rows = (await this.db.all('SELECT url, title, description, body, lang FROM pages WHERE site = ? ORDER BY url', [this.site])) as unknown as PageRow[];
		const skip = skipPaths(this.rules.skip_pages);
		return rows.filter((page) => !skip.has(pagePath(page.url)) && !isPlaceholder(page.body));
	}

	/** Rank public passages rather than entire pages so two questions can cite different
	 * parts of the same policy. Never fetch links supplied by the model or the visitor. */
	async reviewPassages(questions: string[], answers: string[]): Promise<PageHit[]> {
		const terms = (lines: string[]) => new Set(lines.flatMap(line => words(line).slice(0, 16)));
		const primary = terms(questions);
		const secondary = terms(answers);
		const origin = new URL(this.website).origin;
		const ranked: (PageHit & { score: number })[] = [];
		for (const page of await this.pages()) {
			if (!URL.canParse(page.url) || page.url.length > 1000) continue;
			const url = new URL(page.url);
			if (url.protocol !== 'https:' || url.origin !== origin || url.username || url.password) continue;
			const cited = answers.some(answer => answer.includes(page.url));
			const title = clip(page.title || url.pathname, 140);
			const candidates = [];
			// Keep paragraph boundaries when possible, even far down a long page.
			for (const line of cleanBody(page.body).split('\n')) {
				const chars = [...line.trim()];
				for (let start = 0; start < chars.length; start += 640) {
					const excerpt = chars.slice(start, start + 720).join('').trim();
					if (!excerpt) continue;
					let score = 0;
					for (const word of words(excerpt)) {
						if (primary.has(word)) score += 3;
						if (secondary.has(word)) score++;
					}
					if (score) candidates.push({ title, url: page.url, excerpt, score: score + (cited ? 3 : 0) });
					if (start + 720 >= chars.length) break;
				}
			}
			ranked.push(...candidates.sort((a, b) => b.score - a.score).slice(0, 4));
		}
		return ranked.sort((a, b) => b.score - a.score).slice(0, 10)
			.map(({ title, url, excerpt }) => ({ title, url, excerpt }));
	}

	async overview(): Promise<string> {
		const pages = await this.pages();
		const home = pages.find((p) => p.url.replace(/\/$/, '') === this.website.replace(/\/$/, '')) ?? pages[0];
		const facts = aboutBlock(this.rules.about);
		const lines = [...(facts ? [facts] : []), `Name: ${this.name}`, `Address: ${this.website}`];
		if (home?.description) {
			lines.push(`Tagline: ${home.description}`);
		}
		if (home?.lang) {
			lines.push(`Language: ${home.lang}`);
		}
		if (home) {
			lines.push(`Home page: ${clip(home.body, 1200)}`);
		}
		if (pages.length) {
			lines.push('Pages:');
			for (const page of pages.slice(0, 30)) {
				lines.push(`- ${page.title || page.url}: ${page.url}`);
			}
		}
		return lines.join('\n');
	}

	async search(query: string, limit = 4): Promise<PageHit[]> {
		const terms = words(query).slice(0, 6);
		if (!terms.length) {
			return [];
		}
		const scored: { page: PageRow; score: number }[] = [];
		for (const page of await this.pages()) {
			const title = page.title.toLowerCase();
			const body = page.body.toLowerCase();
			let score = 0;
			for (const term of terms) {
				const inBody = Math.min(5, body.split(term).length - 1);
				score += (title.includes(term) ? 6 : 0) + inBody * (1 + term.length / 10);
			}
			if (score > 0) {
				scored.push({ page, score });
			}
		}
		scored.sort((a, b) => b.score - a.score);
		return scored.slice(0, limit).map(({ page }) => ({
			title: page.title || page.url,
			url: page.url,
			excerpt: passage(page.body, terms, 1500),
		}));
	}
}

// ---------------------------------------------------------------- crawling

function decodeEntities(text: string): string {
	const named: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', mdash: '—', ndash: '–', hellip: '…' };
	return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (all, code: string) => {
		if (code[0] === '#') {
			const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
			return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : all;
		}
		return named[code.toLowerCase()] ?? all;
	});
}

function attr(tag: string, name: string): string {
	const m = new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(tag);
	return m ? decodeEntities(m[2] ?? m[3] ?? '') : '';
}

/** The readable parts of an HTML page: title, description, language, and the text people see. */
export function readPage(html: string): { title: string; description: string; lang: string; body: string } {
	const title = decodeEntities((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? '').trim());
	let description = '';
	for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
		const key = (attr(tag, 'name') || attr(tag, 'property')).toLowerCase();
		if (key === 'description' || (key === 'og:description' && description === '')) {
			description = attr(tag, 'content').trim();
		}
	}
	const lang = attr(/<html\b[^>]*>/i.exec(html)?.[0] ?? '', 'lang');
	const main = /<body\b[^>]*>([\s\S]*)<\/body>/i.exec(html)?.[1] ?? html;
	const body = decodeEntities(
		main
			.replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1>/gi, ' ')
			.replace(/<!--[\s\S]*?-->/g, ' ')
			.replace(/<\/?(br|p|div|h[1-6]|li|ul|ol|section|article|nav|header|footer|main|blockquote|tr|table)\b[^>]*>/gi, '\n')
			.replace(/<[^>]+>/g, ' '),
	)
		.replace(/[ \t\r\f\v ]+/g, ' ')
		.replace(/ *\n[\s]*/g, '\n')
		.trim()
		.split('\n')
		.filter((line, i, all) => line !== '' && all.indexOf(line) === i) // Menus and footers repeat; keep each line once.
		.join('\n');
	return { title, description, lang, body: clip(body, MAX_TEXT) };
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
/** Child sitemaps of archives, authors and media: they repeat what the posts and pages already say. */
const ARCHIVE_SITEMAP = /\/(attachment|author|category|post_tag|tag|post_format)-sitemap\d*\.xml$|\/wp-sitemap-(users|taxonomies)-/i;

/** The same site: one host, with or without "www.". */
function sameSite(url: URL, website: URL): boolean {
	const bare = (host: string) => host.replace(/^www\./, '');
	return bare(url.host) === bare(website.host);
}

/**
 * An address on the site, made https when the site is https. WordPress plugins often list http://
 * addresses in their sitemaps, and the crawler only reads https. Null for another site.
 */
function onSite(address: string, website: URL, base?: string): string | null {
	try {
		const url = new URL(address, base);
		if (!sameSite(url, website) || (url.protocol !== 'https:' && url.protocol !== 'http:')) {
			return null;
		}
		const http = url.protocol === 'http:' && website.protocol === 'https:';
		// Keep the address as the site wrote it, so pages read before keep their row.
		const href = base === undefined && /^https?:\/\//i.test(address) ? address : url.href;
		return http ? href.replace(/^http:/i, 'https:') : href;
	} catch {
		return null;
	}
}

/**
 * Reads an address on the site, following at most three redirects that stay on the site, such as
 * WordPress sending /sitemap.xml to /wp-sitemap.xml or /sitemap_index.xml. `url` is where it ended.
 */
async function getOnSite(address: string, website: URL, get: typeof safeGet, maxBytes: number, accept: string): Promise<(HttpResponse & { url: string }) | null> {
	let url = address;
	for (let hop = 0; hop < 4; hop++) {
		const response = await get(url, maxBytes, 15000, accept);
		if (response === null || !REDIRECTS.has(response.status)) {
			return response && { ...response, url };
		}
		const next = onSite(response.headers.get('location') ?? '', website, url);
		if (next === null || next === url) {
			return null;
		}
		url = next;
	}
	return null;
}

/** The sitemaps robots.txt lists, read as https on the site. All of them together make the sitemap. */
async function robotsSitemaps(website: URL, get: typeof safeGet): Promise<{ roots: string[]; truncated: boolean }> {
	const roots: string[] = [];
	let truncated = false;
	const robots = await getOnSite(new URL('/robots.txt', website).href, website, get, 200_000, 'text/plain');
	// A robots.txt that could not be read may list sitemaps we never see: not the same as no file.
	if (robots === null || robots.status === 429 || robots.status >= 500) {
		truncated = true;
	}
	if (robots !== null && robots.status === 200) {
		for (const m of robots.body.matchAll(/^\s*sitemap\s*:\s*(\S+)/gim)) {
			const url = onSite(m[1], website);
			if (url !== null && !roots.includes(url)) {
				if (roots.length < 5) {
					roots.push(url);
				} else {
					truncated = true;
				}
			}
		}
	}
	return { roots, truncated };
}

/**
 * Page URLs from the site's sitemap, one level of sitemap indexes deep, on the site's own host.
 * The sitemaps robots.txt lists are read together; without them, the first of /sitemap.xml,
 * /sitemap_index.xml and /wp-sitemap.xml that loads (WordPress's included).
 * `complete` is true only when a sitemap was read and every sitemap it names loaded too. When no
 * sitemap could be read, the list is just the home page.
 */
export async function readSitemap(website: string, get: typeof safeGet = safeGet): Promise<{ urls: string[]; complete: boolean }> {
	const site = new URL(website);
	// One lazy scan per entry, then trim and unwrap CDATA in code: no regex backtracking on long whitespace.
	const locs = (xml: string) => [...xml.matchAll(/<loc>([\s\S]*?)<\/loc>/gi)].map((m) => {
		const text = m[1].trim();
		const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(text);
		return cdata ? cdata[1].trim() : decodeEntities(text);
	}).filter((loc) => loc !== '' && !/\s/.test(loc));
	const urls: string[] = [];
	let missed = false;
	const visit = (list: string[]) => {
		for (const loc of list) {
			const url = onSite(loc, site);
			if (url !== null && !urls.includes(url)) {
				if (urls.length < MAX_PAGES) {
					urls.push(url);
				} else {
					missed = true; // Pages past the cap are not read, so the list is not the whole site.
				}
			}
		}
	};
	/** Reads one sitemap or sitemap index. False when it did not load. */
	const read = async (root: string): Promise<boolean> => {
		const sitemap = await getOnSite(root, site, get, 2_000_000, 'application/xml');
		if (sitemap === null || sitemap.status !== 200 || !/<(urlset|sitemapindex)\b/i.test(sitemap.body)) {
			return false;
		}
		if (/<sitemapindex\b/i.test(sitemap.body)) {
			const children = locs(sitemap.body).filter((child) => !ARCHIVE_SITEMAP.test(child));
			missed ||= children.length > 20;
			for (const child of children.slice(0, 20)) {
				const address = onSite(child, site);
				const sub = address === null ? null : await getOnSite(address, site, get, 2_000_000, 'application/xml');
				if (sub !== null && sub.status === 200 && /<urlset\b/i.test(sub.body)) {
					visit(locs(sub.body));
				} else if (address !== null) {
					missed = true;
				}
			}
		} else {
			visit(locs(sitemap.body));
		}
		return true;
	};
	let found = false;
	const listed = await robotsSitemaps(site, get);
	// Sitemaps past the cap are not read, so the list is not the whole site.
	missed ||= listed.truncated;
	for (const root of listed.roots) {
		if (await read(root)) {
			found = true;
		} else {
			missed = true;
		}
	}
	// Listed sitemaps that failed stay counted as missing, so a fallback does not make the list whole.
	if (!found) {
		for (const path of ['/sitemap.xml', '/sitemap_index.xml', '/wp-sitemap.xml']) {
			if (await read(new URL(path, site).href)) {
				found = true;
				break;
			}
		}
	}
	// The home page once, whether the sitemap writes it with or without "www." or a trailing slash.
	const key = (u: string) => u.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '').toLowerCase();
	if (!urls.some((u) => key(u) === key(website))) {
		urls.unshift(website);
	}
	if (urls.length > MAX_PAGES) {
		missed = true;
	}
	return { urls: urls.slice(0, MAX_PAGES), complete: found && !missed };
}

/** Page URLs from a sitemap or sitemap index, one level of indexes deep, on the site's own host. */
export async function sitemapUrls(website: string, get: typeof safeGet = safeGet): Promise<string[]> {
	return (await readSitemap(website, get)).urls;
}

/** Reads the site's pages into the database. Pages that are gone from the sitemap are dropped. */
export async function crawl(db: Db, site: string, website: string, get: typeof safeGet = safeGet, rules: KnowledgeRules = NO_RULES, prune = true): Promise<{ pages: number; failed: string[] }> {
	const skip = skipPaths(rules.skip_pages);
	const home = new URL(website);
	// Taken before the sitemap is read: any row written at or after it may come from a newer crawl.
	const started = now();
	const sitemap = await readSitemap(website, get);
	const urls = sitemap.urls.filter((url) => !skip.has(pagePath(url)));
	const failed: string[] = [];
	const kept: string[] = [];
	const queue = [...urls];
	const worker = async () => {
		for (let url = queue.shift(); url !== undefined; url = queue.shift()) {
			const response = await getOnSite(url, home, get, 3_000_000, 'text/html');
			if (response === null || response.status !== 200) {
				failed.push(url);
				continue;
			}
			if (skip.has(pagePath(response.url))) {
				continue; // It redirects to a page the owner left out: drop it too.
			}
			const page = readPage(response.body);
			if (isPlaceholder(page.body)) {
				continue; // A demo page: leave it out, and drop it if it was read before.
			}
			page.body = cleanBody(page.body);
			await db.run(
				`INSERT INTO pages (site, url, title, description, body, lang, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT (site, url) DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description,
				 body = EXCLUDED.body, lang = EXCLUDED.lang, fetched_at = EXCLUDED.fetched_at`,
				[site, url, page.title, page.description, page.body, page.lang, now()],
			);
			kept.push(url);
		}
	};
	await Promise.all([worker(), worker(), worker(), worker()]);
	// Drop pages only when the whole sitemap was read. Without it, or with a part missing, a page
	// absent from the list may still be on the site.
	if (prune && sitemap.complete && kept.length) {
		const known = await db.all('SELECT url FROM pages WHERE site = ?', [site]);
		for (const row of known) {
			if (!kept.includes(String(row.url)) && !failed.includes(String(row.url))) {
				// Only rows written before this crawl began: a newer crawl, even one in the same second,
				// writes rows at or after this start, and those stay.
				await db.run('DELETE FROM pages WHERE site = ? AND url = ? AND fetched_at < ?', [site, String(row.url), started]);
			}
		}
	}
	return { pages: kept.length, failed };
}
