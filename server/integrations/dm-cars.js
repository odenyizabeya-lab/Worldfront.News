// DM Motor Group integration: car listings -> automotive news articles.
//
// Two inbound paths, one storage model:
//   1. PUSH (primary): DM Motor Group's Worker calls
//      POST /api/dm-vehicle (shared secret) the moment a car is published,
//      price/status changes, or a listing is deleted. DM also sends the
//      AI-generated article copy it produced from the vehicle's own facts.
//   2. PULL (catch-up/reconciliation): we read DM's public sitemap (published
//      listings only) and each listing's public JSON detail, then upsert the
//      same way with template-generated copy. This backfills cars that were
//      published before the integration existed and heals any missed webhook.
//
// Storage: one `articles` row per car, guid `dm:<vehicleId>` (like the shop's
// `shop:<listing_id>`), deterministic slug, category 'automotive',
// link = the DM listing URL, and a `dm_data` JSON blob with the vehicle facts
// both frontends need (Vehicle schema, spec table, gallery, View Vehicle CTA).
// A mirror row in `dm_cars` tracks sync state per vehicle.
//
// Approval: new articles start as `draft` unless auto-publishing is enabled
// (settings.dm_auto_publish = '1' and the sender did not request review).
// Admins approve from the WorldFront admin panel ("DM Cars").
const crypto = require('crypto');
const db = require('../db');
const { canonicalBase } = require('../lib/ssr');

const DM_BASE = String(process.env.DM_MOTOR_BASE_URL || 'https://dmmotorgroup.com').replace(/\/+$/, '');
const DM_HOST = (() => { try { return new URL(DM_BASE).hostname.toLowerCase(); } catch { return 'dmmotorgroup.com'; } })();
const SOURCE_NAME = 'DM Motor Group';
const AUTHOR = 'WorldFront Automotive Desk';

const clean = (v) => String(v == null ? '' : v).replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const asArray = (v) => (Array.isArray(v) ? v.map((x) => clean(typeof x === 'object' && x ? (x.name || x.title || x.label || '') : x)).filter(Boolean) : []);
const numOrNull = (v) => { const n = Number(v); return Number.isFinite(n) && v !== '' && v != null ? n : null; };

function priceLabel(v) {
  const n = Number(v && v.price) || 0;
  if (!n) return '';
  return (v.currency || 'USD').toUpperCase() + ' ' + n.toLocaleString('en-US', { maximumFractionDigits: 0 });
}

function vehicleName(v) {
  return [v.year, v.brand, v.model].filter(Boolean).join(' ');
}

function listingUrlFor(v) {
  const slug = clean(v.slug);
  const fallback = DM_BASE + '/vehicles/' + slug;
  const raw = clean(v.listingUrl || v.listing_url || '');
  if (!raw) return fallback;
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fallback;
    if (u.hostname.toLowerCase() !== DM_HOST) return fallback;
    return u.toString();
  } catch { return fallback; }
}

function slugFromVehicle(v) {
  const base = clean(v.brand + ' ' + v.model + ' ' + (v.year || ''))
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60);
  const h = crypto.createHash('sha1').update('dm:' + String(v.id)).digest('hex').slice(0, 8);
  return (base || 'vehicle') + '-' + h;
}

