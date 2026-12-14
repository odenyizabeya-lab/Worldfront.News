const { test, before } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Isolated DB for this test file: clean schema-only instance in a temp dir.
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wf-dm-test-'));
process.env.WF_DATA_DIR = TMP;
process.env.DM_MOTOR_BASE_URL = 'https://dmmotorgroup.com';

const db = require('../db');
const dm = require('../integrations/dm-cars');

const VEHICLE = {
  id: 4242, slug: 'bmw-xm-2023', brand: 'BMW', model: 'XM', year: 2023,
  price: 140000, currency: 'USD', mileage: 12000, engine: '4.4L V8 hybrid',
  transmission: 'Automatic', fuel: 'Hybrid', bodyType: 'SUV',
  exteriorColor: 'Black', interiorColor: 'Ivory', condition: 'Used',
  location: 'Houston, TX', status: 'published', category: 'luxury',
  description: 'A flagship BMW XM presented by DM Motor Group.',
  features: ['Panoramic roof', 'Bowers & Wilkins audio'],
  spec: { trim: 'XM Label', seats: 5 },
  media: [
    { type: 'image', url: 'https://dmmotorgroup.com/media/bmw-xm-1.jpg', category: 'exterior', position: 0 },
    { type: 'video', url: 'https://dmmotorgroup.com/media/bmw-xm.mp4', category: 'video', position: 0 }
  ],
  coverFull: 'https://dmmotorgroup.com/media/bmw-xm-cover.jpg'
};

before(async () => { await db.initialize(); });

test('pure builders: slug, title, summary, content, dm_data', () => {
  const slug = dm.slugFromVehicle(VEHICLE);
  assert.match(slug, /^bmw-xm-2023-[0-9a-f]{8}$/);
  assert.strictEqual(dm.slugFromVehicle(VEHICLE), slug, 'slug is deterministic');
  const title = dm.buildTitle(VEHICLE, null);
  assert.ok(title.includes('BMW XM') && title.includes('140,000'), title);
  const summary = dm.buildSummary(VEHICLE, null);
  assert.ok(summary.length <= 300 && summary.includes('BMW'));
  const content = dm.buildContent(VEHICLE, null);
  assert.ok(content.includes('Key specifications'));
  assert.ok(content.includes('https://dmmotorgroup.com/vehicles/bmw-xm-2023'), 'content links the listing');
  const data = dm.buildDmData(VEHICLE, null);
  assert.strictEqual(data.vehicle.brand, 'BMW');
  assert.strictEqual(data.images[0], 'https://dmmotorgroup.com/media/bmw-xm-cover.jpg');
  assert.strictEqual(data.video, 'https://dmmotorgroup.com/media/bmw-xm.mp4');
  assert.ok(data.keywords.includes('DM Motor Group'));
  // Hostile listing URLs are rebuilt on the DM host, never trusted.
  assert.strictEqual(
    dm.listingUrlFor({ ...VEHICLE, listingUrl: 'https://evil.example/phish' }),
    'https://dmmotorgroup.com/vehicles/bmw-xm-2023');
});

test('upsert creates a draft by default and dedupes identical payloads', async () => {
  const first = await dm.upsertCarArticle({ event: 'vehicle_upsert', vehicle: VEHICLE });
  assert.strictEqual(first.created, true);
  assert.strictEqual(first.article.status, 'draft', 'approval flow: drafts first');
  assert.match(first.article.url, /\/news\/bmw-xm-2023-[0-9a-f]{8}$/);
  const second = await dm.upsertCarArticle({ event: 'vehicle_upsert', vehicle: VEHICLE });
  assert.strictEqual(second.unchanged, true, 'identical payload is a no-op');
  const row = await db.get("SELECT * FROM articles WHERE guid='dm:4242'");
  assert.strictEqual(row.category, 'automotive');
  assert.strictEqual(row.link, 'https://dmmotorgroup.com/vehicles/bmw-xm-2023');
  assert.ok(row.dm_data.includes('"brand":"BMW"'));
  const mirror = await db.get('SELECT * FROM dm_cars WHERE vehicle_id=?', ['4242']);
  assert.strictEqual(mirror.article_status, 'draft');
});

