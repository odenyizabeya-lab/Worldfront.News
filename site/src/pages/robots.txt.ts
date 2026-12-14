import type { APIRoute } from 'astro';

// Dynamic robots.txt: allow crawling, point Google/Bing at both sitemaps.
export const GET: APIRoute = async () => {
  const body = [
    'User-agent: *',
    'Allow: /',
    '',
    'Sitemap: https://www.worldfront.news/sitemap.xml',
    'Sitemap: https://www.worldfront.news/news-sitemap.xml',
    ''
  ].join('\n');
  return new Response(body, {
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'public, max-age=3600' }
  });
};
