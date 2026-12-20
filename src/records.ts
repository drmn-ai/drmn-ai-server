import type { Db } from './store.ts';
import type { SiteConfig } from './sites.ts';

// The site is resolved by the console against the server allowlist before reaching here.
// There is no "all sites" query, general SQL interface, or bulk deletion.
export async function records(request: Request, db: Db, site: SiteConfig) {
	const reply = (status: number, data: object = {}) => Response.json({ domain: site.domain, ...data },
		{ status, headers: { 'cache-control': 'private, no-store' } });
	if (request.method !== 'POST' || request.headers.get('content-type') !== 'application/json') return reply(405);
	const raw = await request.text();
	if (Buffer.byteLength(raw) > 1024) return reply(413);
	let body;
	try { body = JSON.parse(raw); } catch { return reply(400); }
	if (!body || body.domain !== site.domain || !['lead', 'conversation'].includes(body.kind)) return reply(400);
	const { action, kind, id, confirm, cursor, email } = body;
	const lead = kind === 'lead';
	const validId = (key: unknown) => typeof key === 'string' && (lead
		? /^[1-9][0-9]{0,18}$/.test(key) && BigInt(key) <= 9223372036854775807n
		: /^cnv_[a-zA-Z0-9_-]{20}$/.test(key));
	const allowed = ['domain', 'kind', 'action', ...(action === 'list' ? ['cursor', 'email'] : action === 'delete' ? ['id', 'confirm'] : ['id'])];
	if (Object.keys(body).some(k => !allowed.includes(k))) return reply(400);
	if (action === 'list') {
		if (cursor !== undefined && (!cursor || !validId(cursor.id) || !Number.isSafeInteger(cursor.at) || cursor.at < 0)) return reply(400);
		if (email !== undefined && (!lead || typeof email !== 'string' || email.length > 254 || /[\x00-\x1f]/.test(email))) return reply(400);
		const query = lead
			? "SELECT id, created_at, channel, left(email,1) || '•••' AS hint FROM leads"
			: "SELECT id, created_at, closed FROM conversations";
		const rows = await db.all(query + ' WHERE site=?' + (email ? ' AND lower(email)=lower(?)' : '') +
			(cursor ? ' AND (created_at, id) < (?, ?)' : '') + ' ORDER BY created_at DESC, id DESC LIMIT 16',
			[site.id, ...(email ? [email] : []), ...(cursor ? [cursor.at, cursor.id] : [])]);
		const items = rows.slice(0, 15).map(r => ({
			id: String(r.id), at: Number(r.created_at),
			...(lead ? { hint: r.hint, channel: r.channel } : { closed: Number(r.closed) === 1 }),
		}));
		return reply(200, { items, more: rows.length > items.length });
	}
	if (!validId(id)) return reply(400);
	if (action === 'export') {
		// Omit session identifiers, owner keys, replay keys and internal locks.
		const [record] = await db.all(lead
			? 'SELECT id, created_at, email, name, phone, summary, page_url, channel, delivered FROM leads WHERE site=? AND id=?'
			: `SELECT c.id, c.created_at, c.updated_at, c.closed, c.client_name, c.context,
				(SELECT json_agg(e.body::json ORDER BY e.seq) FROM events e WHERE e.conversation_id=c.id) AS events
				FROM conversations c WHERE c.site=? AND c.id=?`, [site.id, id]);
		return record ? reply(200, { kind, record }) : reply(404);
	}
	if (action !== 'delete' || confirm !== site.domain + '/' + kind + '/' + id) return reply(400);
	if (lead) return await db.run('DELETE FROM leads WHERE site=? AND id=?', [site.id, id])
		? reply(200, { deleted: id }) : reply(404);
	// One atomic statement. Never interrupt an active conversation or a pending response.
	const deleted = await db.all(`WITH removed AS (
			DELETE FROM conversations WHERE site=? AND id=? AND closed=1 AND working=0
				AND lock_until < extract(epoch from now()) RETURNING id
		), clear_events AS (DELETE FROM events WHERE conversation_id IN (SELECT id FROM removed)),
		clear_requests AS (DELETE FROM requests WHERE conversation_id IN (SELECT id FROM removed))
		SELECT id FROM removed`, [site.id, id]);
	return deleted.length ? reply(200, { deleted: id }) : reply(409);
}
