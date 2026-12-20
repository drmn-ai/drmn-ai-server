import { now, type Db } from './store.ts';
import { shopperPrompt, type Profile } from './shopper.ts';

// Private transport from the account service. No URL, visitor, goal, transcript, site
// configuration, API key or report is needed. An account exists while it has links.
const id = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);
const memberId = (v: unknown): v is string => typeof v === 'string' && /^[1-9][0-9]{0,17}$/.test(v);
function reply(body: object, status = 200) {
	return Response.json(body, { status, headers: { 'cache-control': 'private, no-store' } });
}

export async function wordpress(request: Request, db: Db) {
	if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/json') return reply({}, 405);
	const raw = await request.text();
	if (raw.length > 256) return reply({}, 413);
	const input = (() => { try { return JSON.parse(raw); } catch { return null; } })();
	if (!input || Object.keys(input).some(k => !['action','member','link'].includes(k))) return reply({}, 400);
	const { action, member, link } = input;
	if (action === 'list' || action === 'delete') {
		if (!memberId(member) || link !== undefined) return reply({}, 400);
		if (action === 'delete') {
			await db.run('DELETE FROM doorman_wp_links WHERE member=?', [member]);
			return reply({ removed:true });
		}
		const rows = await db.all('SELECT count(*)::int AS total FROM doorman_wp_links WHERE member=? AND (confirmed OR created>?)', [member,now()-600]);
		return reply({ count: rows[0].total });
	}
	if (!id(link)) return reply({}, 400);
	if (action === 'approve') {
		if (!memberId(member)) return reply({}, 400);
		// A second approval cannot reassign a connection, even between two GitHub sessions.
		const count = await db.run('INSERT INTO doorman_wp_links(link,member,created) VALUES(?,?,?) ON CONFLICT DO NOTHING', [link, member, now()]);
		return reply({ approved: count === 1 }, count ? 200 : 409);
	}
	if (member !== undefined) return reply({}, 400);
	if (action === 'disconnect') {
		await db.run('DELETE FROM doorman_wp_links WHERE link=?', [link]);
		return reply({ connected: false });
	}
	if (action === 'check') {
		await db.run('UPDATE doorman_wp_links SET confirmed=true WHERE link=? AND confirmed=false AND created>?', [link,now()-600]);
	} else if (action !== 'profiles') return reply({},400);
	const connected = !!(await db.all('SELECT 1 FROM doorman_wp_links WHERE link=? AND confirmed=true', [link])).length;
	if (!connected || action === 'check') return reply({ connected });
	// All clients get the same library. WordPress selects a profile locally.
	const profiles = Object.fromEntries((['skeptic','budget','returning','comparing'] as Profile[]).map(profile =>
		[profile, [0, 2, 4].map(n => shopperPrompt(profile, n))]));
	return reply({ connected, profiles });
}
