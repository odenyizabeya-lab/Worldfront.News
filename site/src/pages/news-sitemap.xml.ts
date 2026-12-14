import type { APIRoute } from 'astro';
import { desc, eq } from 'drizzle-orm';
import { configureTursoFromRuntime, getDb } from '../db/client';
import { articles } from '../db/schema';

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Google News sitemap: only articles published in the last 48 hours, per
// Google's News sitemap requirements (publication name/date/title per URL).
// Inclusion in Google News itself is automatic for eligible publishers since
// 2021 — there is no application to file — but content must still meet
// Google News content policies; a sitemap alone guarantees nothing.
export const GET: APIRoute = async (context) => {
  configureTursoFromRuntime((context.locals as any)?.runtime?.env);
  const db = getDb();
  const rows = await db
    .select({ slug: articles.slug, title: articles.title, published_at: articles.published_at })
    .from(articles)
    .where(eq(articles.status, 'published'))
    .orderBy(desc(articles.published_at))
    .limit(1000);
  const cutoff = Date.now() - 48 * 3600 * 1000;
  const urls: string[] = [];
  for (const r of rows) {
    if (!r.slug || !r.title || !r.published_at) continue;
    const t = r.published_at.getTime();
    if (t < cutoff) continue;
    urls.push(
      `<url><loc>https://www.worldfront.news/news/${esc(String(r.slug))}</loc>` +
      `<news:news><news:publication><news:name>WorldFront.News</news:name><news:language>en</news:language></news:publication>` +
      `<news:publication_date>${r.published_at.toISOString()}</news:publication_date>` +
      `<news:title>${esc(String(r.title))}</news:title></news:news></url>`
    );
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:news="http://www.google.com/schemas/sitemap-news/0.9">\n${urls.join('\n')}\n</urlset>\n`;
  return new Response(xml, {
    headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=900' }
  });
};
