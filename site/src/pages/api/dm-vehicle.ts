import type { APIRoute } from 'astro';
import { configureTursoFromRuntime, getLibsqlClient } from '../../db/client';

// DM Motor Group webhook receiver (server-to-server, shared secret).
// DM's Worker POSTs here the moment a car is published / repriced / sold /
// deleted, with the AI-generated article copy it already produced. We upsert
// the article into the shared Turso DB (guid `dm:<vehicleId>`), honouring the
// same draft-first approval rule as the legacy backend
// (server/integrations/dm-cars.js is the canonical implementation; this
// endpoint mirrors it so www.worldfront.news can accept the push directly).
//
// Header: x-dm-secret: <DM_MOTOR_WEBHOOK_SECRET>  (or Authorization: Bearer)
// Body:   { event, vehicle, article?, autoPublish? }

const DM_BASE = 'https://dmmotorgroup.com';
const SITE = 'https://www.worldfront.news';
const clean = (v: unknown) => String(v ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const asArray = (v: unknown) => (Array.isArray(v) ? v.map((x: any) => clean(typeof x === 'object' && x ? (x.name || x.title || x.label || '') : x)).filter(Boolean) : []);
const numOrNull = (v: unknown) => { const n = Number(v as any); return Number.isFinite(n) && v !== '' && v != null ? n : null; };
const priceLabel = (v: any) => { const n = Number(v?.price) || 0; return n ? `${String(v.currency || 'USD').toUpperCase()} ${n.toLocaleString('en-US')}` : ''; };

async function sha1Hex8(s: string) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 8);
}

function listingUrlFor(v: any) {
  const fallback = `${DM_BASE}/vehicles/${clean(v.slug)}`;
  const raw = clean(v.listingUrl || v.listing_url);
  if (!raw) return fallback;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.hostname.toLowerCase() !== 'dmmotorgroup.com') return fallback;
    if (u.hostname.toLowerCase() !== 'dmmotorgroup.com') return fallback;
    return u.toString();
  } catch { return fallback; }
}

