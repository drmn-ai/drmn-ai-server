/**
 * Runs the daily upkeep now: `npm run maintain`. On a host other than Vercel, run it once a day.
 * It recrawls each site, expires resolved leads for managed sites that published an interval,
 * closes and deletes old conversations and sweeps the caches, as `api/maintain.ts` does on Vercel.
 */
import { connect, migrate, PgDb } from '../src/store.ts';
import { maintain } from '../src/maintain.ts';
import { managedSites } from '../src/console.ts';
import { SITES, withServedDomain } from '../src/sites.ts';

// The same sites the Node server serves, so the managed list matches DOORMAN_CONTROL_HOSTS there.
const sites = withServedDomain(SITES, process.env.DOORMAN_DOMAIN ?? '');
const sql = connect();
const db = new PgDb(sql);
try {
	await migrate(db);
	const report = await maintain(db, sites, managedSites(sites, process.env));
	console.log(JSON.stringify(report));
	if (Object.values(report).some((r) => r && typeof r === 'object' && ('error' in r || 'expiry_error' in r))) {
		process.exitCode = 1;
	}
} finally {
	await sql.end();
}
