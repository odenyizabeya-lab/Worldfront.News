# DM Motor Group ↔ WorldFront.News integration

Automatic automotive news: publishing a car on **DM Motor Group**
(`dmmotorgroup.com`, Supabase + Cloudflare Pages) creates a professional
automotive article on **WorldFront.News** (`www.worldfront.news`, Astro SSR on
Cloudflare Pages + Turso), and every article links back to the vehicle listing
with a **View Vehicle** button. The listing page links back to the article.

No existing functionality or branding was redesigned — this is an additive
integration built on each site's existing patterns (DM: the YouTube/TikTok
automation modules; WorldFront: the Weverse-shop article publisher).

## How it works

```
DM admin publishes a car
  └─ DM Worker hook (status -> published / verification approve)
       └─ shared/news.js: facts from the vehicle row → AI article
          (Gemini/OpenAI via existing ai_secrets keys, template fallback)
          → POST https://www.worldfront.news/api/dm-vehicle  (x-dm-secret)
                └─ Astro endpoint upserts Turso `articles`
                   (guid dm:<id>, category automotive, dm_data facts JSON)
                   status = draft (approval) or published (auto-publish on)
                     ├─ Astro article page: Vehicle + NewsArticle +
                     │  BreadcrumbList schema, spec table, gallery,
                     │  View Vehicle CTA → DM listing
                     └─ DM stores article URL on vehicles.news_article_url;
                        listing page shows "As featured on WorldFront.News"
```

Safety nets, all idempotent (guid + payload hash dedupe):

- **Price/status edits** re-push an update (article kept, facts refreshed).
- **Reserved/sold** keep the article with updated availability wording/schema.
- **Back to draft / deleted** → webhook takes the article down (`removed`).
- **Missed webhooks heal** via pull-sync: DM sitemap (published cars only) +
  public listing JSON → same upsert. Runs hourly in-process, via
  `POST /api/cron/dm-tick`, via `npm run dm:sync`, and from the DM admin
  "Sync missing/changed cars now" button (DM tick endpoint, also driven by
  the existing 30-min cron Worker).
- **Approval-first by default.** New articles are drafts. Approve in
  WorldFront admin → **DM Cars** panel (or CLI/legacy API). Auto-publish is a
  WorldFront setting (`dm_auto_publish`); DM's "request immediate publish"
  toggle only counts when WorldFront auto-publish is also ON.

## Files

WorldFront (`C:\Worldfront.News` working tree):

- `server/integrations/dm-cars.js` — canonical sync engine (webhook upsert,
  pull sync, approval) + mirror table logic
- `server/routes/dm-cars.js` — `POST /api/dm-vehicle` (+ alias
  `/api/integrations/dm-cars/vehicle`) and `/api/admin/cars/*`
- `server/index.js` — mounts + hourly cron + `/api/cron/dm-tick`
- `server/db/index.js` — `dm_cars` table, `articles.dm_data` column
- `server/lib/ssr.js` — `vehicleJson()` Car schema; `server/routes/seo.js` —
  legacy article Vehicle schema/CTA + `/news-sitemap.xml`
- `server/integrations/cli-dm-sync.js` (`npm run dm:sync`), `server/test/dm-cars.test.js`
- `public/js/admin.js` + `router.js` — admin **DM Cars** panel
- `site/` (Astro, committed separately): status-filtered pages, Vehicle/
  NewsArticle/Breadcrumb schema, View Vehicle CTA + specs + gallery,
  `/sitemap.xml`, `/news-sitemap.xml`, `/robots.txt`, `POST /api/dm-vehicle`
- Fixed along the way: `server/routes/user.js` async session-token bug
  (login returned `{}` as token under the Turso async migration).

> The legacy-server files above live in the working tree alongside the
> in-progress sql.js→Turso migration (33 files). Commit/deploy them together
> with that migration; only `site/` was committed/pushed separately.

DM Motor Group (`C:\DMmotorgroup.com`, committed `343c0f7`, deployed):

- `shared/news.js` — publisher (settings/secrets like YouTube, AI article
  generation with template fallback, push + tick + history)
- `functions/api/[[path]].js` — hooks on publish/verify-approve/price-edit/
  delete + `/api/admin/news/*` + `/api/internal/news/tick`
- `supabase/migrations/00015_news_integration.sql` — `news_settings`,
  `news_publications`, `vehicles.news_article_url`
- `shared/api-lib.js` — `newsArticleUrl` in vehicle payloads
- `public/app.js` — listing-page backlink card; `admin/admin.js` — admin
  **WorldFront News** panel (nav under AUTOMATION & CONTENT)
- `youtube-cron/cron.js` — also fires the news tick every 30 min

## Secrets & configuration (owner actions, in order)

The shared webhook secret (64 hex chars) has already been generated and stored
in DM's `ai_secrets` (`worldfront_webhook_secret`) and in WorldFront's local
root `.env` (`DM_MOTOR_WEBHOOK_SECRET`). It must also be set in:

1. **Cloudflare Pages project `worldfront-news-site`** (the account that owns
   it): secrets `DM_MOTOR_WEBHOOK_SECRET`, and confirm
   `TURSO_DATABASE_URL` / `TURSO_AUTH_TOKEN` are the root `.env` Turso values
   (`libsql://worldnews-…aws-eu-west-1.turso.io`). Without the Turso pair the
   Astro site 500s; without the DM secret the webhook 401s.
   Dashboard: Workers & Pages → worldfront-news-site → Settings → Variables
   and Secrets. Or with wrangler logged into that account:
   `npx wrangler pages secret put DM_MOTOR_WEBHOOK_SECRET --project-name worldfront-news-site`
