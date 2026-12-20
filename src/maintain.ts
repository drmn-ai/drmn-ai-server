/**
 * The daily upkeep: read each site's pages again, close conversations idle for a day, delete closed
 * ones after 90 days, and drop expired cache entries, as the plugin's daily tidy does.
 */
import { purgeAgentTests } from './agent-test.ts';
import { crawl } from './core/knowledge.ts';
import { Conversations } from './core/conversations.ts';
import { DbCache, type Db } from './store.ts';
import type { SiteConfig } from './sites.ts';
import { safeGet } from './http.ts';

export async function maintain(db: Db, sites: SiteConfig[], get: typeof safeGet = safeGet): Promise<Record<string, unknown>> {
	const report: Record<string, unknown> = {};
	for (const site of sites) {
		try {
			report[site.id] = await crawl(db, site.id, site.website, get, { about: site.about, skip_pages: site.skip_pages });
		} catch (e) {
			report[site.id] = { error: String(e) };
		}
	}
	// Tidying writes only closing messages, so it needs no brain.
	const conversations = new Conversations(db, { reply: async () => '' }, (job) => void job());
	await purgeAgentTests(db);
	await db.run("DELETE FROM doorman_wp_links WHERE confirmed=false AND created < extract(epoch from now()) - 600");
	await conversations.tidy(86400, 90 * 86400);
	await new DbCache(db).sweep();
	return report;
}
