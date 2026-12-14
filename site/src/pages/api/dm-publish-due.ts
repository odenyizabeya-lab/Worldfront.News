import type { APIRoute } from 'astro';
import { configureTursoFromRuntime, getLibsqlClient } from '../../db/client';

// Daily car-article publisher (called hourly by the worldfront-dm-publisher
// Cloudflare Worker cron, and manually for smoke tests).
//
// Behaviour when enabled (settings.dm_daily_publish = '1'):
//   - Publishes up to settings.dm_daily_quota (default 4) oldest DM car
//     drafts per UTC day, so the news flow stays steady instead of dumping
//     the whole showroom at once.
//   - Already-published-today count includes anything published today under
//     category 'automotive', however it got published.
// Auth: x-dm-secret header (same shared secret as /api/dm-vehicle).
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });

export const POST: APIRoute = async (context) => {
  const runtimeEnv = (context.locals as any)?.runtime?.env as Record<string, unknown> | undefined;
  configureTursoFromRuntime(runtimeEnv);
  const secret = String(runtimeEnv?.DM_MOTOR_WEBHOOK_SECRET || (typeof process !== 'undefined' ? process.env.DM_MOTOR_WEBHOOK_SECRET : '') || '');
  if (!secret) return json({ error: 'DM_MOTOR_WEBHOOK_SECRET is not configured on this site.' }, 503);
  const header = String(context.request.headers.get('x-dm-secret') || context.request.headers.get('authorization') || '')
    .replace(/^Bearer\s+/i, '').trim();
  if (!header || header.length !== secret.length || header !== secret) return json({ error: 'unauthorized' }, 401);

  const client = getLibsqlClient();
  const settingsRes = await client.execute({
    sql: "SELECT key, value FROM settings WHERE key IN ('dm_daily_publish', 'dm_daily_quota')",
    args: []
  });
  const settings: Record<string, string> = {};
  for (const row of settingsRes.rows as any[]) settings[String(row.key)] = String(row.value ?? '');
  if (settings.dm_daily_publish !== '1') {
    return json({ ok: true, skipped: 'daily publishing disabled (settings.dm_daily_publish != 1)', published_now: 0 });
  }
  const quota = Math.max(1, Math.min(20, parseInt(settings.dm_daily_quota || '4', 10) || 4));

  const now = new Date();
  const dayStart = Math.floor(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000);
  const countRes = await client.execute({
    sql: "SELECT COUNT(*) AS c FROM articles WHERE category='automotive' AND status='published' AND published_at >= ?",
    args: [dayStart]
  });
  const publishedToday = Number((countRes.rows[0] as any)?.c || 0);
  const remaining = quota - publishedToday;
  if (remaining <= 0) {
    return json({ ok: true, quota, published_today: publishedToday, published_now: 0 });
  }

  const draftsRes = await client.execute({
    sql: "SELECT guid, slug FROM articles WHERE category='automotive' AND status='draft' AND guid LIKE 'dm:%' ORDER BY fetched_at ASC LIMIT ?",
    args: [remaining]
  });
  const nowTs = Math.floor(Date.now() / 1000);
  const slugs: string[] = [];
  for (const row of draftsRes.rows as any[]) {
    await client.execute({
      sql: "UPDATE articles SET status='published', published_at=?, fetched_at=? WHERE guid=?",
      args: [nowTs, nowTs, String(row.guid)]
    });
    await client.execute({
      sql: "UPDATE dm_cars SET article_status='published', updated_at=? WHERE article_guid=?",
      args: [nowTs, String(row.guid)]
    }).catch(() => {});
    slugs.push(String(row.slug));
  }
  return json({
    ok: true, quota, published_today_before: publishedToday,
    published_now: slugs.length, published_today: publishedToday + slugs.length,
    slugs
  });
};

export const GET: APIRoute = async () => json({ error: 'method not allowed' }, 405);