function pickImages(v: any) {
  const media = Array.isArray(v.media) ? v.media : [];
  const urls: string[] = [];
  const push = (u: unknown) => { const s = clean(u); if (s && /^https?:\/\//i.test(s) && !urls.includes(s)) urls.push(s); };
  push(v.coverFull || v.cover_full); push(v.cover);
  const sorted = media.filter((m: any) => m && m.url && m.type !== 'video')
    .sort((a: any, b: any) => ((a.category === 'exterior' ? 0 : 1) - (b.category === 'exterior' ? 0 : 1)) || ((a.position || 0) - (b.position || 0)));
  for (const m of sorted) { push(m.url); if (urls.length >= 6) break; }
  if (Array.isArray(v.images)) for (const im of v.images) push(typeof im === 'string' ? im : im?.url);
  return urls.slice(0, 6);
}

function pickVideo(v: any) {
  const media = Array.isArray(v.media) ? v.media : [];
  const mv = media.find((m: any) => m && m.type === 'video' && m.url);
  if (mv) return clean(mv.url);
  if (Array.isArray(v.videos) && v.videos.length) { const f = v.videos[0]; return clean(typeof f === 'string' ? f : f?.url); }
  return clean(v.mainVideo || '');
}

function buildDmData(v: any, generated: any) {
  return {
    source: 'dm_motor_group',
    listing_url: listingUrlFor(v),
    dm_status: clean(v.status).toLowerCase() || 'published',
    vehicle: {
      id: String(v.id), slug: clean(v.slug), brand: clean(v.brand), model: clean(v.model),
      year: numOrNull(v.year), price: numOrNull(v.price), currency: String(v.currency || 'USD').toUpperCase(),
      mileage: numOrNull(v.mileage), engine: clean(v.engine), transmission: clean(v.transmission),
      fuel: clean(v.fuel), body_type: clean(v.bodyType || v.body_type),
      exterior_color: clean(v.exteriorColor || v.exterior_color), interior_color: clean(v.interiorColor || v.interior_color),
      condition: clean(v.condition), location: clean(v.location), vin: clean(v.vin),
      category: clean(v.category), spec: v.spec && typeof v.spec === 'object' ? v.spec : {}
    },
    images: pickImages(v),
    video: pickVideo(v),
    keywords: (Array.isArray(generated?.keywords) ? generated.keywords.map((k: unknown) => clean(k)).filter(Boolean) : []).slice(0, 12)
  };
}

function buildTitle(v: any, generated: any) {
  const g = clean(generated?.title) || clean(v.headline);
  if (g) return g.slice(0, 140);
  const name = [v.year, v.brand, v.model].filter(Boolean).join(' ');
  return `${name} arrives at DM Motor Group${priceLabel(v) ? ', priced at ' + priceLabel(v) : ''}`.slice(0, 140);
}

function buildSummary(v: any, generated: any) {
  const g = clean(generated?.summary) || clean(v.seoDescription || v.seo_description);
  if (g) return g.slice(0, 300);
  const name = [v.year, v.brand, v.model].filter(Boolean).join(' ');
  const bits = [`${name}${v.bodyType ? ` (${clean(v.bodyType)})` : ''} is listed at DM Motor Group in the United States.`];
  if (priceLabel(v)) bits.push(`List price ${priceLabel(v)}.`);
  if (v.mileage != null && v.mileage !== '') bits.push(`Mileage ${Number(v.mileage).toLocaleString('en-US')}.`);
  if (v.engine) bits.push(`${clean(v.engine)}${v.transmission ? ', ' + clean(v.transmission) : ''}.`);
  return bits.join(' ').slice(0, 300);
}

function buildContent(v: any, generated: any) {
  const url = listingUrlFor(v);
  const paragraphs: string[] = [];
  const gen = clean(generated?.content);
  if (gen) {
    for (const p of gen.split(/\n{2,}/).map((x) => clean(x)).filter(Boolean)) paragraphs.push(p);
  } else {
    const name = [v.year, v.brand, v.model].filter(Boolean).join(' ');
    const intro = [`${name} has been listed by DM Motor Group, a United States dealership presenting vehicles with full-length walkaround video and transparent pricing.`];
    if (priceLabel(v)) intro.push(`The list price is ${priceLabel(v)}.`);
    if (v.location) intro.push(`The vehicle is located in ${clean(v.location)}.`);
    paragraphs.push(intro.join(' '));
    if (v.description) paragraphs.push(clean(v.description));
  }
  const avail = clean(v.status).toLowerCase() === 'sold'
    ? 'This vehicle has now been sold through DM Motor Group; the listing is kept for reference.'
    : clean(v.status).toLowerCase() === 'reserved'
      ? 'This vehicle is currently reserved; confirm availability with DM Motor Group.'
      : 'The vehicle is presented as available by DM Motor Group at the time of publication; confirm availability before arranging travel or payment.';
  paragraphs.push(avail);
  paragraphs.push(`View the full listing, photographs and walkaround video at DM Motor Group: ${url}`);
  return paragraphs.join('\n\n').slice(0, 8000);
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { 'content-type': 'application/json' }
});

export const POST: APIRoute = async (context) => {
  const runtimeEnv = (context.locals as any)?.runtime?.env as Record<string, unknown> | undefined;
  configureTursoFromRuntime(runtimeEnv);
  const secret = String(runtimeEnv?.DM_MOTOR_WEBHOOK_SECRET || (typeof process !== 'undefined' ? process.env.DM_MOTOR_WEBHOOK_SECRET : '') || '');
  if (!secret) return json({ error: 'DM_MOTOR_WEBHOOK_SECRET is not configured on this site.' }, 503);
  const header = String(context.request.headers.get('x-dm-secret') || context.request.headers.get('authorization') || '')
    .replace(/^Bearer\s+/i, '').trim();
  if (!header || header.length !== secret.length || header !== secret) return json({ error: 'unauthorized' }, 401);

  let rawText = '';
  try { rawText = await context.request.text(); } catch { return json({ error: 'unreadable body' }, 400); }
  if (rawText.length > 2_000_000) return json({ error: 'payload too large' }, 413);
  let body: any;
  try { body = JSON.parse(rawText); } catch { return json({ error: 'invalid JSON' }, 400); }

  const vehicle = (body?.vehicle && typeof body.vehicle === 'object') ? body.vehicle : body;
  const generated = body?.article && typeof body.article === 'object' ? body.article : (body?.generated || null);
  const event = clean(body?.event || 'vehicle_upsert').toLowerCase();
  const vehicleId = String(vehicle?.id ?? '').trim();
  if (!vehicleId) return json({ error: 'vehicle.id is required' }, 400);
  if (event !== 'vehicle_deleted' && event !== 'vehicle_unlisted' && event !== 'youtube_published' && (!clean(vehicle.brand) || !clean(vehicle.model) || !clean(vehicle.slug))) {
    return json({ error: 'vehicle brand, model and slug are required' }, 400);
  }

  const client = getLibsqlClient();
  const guid = `dm:${vehicleId}`;
  const nowTs = Math.floor(Date.now() / 1000);
  const existingRes = await client.execute({ sql: 'SELECT * FROM articles WHERE guid = ?', args: [guid] });
  const existing = existingRes.rows[0] as any;

  if (event === 'youtube_published') {
    const ytUrl = clean(body?.youtube?.url || body?.youtubeUrl || '');
    const ytId = clean(body?.youtube?.videoId || body?.youtubeVideoId || '');
    if (!existing) return json({ ok: true, skipped: 'no-article', guid });
    if (!/^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(ytUrl)) return json({ error: 'invalid youtube url' }, 400);
    let data: any = {};
    try { data = existing.dm_data ? JSON.parse(String(existing.dm_data)) : {}; } catch { data = {}; }
    data.youtube_url = ytUrl;
    if (ytId) data.youtube_video_id = ytId;
    await client.execute({ sql: 'UPDATE articles SET dm_data=?, fetched_at=? WHERE guid=?', args: [JSON.stringify(data), nowTs, guid] });
    return json({ ok: true, youtubeLinked: true, guid, slug: String(existing.slug), status: String(existing.status) });
  }

  if (event === 'vehicle_deleted' || event === 'vehicle_unlisted') {
    if (existing) await client.execute({ sql: "UPDATE articles SET status='removed', fetched_at=? WHERE guid=?", args: [nowTs, guid] });
    await client.execute({
      sql: `INSERT INTO dm_cars (vehicle_id,slug,brand,model,title,dm_status,article_guid,article_status,last_synced_at,created_at,updated_at)
            VALUES (?,?,?,?,?,'deleted',?,'removed',?,?,?)
            ON CONFLICT(vehicle_id) DO UPDATE SET dm_status='deleted', article_status='removed', last_synced_at=excluded.last_synced_at, updated_at=excluded.updated_at`,
      args: [vehicleId, clean(vehicle.slug), clean(vehicle.brand), clean(vehicle.model), clean(existing?.title), guid, nowTs, nowTs, nowTs]
    });
    return json({ ok: true, deleted: true, guid });
  }

  const title = buildTitle(vehicle, generated);
  const summary = buildSummary(vehicle, generated);
  const content = buildContent(vehicle, generated);
  const dmData = JSON.stringify(buildDmData(vehicle, generated));
  const image = pickImages(vehicle)[0] || '';
  const link = listingUrlFor(vehicle);
  const slugBase = clean(`${vehicle.brand} ${vehicle.model} ${vehicle.year || ''}`).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  const slug = existing?.slug ? String(existing.slug) : `${slugBase || 'vehicle'}-${await sha1Hex8(guid)}`;

  const settingRes = await client.execute({ sql: "SELECT value FROM settings WHERE key='dm_auto_publish'", args: [] });
  const autoOn = settingRes.rows[0]?.value === '1';
  const currentStatus = existing?.status ? String(existing.status) : null;
  const status = currentStatus && currentStatus !== 'removed'
    ? currentStatus
    : ((autoOn && body.autoPublish !== false) ? 'published' : 'draft');

  if (!existing) {
    await client.execute({
      sql: `INSERT INTO articles (guid,title,slug,summary,content,image,source_name,source_url,author,country_code,region,category,published_at,fetched_at,link,featured,breaking,status,clicks,dm_data)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      args: [guid, title, slug, summary, content, image, 'DM Motor Group', DM_BASE, 'WorldFront Automotive Desk', 'US',
        clean(vehicle.location).slice(0, 120) || null, 'automotive', nowTs, nowTs, link, 0, 0, status, 0, dmData]
    });
  } else {
    await client.execute({
      sql: `UPDATE articles SET title=?, summary=?, content=?, image=?, link=?, dm_data=?, region=?, fetched_at=?, status=? WHERE guid=?`,
      args: [title, summary, content, image, link, dmData, clean(vehicle.location).slice(0, 120) || null, nowTs, status, guid]
    });
  }

  const articleUrl = `${SITE}/news/${slug}`;
  await client.execute({
    sql: `INSERT INTO dm_cars (vehicle_id,slug,brand,model,year,title,price,currency,mileage,engine,transmission,fuel,body_type,listing_url,image,video_url,dm_status,article_guid,article_slug,article_url,article_status,payload_hash,last_synced_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(vehicle_id) DO UPDATE SET slug=excluded.slug, brand=excluded.brand, model=excluded.model, year=excluded.year,
            title=excluded.title, price=excluded.price, currency=excluded.currency, mileage=excluded.mileage, engine=excluded.engine,
            transmission=excluded.transmission, fuel=excluded.fuel, body_type=excluded.body_type, listing_url=excluded.listing_url,
            image=excluded.image, video_url=excluded.video_url, dm_status=excluded.dm_status, article_guid=excluded.article_guid,
            article_slug=excluded.article_slug, article_url=excluded.article_url, article_status=excluded.article_status,
            last_synced_at=excluded.last_synced_at, updated_at=excluded.updated_at`,
    args: [vehicleId, clean(vehicle.slug), clean(vehicle.brand), clean(vehicle.model), numOrNull(vehicle.year), title,
      numOrNull(vehicle.price), String(vehicle.currency || 'USD').toUpperCase(), numOrNull(vehicle.mileage), clean(vehicle.engine),
      clean(vehicle.transmission), clean(vehicle.fuel), clean(vehicle.bodyType || vehicle.body_type), link, image, pickVideo(vehicle),
      clean(vehicle.status).toLowerCase() || 'published', guid, slug, articleUrl, status, '', nowTs, nowTs, nowTs]
  });

  return json({ ok: true, created: !existing, updated: !!existing, guid, article: { guid, slug, url: articleUrl, status } });
};

export const GET: APIRoute = async () => json({ error: 'method not allowed' }, 405);