test('generated copy wins, price changes update, approval publishes', async () => {
  const gen = { title: '2023 BMW XM flagship offered in Houston', summary: 'DM lists a 2023 BMW XM.', content: 'First generated paragraph.\n\nSecond generated paragraph.' };
  const r = await dm.upsertCarArticle({ event: 'vehicle_upsert', vehicle: { ...VEHICLE, price: 135000 }, article: gen });
  assert.strictEqual(r.updated, true);
  assert.strictEqual(r.article.status, 'draft', 'admin decision is preserved across updates');
  const row = await db.get("SELECT * FROM articles WHERE guid='dm:4242'");
  assert.strictEqual(row.title, gen.title);
  assert.ok(row.content.includes('Second generated paragraph'));
  assert.ok(row.content.includes('dmmotorgroup.com/vehicles/bmw-xm-2023'), 'generated copy still gets the listing link');
  const pub = await dm.setArticleStatus(4242, 'published');
  assert.strictEqual(pub.status, 'published');
  const after = await db.get("SELECT status, published_at FROM articles WHERE guid='dm:4242'");
  assert.strictEqual(after.status, 'published');
  assert.ok(after.published_at > 0);
});

test('youtube_published event merges video into dm_data, preserves status', async () => {
  const before = await db.get("SELECT status, dm_data FROM articles WHERE guid='dm:4242'");
  assert.strictEqual(before.status, 'published');
  const r = await dm.upsertCarArticle({
    event: 'youtube_published',
    vehicle: { id: 4242, slug: 'bmw-xm-2023' },
    youtube: { url: 'https://youtu.be/dQw4w9WgXcQ', videoId: 'dQw4w9WgXcQ' }
  });
  assert.strictEqual(r.youtubeLinked, true);
  const after = await db.get("SELECT status, dm_data FROM articles WHERE guid='dm:4242'");
  assert.strictEqual(after.status, 'published', 'status preserved');
  const data = JSON.parse(after.dm_data);
  assert.strictEqual(data.youtube_url, 'https://youtu.be/dQw4w9WgXcQ');
  assert.strictEqual(data.youtube_video_id, 'dQw4w9WgXcQ');
  assert.strictEqual(data.vehicle.brand, 'BMW', 'existing facts preserved');
  await assert.rejects(
    dm.upsertCarArticle({ event: 'youtube_published', vehicle: { id: 4242, slug: 'bmw-xm-2023' }, youtube: { url: 'https://evil.example/x' } }),
    /invalid youtube url/
  );
});

test('auto-publish setting + deleted event lifecycle', async () => {
  await dm.setSetting('dm_auto_publish', '1');
  const v2 = { ...VEHICLE, id: 7777, slug: 'ford-f-150-2021', brand: 'Ford', model: 'F-150', year: 2021, price: 35000 };
  const r = await dm.upsertCarArticle({ event: 'vehicle_upsert', vehicle: v2 });
  assert.strictEqual(r.article.status, 'published', 'auto-publish on + no review request -> published');
  const del = await dm.upsertCarArticle({ event: 'vehicle_deleted', vehicle: { id: 7777, slug: 'ford-f-150-2021' } });
  assert.strictEqual(del.deleted, true);
  const row = await db.get("SELECT status FROM articles WHERE guid='dm:7777'");
  assert.strictEqual(row.status, 'removed');
  await dm.setSetting('dm_auto_publish', '0');
});

test('pullSync reads DM sitemap + detail JSON and upserts', async () => {
  const realFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith('/sitemap.xml')) {
      return { ok: true, text: async () => '<urlset><url><loc>https://dmmotorgroup.com/vehicles/toyota-corolla-2023</loc></url></urlset>' };
    }
    if (u.includes('/api/vehicles/toyota-corolla-2023')) {
      const body = JSON.stringify({ id: 3131, slug: 'toyota-corolla-2023', brand: 'Toyota', model: 'Corolla', year: 2023, price: 20000, currency: 'USD', status: 'published', media: [{ type: 'image', url: 'https://dmmotorgroup.com/m/corolla.jpg', position: 0 }] });
      return { ok: true, text: async () => body, json: async () => JSON.parse(body) };
    }
    throw new Error('unexpected fetch ' + u);
  };
  try {
    const r = await dm.pullSync({ limit: 10 });
    assert.strictEqual(r.created + r.updated + r.unchanged, 1);
    const row = await db.get("SELECT slug FROM articles WHERE guid='dm:3131'");
    assert.match(row.slug, /^toyota-corolla-2023-/);
  } finally {
    global.fetch = realFetch;
  }
});

test('status/list helpers report counts', async () => {
  const status = await dm.getStatus();
  assert.ok(status.total >= 3);
  const cars = await dm.listCars({ q: 'BMW' });
  assert.ok(cars.some((c) => c.vehicle_id === '4242'));
});
