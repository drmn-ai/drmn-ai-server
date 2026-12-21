import { handleSchedule } from '@vercel/schedules';
import { db } from '../src/vercel.ts';
import { maintain } from '../src/maintain.ts';
import { managedSites } from '../src/console.ts';
import { migrate } from '../src/store.ts';
import { SITES } from '../src/sites.ts';

/** Runs daily on Vercel Schedules: a private function with no public URL. */
export const POST = handleSchedule(async () => {
	await migrate(db);
	console.log(JSON.stringify(await maintain(db, SITES, managedSites(SITES, process.env))));
});
