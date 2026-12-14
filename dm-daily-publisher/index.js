/* WorldFront.News DM daily publisher — Cloudflare Worker (cron).
 *
 * Fires hourly and calls the Astro endpoint POST /api/dm-publish-due,
 * which publishes up to the daily quota (default 4) of oldest DM car
 * article drafts. The endpoint itself enforces the quota, so running
 * hourly is safe: after 4 are published today it publishes nothing
 * until tomorrow (UTC).
 *
 * Secret: DM_MOTOR_WEBHOOK_SECRET (same value as the Pages project).
 *   npx wrangler secret put DM_MOTOR_WEBHOOK_SECRET
 */
export default {
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(run(env));
  },
};

async function run(env) {
  const secret = env.DM_MOTOR_WEBHOOK_SECRET || '';
  if (!secret) {
    console.log('[dm-publisher] DM_MOTOR_WEBHOOK_SECRET is not set — nothing to do.');
    return;
  }
  const url = env.WF_SITE_URL || 'https://www.worldfront.news';
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/api/dm-publish-due`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dm-secret': secret },
      body: '{}',
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    console.log('[dm-publisher] publish-due', res.status, text.slice(0, 400));
  } catch (e) {
    console.log('[dm-publisher] publish-due failed:', String((e && e.message) || e));
  }
}