2. **Legacy Vercel project env** (when the Express backend is deployed):
   `DM_MOTOR_WEBHOOK_SECRET`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`,
   `DM_MOTOR_BASE_URL=https://dmmotorgroup.com`.

DM side afterwards:

3. Apply **`supabase/migrations/00015_news_integration.sql`** (Supabase
   dashboard → SQL Editor → paste file → Run; or `supabase link` +
   `supabase db push`). Until then the DM News panel shows a migration hint
   and hooks no-op safely — car publishing is never blocked.
4. DM admin → **WorldFront News**: confirm secret shows configured, set
   **Automation = Enabled**, leave auto-publish request OFF for
   approval-first, press **Sync missing/changed cars now** to backfill the
   current showroom (~90 cars). Articles appear as drafts in WorldFront.
5. WorldFront admin → **DM Cars**: approve articles (or flip auto-publish ON
   once you trust the copy), watch counts/last-sync there.

## Google visibility checklist (WorldFront)

Implemented in code:

- `https://www.worldfront.news/sitemap.xml` (live from Turso),
  `/news-sitemap.xml` (Google News format, last-48h published only),
  `/robots.txt` referencing both
- Canonical URLs, unique titles/descriptions, Open Graph + Twitter cards
- JSON-LD: `NewsArticle` (publisher+logo), `Car`/`Vehicle` with `Offer`
  (price/currency/availability/seller), `BreadcrumbList`, `Organization`,
  `WebSite`; DM listings already emit `Car` + `AutoDealer` schema
- IndexNow distribution already fires from the legacy engine on publish

Owner steps in Google Search Console (cannot be done from code):

1. Add property `www.worldfront.news` (domain property preferred) and verify
   — DNS TXT at the registrar is simplest; or set env
   `GOOGLE_SITE_VERIFICATION` (Pages secret + legacy env) and the meta tag is
   emitted automatically.
2. Sitemaps → submit `sitemap.xml` and `news-sitemap.xml`; inspect a sample
   car article URL → Request Indexing.
3. Do the same property/sitemap submission for `dmmotorgroup.com`
   (its sitemap already exists and is current).
4. **Publisher Center** (publishercenter.google.com): create a publication
   only once the site consistently publishes original editorial content that
   meets Google News policies (transparent ownership/contact, author info,
   original reporting). Since 2021 most eligible publishers enter Google News
   automatically through Search — there is no application to file and
   **no guarantee** of inclusion or indexing. The news sitemap helps Google
   discover fresh articles; it does not promise approval.

Reality check on expectations: dealer-supplied vehicle pages optimised for
"2023 BMW XM for sale" searches compete on those listing pages themselves;
the WorldFront articles support them with topical coverage and links. Steady
publishing + indexing requests move the needle over weeks, not instantly.

## Deployment status at handover

- ✅ DM Motor Group: committed + deployed to Cloudflare Pages (`dm-motor-group`,
  production branch) and `dm-youtube-cron` Worker updated. Live site verified
  200 (home, vehicle page, admin).
- ✅ Cloud Turso DB: `articles.dm_data` + `dm_cars` added (additive).
- ✅ Verified locally in the real Workers runtime: Astro home/article/
  sitemap/news-sitemap/robots 200; webhook 401 without secret, draft created
  with it (hidden from public), published article shows View Vehicle CTA +
  Car/Breadcrumb schema; legacy `node --test` dm-cars suite 6/6.
- ⏳ WorldFront Astro: fix committed (`8d1866e` + this integration's `site/`
  commit). Deploy needs the Cloudflare account that owns
  `worldfront-news-site` (current wrangler login only sees `dm-motor-group`):
  either connect the GitHub repo in that project's dashboard
  (root dir `site/`, build `npm install && npm run build`, output `dist`),
  or log wrangler into that account and run
  `cd site && npm run build && npx wrangler pages deploy dist --project-name worldfront-news-site --branch main`
  (config in `site/wrangler.jsonc`, incl. `nodejs_compat`).
- ⏳ Legacy Express backend: deploy with the Turso migration commit;
  set the env vars above. WorldFront admin panel lives there.

## Daily car publishing (4 articles/day)

Enabled via settings `dm_daily_publish=1`, `dm_daily_quota=4` (Turso `settings`):

- `POST /api/dm-publish-due` (Astro, `x-dm-secret` auth) publishes the oldest
  DM drafts up to the remaining daily quota (UTC day), then no-ops.
- Cloudflare Worker **`worldfront-dm-publisher`** (`dm-daily-publisher/`)
  runs hourly (`15 * * * *`) and calls that endpoint. Secret:
  `DM_MOTOR_WEBHOOK_SECRET` on both the Worker and the Pages project.
- Published car articles embed the listing's walkaround video
  (`<video controls poster=…>`) when `dm_data.video` exists.
- To change the pace: set `dm_daily_quota` (1–20). To pause: set
  `dm_daily_publish=0`. Manual trigger: POST the endpoint with the secret.

## Troubleshooting

- Article stuck as draft → by design (approval). Approve in DM Cars panel or
  enable auto-publish in both admins.
- Webhook 401 → secret mismatch between DM `ai_secrets` and Pages/Vercel env.
- DM panel says migration not applied → step 3 above.
- `www` still 500 → Pages secrets (`TURSO_*`) missing in that account.
- DM tick logs `not ready` → migration 00015 not applied yet (harmless).