function pickImages(v) {
  const media = Array.isArray(v.media) ? v.media : [];
  const fromMedia = media.filter((m) => m && (m.type === 'image' || m.url) && m.url && m.type !== 'video')
    .sort((a, b) => ((a.category === 'exterior' ? 0 : 1) - (b.category === 'exterior' ? 0 : 1)) || ((a.position || 0) - (b.position || 0)));
  const urls = [];
  const push = (u) => { const s = clean(u); if (s && /^https?:\/\//i.test(s) && !urls.includes(s)) urls.push(s); };
  push(v.coverFull || v.cover_full); push(v.cover);
  for (const m of fromMedia) { push(m.url); if (urls.length >= 6) break; }
  if (Array.isArray(v.images)) for (const im of v.images) push(typeof im === 'string' ? im : im && im.url);
  return urls.slice(0, 6);
}

function pickVideo(v) {
  const media = Array.isArray(v.media) ? v.media : [];
  const mv = media.find((m) => m && m.type === 'video' && m.url);
  if (mv) return clean(mv.url);
  if (Array.isArray(v.videos) && v.videos.length) {
    const first = v.videos[0];
    return clean(typeof first === 'string' ? first : first && first.url);
  }
  return clean(v.mainVideo || v.videoUrl || '');
}

function defaultKeywords(v) {
  const out = [];
  const add = (s) => { const t = clean(s); if (t && !out.includes(t)) out.push(t); };
  add(vehicleName(v)); add(v.brand); add(v.brand + ' ' + v.model);
  if (v.bodyType) add(v.bodyType + ' for sale');
  if (String(v.category || '').toLowerCase() === 'luxury') add('luxury cars for sale');
  if (String(v.category || '').toLowerCase() === 'suv') add('SUVs for sale');
  add('cars for sale in USA'); add('DM Motor Group');
  return out.slice(0, 12);
}

function buildDmData(v, generated) {
  const spec = v.spec && typeof v.spec === 'object' ? v.spec : {};
  return {
    source: 'dm_motor_group',
    listing_url: listingUrlFor(v),
    dm_status: clean(v.status).toLowerCase() || 'published',
    vehicle: {
      id: String(v.id), slug: clean(v.slug), brand: clean(v.brand), model: clean(v.model),
      year: numOrNull(v.year), price: numOrNull(v.price), currency: (v.currency || 'USD').toUpperCase(),
      mileage: numOrNull(v.mileage), engine: clean(v.engine), transmission: clean(v.transmission),
      fuel: clean(v.fuel), body_type: clean(v.bodyType || v.body_type),
      exterior_color: clean(v.exteriorColor || v.exterior_color), interior_color: clean(v.interiorColor || v.interior_color),
      condition: clean(v.condition), location: clean(v.location), vin: clean(v.vin),
      category: clean(v.category), spec
    },
    images: pickImages(v),
    video: pickVideo(v),
    keywords: (generated && Array.isArray(generated.keywords) ? generated.keywords.map(clean).filter(Boolean) : []).slice(0, 12).concat(defaultKeywords(v).filter((k) => !(generated && generated.keywords || []).includes(k))).slice(0, 12)
  };
}

function buildTitle(v, generated) {
  const g = clean(generated && generated.title);
  if (g) return g.slice(0, 140);
  const head = clean(v.headline);
  if (head) return head.slice(0, 140);
  const name = vehicleName(v);
  const price = priceLabel(v);
  let t = name + ' arrives at DM Motor Group' + (price ? ', priced at ' + price : '');
  return t.slice(0, 140);
}

function specLines(v) {
  const lines = [];
  const add = (label, val) => { const s = clean(val); if (s) lines.push(label + ': ' + s); };
  add('Year', v.year); add('Price', priceLabel(v) || (Number(v.price) == null ? '' : v.price));
  add('Mileage', v.mileage != null && v.mileage !== '' ? Number(v.mileage).toLocaleString('en-US') : '');
  add('Engine', v.engine); add('Transmission', v.transmission); add('Fuel', v.fuel);
  add('Body type', v.bodyType || v.body_type); add('Exterior colour', v.exteriorColor || v.exterior_color);
  add('Interior colour', v.interiorColor || v.interior_color); add('Condition', v.condition);
  add('Location', v.location);
  const spec = v.spec && typeof v.spec === 'object' ? v.spec : {};
  for (const [k, val] of Object.entries(spec)) {
    if (val == null || val === '' || typeof val === 'object') continue;
    const label = String(k).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
    add(label.charAt(0).toUpperCase() + label.slice(1), val);
  }
  return lines;
}

function buildSummary(v, generated) {
  const g = clean(generated && generated.summary) || clean(v.seoDescription || v.seo_description);
  if (g) return g.slice(0, 300);
  const name = vehicleName(v);
  const bits = [];
  bits.push(name + (v.bodyType ? ' (' + clean(v.bodyType) + ')' : '') + ' is listed at DM Motor Group in the United States.');
  if (priceLabel(v)) bits.push('List price ' + priceLabel(v) + '.');
  if (v.mileage != null && v.mileage !== '') bits.push('Mileage ' + Number(v.mileage).toLocaleString('en-US') + '.');
  if (v.engine) bits.push(clean(v.engine) + (v.transmission ? ', ' + clean(v.transmission) : '') + '.');
  return bits.join(' ').slice(0, 300);
}

function availabilityText(v) {
  const s = clean(v.status).toLowerCase();
  if (s === 'sold') return 'This vehicle has now been sold through DM Motor Group. The listing is kept here for reference; contact the dealership for similar vehicles.';
  if (s === 'reserved') return 'This vehicle is currently reserved. Availability can change, so confirm with DM Motor Group before planning a purchase.';
  return 'The vehicle is presented as available by DM Motor Group at the time of publication. Availability can change; confirm with the dealership before arranging travel or payment.';
}

function buildContent(v, generated) {
  const url = listingUrlFor(v);
  const gen = clean(generated && generated.content);
  const paragraphs = [];
  if (gen) {
    // DM's generated copy is plain paragraphs; keep them, just normalise.
    for (const p of gen.split(/\n{2,}/).map((x) => clean(x)).filter(Boolean)) paragraphs.push(p);
  } else {
    const name = vehicleName(v);
    const price = priceLabel(v);
    const intro = [];
    intro.push(name + ' has been listed by DM Motor Group, a United States dealership presenting vehicles with full-length walkaround video and transparent pricing.');
    if (price) intro.push('The list price is ' + price + ' (plus any applicable taxes and delivery arrangements agreed with the dealership).');
    if (v.location) intro.push('The vehicle is located in ' + clean(v.location) + '.');
    if (pickVideo(v)) intro.push('A full walkaround video presentation of this exact vehicle is published with the listing.');
    paragraphs.push(intro.join(' '));
    if (v.description) paragraphs.push(clean(v.description));
    const selling = asArray(v.sellingPoints || v.selling_points);
    if (selling.length) paragraphs.push('Highlighted by the seller: ' + selling.slice(0, 6).join('; ') + '.');
  }
  const specs = specLines(v);
  if (specs.length) paragraphs.push('Key specifications\n' + specs.join('\n'));
  const featureGroups = [
    ['Features', v.features], ['Technology', v.technologyFeatures || v.technology_features],
    ['Interior', v.interiorFeatures || v.interior_features], ['Exterior', v.exteriorFeatures || v.exterior_features],
    ['Safety', v.safetyFeatures || v.safety_features]
  ].map(([label, arr]) => { const list = asArray(arr); return list.length ? label + ': ' + list.slice(0, 10).join(', ') + '.' : ''; }).filter(Boolean);
  if (featureGroups.length) paragraphs.push(featureGroups.join(' '));
  paragraphs.push(availabilityText(v) + ' DM Motor Group offers United States delivery and international shipping assistance, confirmed in writing for each destination before purchase.');
  paragraphs.push('View the full listing, photographs and walkaround video at DM Motor Group: ' + url);
  return paragraphs.join('\n\n').slice(0, 8000);
}

function hashPayload(v, generated) {
  const core = {
    id: String(v.id), slug: clean(v.slug), brand: clean(v.brand), model: clean(v.model), year: numOrNull(v.year),
    price: numOrNull(v.price), currency: v.currency || 'USD', mileage: numOrNull(v.mileage),
    engine: clean(v.engine), transmission: clean(v.transmission), fuel: clean(v.fuel),
    bodyType: clean(v.bodyType || v.body_type), status: clean(v.status).toLowerCase(),
    description: clean(v.description), features: asArray(v.features),
    images: pickImages(v), video: pickVideo(v),
    generated: generated ? { title: clean(generated.title), summary: clean(generated.summary), content: clean(generated.content) } : null
  };
  return crypto.createHash('sha256').update(JSON.stringify(core)).digest('hex');
}

// Accept DM's webhook envelope ({event, vehicle, article}) and the public
// API detail shape (flat camelCase vehicle) alike.
function normalizeVehicle(input) {
  const root = (input && typeof input === 'object') ? input : {};
  const v = (root.vehicle && typeof root.vehicle === 'object') ? root.vehicle : root;
  const generated = root.article && typeof root.article === 'object' ? root.article
    : (root.generated && typeof root.generated === 'object' ? root.generated : null);
  return {
    event: clean(root.event || 'vehicle_upsert').toLowerCase(),
    autoPublish: root.autoPublish === undefined ? undefined : !!root.autoPublish,
    vehicle: v,
    generated
  };
}

async function getSetting(key) {
  try { const r = await db.get('SELECT value FROM settings WHERE key=?', [key]); return r ? r.value : null; }
  catch { return null; }
}
async function setSetting(key, value) {
  await db.run('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)', [key, String(value)]);
}

async function ensureCategory() {
  try {
    await db.run('INSERT OR IGNORE INTO categories (slug,name,icon,description,active) VALUES (?,?,?,?,1)',
      ['automotive', 'Automotive', '🚗', 'Cars, vehicles and automotive news (DM Motor Group listings)']);
  } catch { /* categories table shape differences must never block a car sync */ }
}

async function upsertCarArticle(input) {
  await db.ready();
  await ensureCategory();
  const { event, autoPublish, vehicle: v, generated } = normalizeVehicle(input);
  const vehicleId = String(v.id == null ? '' : v.id).trim();
  if (!vehicleId) throw new Error('vehicle id is required');
  if (event !== 'vehicle_deleted' && event !== 'vehicle_unlisted' && event !== 'youtube_published' && (!clean(v.brand) || !clean(v.model) || !clean(v.slug))) {
    throw new Error('vehicle brand, model and slug are required');
  }
  const guid = 'dm:' + vehicleId;
  const nowTs = db.now();
  const existing = await db.get('SELECT * FROM articles WHERE guid=?', [guid]);
  const mirror = await db.get('SELECT * FROM dm_cars WHERE vehicle_id=?', [vehicleId]);

  if (event === 'youtube_published') {
    const ytUrl = clean((input && input.youtube && input.youtube.url) || input.youtubeUrl || '');
    const ytId = clean((input && input.youtube && input.youtube.videoId) || input.youtubeVideoId || '');
    if (!existing) return { skipped: 'no-article', guid };
    if (!/^https:\/\/(www\.)?(youtube\.com|youtu\.be)\//.test(ytUrl)) throw new Error('invalid youtube url');
    let data = {};
    try { data = existing.dm_data ? JSON.parse(existing.dm_data) : {}; } catch { data = {}; }
    data.youtube_url = ytUrl;
    if (ytId) data.youtube_video_id = ytId;
    await db.run('UPDATE articles SET dm_data=?, fetched_at=? WHERE guid=?', [JSON.stringify(data), nowTs, guid]);
    await db.persist();
    return { youtubeLinked: true, guid, article: { guid, slug: existing.slug, status: existing.status } };
  }

  if (event === 'vehicle_deleted' || event === 'vehicle_unlisted') {
    if (existing) await db.run("UPDATE articles SET status='removed', fetched_at=? WHERE guid=?", [nowTs, guid]);
    await db.run(`INSERT INTO dm_cars (vehicle_id,slug,brand,model,title,dm_status,article_guid,article_status,last_synced_at,created_at,updated_at)
      VALUES (?,?,?,?,?,'deleted',?,'removed',?,?,?)
      ON CONFLICT(vehicle_id) DO UPDATE SET dm_status='deleted', article_status='removed', last_synced_at=excluded.last_synced_at, updated_at=excluded.updated_at`,
      [vehicleId, clean(v.slug), clean(v.brand), clean(v.model), clean(existing && existing.title), guid, nowTs, nowTs, nowTs]);
    await db.persist();
    return { deleted: true, guid, article: existing ? { guid, slug: existing.slug, status: 'removed' } : null };
  }

  const hash = hashPayload(v, generated);
  if (existing && mirror && mirror.payload_hash === hash && (mirror.article_status || '') !== 'removed') {
    return { unchanged: true, guid, article: { guid, slug: existing.slug, status: existing.status } };
  }

  const title = buildTitle(v, generated);
  const summary = buildSummary(v, generated);
  const content = buildContent(v, generated);
  const dmData = JSON.stringify(buildDmData(v, generated));
  const image = pickImages(v)[0] || '';
  const link = listingUrlFor(v);
  const slug = existing && existing.slug ? existing.slug : slugFromVehicle({ ...v, id: vehicleId });
  const autoOn = (await getSetting('dm_auto_publish')) === '1';
  const status = existing && existing.status && existing.status !== 'removed'
    ? existing.status
    : ((autoOn && autoPublish !== false) ? 'published' : 'draft');

  if (!existing) {
    await db.run(
      `INSERT INTO articles (guid,title,slug,summary,content,image,source_name,source_url,author,country_code,region,category,published_at,fetched_at,link,featured,breaking,status,clicks,dm_data)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [guid, title, slug, summary, content, image, SOURCE_NAME, DM_BASE, AUTHOR, 'US', clean(v.location).slice(0, 120) || null,
       'automotive', nowTs, nowTs, link, 0, 0, status, 0, dmData]);
  } else {
    await db.run(
      `UPDATE articles SET title=?, summary=?, content=?, image=?, link=?, dm_data=?, region=?, fetched_at=?, status=? WHERE guid=?`,
      [title, summary, content, image, link, dmData, clean(v.location).slice(0, 120) || null, nowTs, status, guid]);
  }

  const base = canonicalBase();
  const articleUrl = base + '/news/' + slug;
  const carRow = {
    slug: clean(v.slug), brand: clean(v.brand), model: clean(v.model), year: numOrNull(v.year),
    title, price: numOrNull(v.price), currency: (v.currency || 'USD').toUpperCase(),
    mileage: numOrNull(v.mileage), engine: clean(v.engine), transmission: clean(v.transmission),
    fuel: clean(v.fuel), body_type: clean(v.bodyType || v.body_type), listing_url: link,
    image, video_url: pickVideo(v), dm_status: clean(v.status).toLowerCase() || 'published',
    article_guid: guid, article_slug: slug, article_url: articleUrl, article_status: status,
    payload_hash: hash
  };
  await db.run(`INSERT INTO dm_cars (vehicle_id,slug,brand,model,year,title,price,currency,mileage,engine,transmission,fuel,body_type,listing_url,image,video_url,dm_status,article_guid,article_slug,article_url,article_status,payload_hash,last_synced_at,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(vehicle_id) DO UPDATE SET slug=excluded.slug, brand=excluded.brand, model=excluded.model, year=excluded.year,
      title=excluded.title, price=excluded.price, currency=excluded.currency, mileage=excluded.mileage, engine=excluded.engine,
      transmission=excluded.transmission, fuel=excluded.fuel, body_type=excluded.body_type, listing_url=excluded.listing_url,
      image=excluded.image, video_url=excluded.video_url, dm_status=excluded.dm_status, article_guid=excluded.article_guid,
      article_slug=excluded.article_slug, article_url=excluded.article_url, article_status=excluded.article_status,
      payload_hash=excluded.payload_hash, last_synced_at=excluded.last_synced_at, updated_at=excluded.updated_at`,
    [vehicleId, carRow.slug, carRow.brand, carRow.model, carRow.year, carRow.title, carRow.price, carRow.currency,
     carRow.mileage, carRow.engine, carRow.transmission, carRow.fuel, carRow.body_type, carRow.listing_url, carRow.image,
     carRow.video_url, carRow.dm_status, carRow.article_guid, carRow.article_slug, carRow.article_url, carRow.article_status,
     carRow.payload_hash, nowTs, nowTs, nowTs]);
  await db.persist();
  return {
    created: !existing, updated: !!existing, guid,
    article: { guid, slug, url: articleUrl, legacyUrl: base + '/article/' + slug, status }
  };
}

async function setArticleStatus(vehicleId, status) {
  await db.ready();
  if (!['published', 'draft', 'removed'].includes(status)) throw new Error('invalid status');
  const guid = 'dm:' + String(vehicleId);
  const existing = await db.get('SELECT * FROM articles WHERE guid=?', [guid]);
  if (!existing) throw new Error('article not found');
  const nowTs = db.now();
  const publishedAt = status === 'published' && existing.status !== 'published' ? nowTs : existing.published_at;
  await db.run('UPDATE articles SET status=?, published_at=?, fetched_at=? WHERE guid=?', [status, publishedAt, nowTs, guid]);
  await db.run('UPDATE dm_cars SET article_status=?, updated_at=? WHERE vehicle_id=?', [status, nowTs, String(vehicleId)]);
  await db.persist();
  return { guid, slug: existing.slug, status };
}

async function listCars({ q = '', limit = 100, offset = 0 } = {}) {
  await db.ready();
  const lim = Math.max(1, Math.min(500, parseInt(limit, 10) || 100));
  const off = Math.max(0, parseInt(offset, 10) || 0);
  const term = clean(q);
  const rows = term
    ? await db.all("SELECT * FROM dm_cars WHERE title LIKE ? OR brand LIKE ? OR model LIKE ? OR slug LIKE ? ORDER BY updated_at DESC LIMIT ? OFFSET ?",
        ['%' + term + '%', '%' + term + '%', '%' + term + '%', '%' + term + '%', lim, off])
    : await db.all('SELECT * FROM dm_cars ORDER BY updated_at DESC LIMIT ? OFFSET ?', [lim, off]);
  return rows || [];
}

async function getStatus() {
  await db.ready();
  const total = await db.get('SELECT COUNT(*) AS c FROM dm_cars').catch(() => ({ c: 0 }));
  const counts = await db.all('SELECT article_status, COUNT(*) AS c FROM dm_cars GROUP BY article_status').catch(() => []);
  const byStatus = {};
  for (const r of counts || []) byStatus[r.article_status || 'unknown'] = r.c;
  return {
    base_url: DM_BASE,
    total: total ? total.c : 0,
    by_status: byStatus,
    auto_publish: (await getSetting('dm_auto_publish')) === '1',
    paused: (await getSetting('dm_paused')) === '1',
    last_sync: await getSetting('dm_last_sync'),
    secret_configured: !!(process.env.DM_MOTOR_WEBHOOK_SECRET || (await getSetting('dm_integration_secret')))
  };
}

async function fetchText(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs || 30000), headers: { 'user-agent': 'WorldFront.News/1.0 (+dm-cars sync)' } });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
  return res.text();
}

async function pullSync({ limit = 250 } = {}) {
  await db.ready();
  if ((await getSetting('dm_paused')) === '1') return { skipped: true, reason: 'paused' };
  const xml = await fetchText(DM_BASE + '/sitemap.xml', 45000);
  const slugs = [];
  const re = /<loc>(https?:\/\/[^<]+\/vehicles\/([^<\s]+))<\/loc>/g;
  let m;
  while ((m = re.exec(xml)) !== null) { if (!slugs.includes(m[2])) slugs.push(m[2]); }
  const cap = Math.max(1, Math.min(1000, parseInt(limit, 10) || 250));
  const result = { submitted: Math.min(slugs.length, cap), created: 0, updated: 0, unchanged: 0, removed: 0, errors: [] };
  for (const slug of slugs.slice(0, cap)) {
    try {
      const detail = JSON.parse(await fetchText(DM_BASE + '/api/vehicles/' + encodeURIComponent(slug), 30000));
      if (!detail || !detail.id || !detail.brand) continue;
      const r = await upsertCarArticle({ event: 'vehicle_upsert', vehicle: detail });
      if (r.created) result.created++;
      else if (r.updated) result.updated++;
      else if (r.unchanged) result.unchanged++;
    } catch (e) {
      result.errors.push({ slug, error: String(e.message || e).slice(0, 160) });
      if (result.errors.length >= 10) break;
    }
  }
  // NOTE: no absence-based reconciliation. DM's sitemap lists only
  // `published` cars, so a reserved/sold car legitimately disappears from it
  // while its news article should stay up (with updated availability).
  // Deletions arrive explicitly via the webhook (event vehicle_deleted).
  await setSetting('dm_last_sync', String(db.now()));
  await db.persist();
  return result;
}

module.exports = {
  DM_BASE, SOURCE_NAME, AUTHOR,
  slugFromVehicle, listingUrlFor, priceLabel, vehicleName,
  buildTitle, buildSummary, buildContent, buildDmData, hashPayload, pickImages, pickVideo,
  normalizeVehicle, upsertCarArticle, setArticleStatus, listCars, getStatus, pullSync,
  getSetting, setSetting
};
