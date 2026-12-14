import type { APIRoute } from 'astro';
import { desc, eq } from 'drizzle-orm';
import { configureTursoFromRuntime, getDb } from '../db/client';
import { articles } from '../db/schema';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Main XML sitemap: home + latest 1000 published articles (oldest-first by date
// is not required; Google accepts any order). Regenerated per request from the
// live Turso DB, so new DM car articles appear immediately.
export const GET: APIRoute = async (context) => {
  configureTursoFromRuntime((context.locals as any)?.runtime?.env);
  const db = getDb();
  const rows = await db
    .select({ slug: articles.slug, published_at: articles.published_at })
    .from(articles)
    .where(eq(articles.status, 'published'))
    .orderBy(desc(articles.published_at))
    .limit(1000);
  const urls = [`<url><loc>https://www.worldfront.news/</loc><changefreq>daily</changefreq><priority>1.0</priority></url>`];
  for (const r of rows) {
    if (!r.slug) continue;
    const lastmod = r.published_at ? `<lastmod>${r.published_at.toISOString()}</lastmod>` : '';
    urls.push(`<url><loc>https://www.worldfront.news/news/${esc(String(r.slug))}</loc>${lastmod}<priority>0.8</priority></url>`);
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`;
  return new Response(xml, {
    headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' }
  });
};
