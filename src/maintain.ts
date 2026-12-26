/**
 * The daily upkeep: read each site's pages again, close conversations idle for a day, delete closed
 * ones after 90 days, and drop expired cache entries, as the plugin's daily tidy does. A managed site
 * that published a resolved-lead interval also has its resolved leads past that interval deleted.
 */
import { purgeAgentTests } from './agent-test.ts';
import { crawl } from './core/knowledge.ts';
import { Conversations } from './core/conversations.ts';
import { DbCache, type Db } from './store.ts';
import type { SiteConfig } from './sites.ts';
import { safeGet } from './http.ts';
import { vapiLifecycle } from './voice/vapi.ts';

/**
 * `managed` is the list of sites the console manages now (see `managedSites`). A site outside it uses
 * its deployment configuration, where expiry is off, even if an older saved setting is still stored.
 */
export async function maintain(db: Db, sites: SiteConfig[], managed: ReadonlySet<string>, get: typeof safeGet = safeGet): Promise<Record<string, unknown>> {
	const report: Record<string, Record<string, unknown>> = {};
	const cache = new DbCache(db);
	// Expire leads for every site first: a slow crawl of one site's pages must not hold up another
	// site's retention, or leave it undone if the run is stopped at its time limit.
	for (const site of sites) {
		const result: Record<string, unknown> = (report[site.id] = {});
		if (managed.has(site.id)) {
			try {
				// Only explicitly published intervals can expire a resolved request.
				// Check the current status and setting in the same statement.
				result.expired = await db.run(`DELETE FROM leads AS l USING doorman_settings AS s
					WHERE l.site=? AND s.site=l.site AND s.revision>0 AND l.resolved_at>0
					AND l.resolved_at <= extract(epoch FROM now()) - 86400 *
					CASE s.changes->'resolved_days'
						WHEN '30'::jsonb THEN 30 WHEN '90'::jsonb THEN 90
						WHEN '180'::jsonb THEN 180 WHEN '365'::jsonb THEN 365 END`, [site.id]);
			} catch {
				// One site's failure must not stop the other sites or the cleanup below.
				result.expiry_error = 'Lead expiry failed';
			}
		}
	}
	for (const site of sites) {
		try {
			Object.assign(report[site.id], await crawl(db, site.id, site.website, get, { about: site.about, skip_pages: site.skip_pages }));
		} catch (e) {
			report[site.id].error = String(e);
		}
	}
	// Tidying writes only closing messages, so it needs no brain.
	const conversations = new Conversations(db, { reply: async () => '' }, (job) => void job());
	await purgeAgentTests(db);
	await db.run("DELETE FROM doorman_wp_links WHERE confirmed=false AND created < extract(epoch from now()) - 600");
	await conversations.tidy(86400, 90 * 86400);
	await cache.sweep();
	// Do not suppress a warning on the next run if housekeeping failed before the
	// maintenance report could be returned.
	for (const site of sites) {
		// A self-hosted deployment may not have a console. Surface one message per
		// model/phase per 30 days in its ordinary private maintenance report.
		if (!managed.has(site.id) && site.voice && site.voice_provider === 'vapi') {
			const warning = vapiLifecycle(site.ai.voice_models).find(row => row.model === site.ai.voice_model);
			if (warning) {
				try {
					const key = ['model-lifecycle', site.id, warning.model, warning.date, warning.phase, warning.replacementAllowed].join(':');
					if (await cache.incr(key, 30 * 86400) === 1) report[site.id].voice_model_warning = warning;
				} catch {
					// A warning must not stop ordinary maintenance.
				}
			}
		}
	}
	return report;
}
