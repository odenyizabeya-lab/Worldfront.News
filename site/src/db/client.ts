// Database client: Drizzle + libSQL (Turso), HTTP driver.
//
// Runs on the Cloudflare Workers runtime (@libsql/client/web only, no native
// bindings) and in Node for scripts. Env resolution order:
//   1. configureTursoFromRuntime(Astro.locals.runtime.env) — Cloudflare Pages
//      secrets (TURSO_DATABASE_URL / TURSO_AUTH_TOKEN) per request; in `astro
//      dev` the adapter populates locals.runtime.env from site/.env
//   2. process.env — for local Node scripts (npm run db:push / db:seed)
//   3. Throws on first use with setup guidance (so the app still boots).
//
// IMPORTANT: do not reference import.meta.env.* for these values — the build
// inlines site/.env into the bundle and would ship local/cloud credentials
// to production. Only runtime/process env is trusted here.
import { createClient } from '@libsql/client/web';
import { drizzle } from 'drizzle-orm/libsql';

let url = (typeof process !== 'undefined' ? process.env.TURSO_DATABASE_URL : undefined) ?? '';
let authToken = (typeof process !== 'undefined' ? process.env.TURSO_AUTH_TOKEN : undefined) ?? '';

type DB = ReturnType<typeof buildDb>;
let _db: DB | undefined;
let _client: ReturnType<typeof createClient> | undefined;

export function configureTurso(dbUrl: string, token?: string) {
  if (url !== dbUrl || authToken !== (token ?? '')) {
    _db = undefined;
    _client = undefined;
  }
  url = dbUrl;
  authToken = token ?? '';
}

/** Read Turso settings from the Cloudflare runtime bindings (Pages secrets). */
export function configureTursoFromRuntime(runtimeEnv?: Record<string, unknown> | null) {
  const v = runtimeEnv as Record<string, unknown> | undefined;
  if (v?.TURSO_DATABASE_URL) {
    configureTurso(String(v.TURSO_DATABASE_URL), v.TURSO_AUTH_TOKEN ? String(v.TURSO_AUTH_TOKEN) : undefined);
  }
}

/** Raw libSQL client (web) for endpoints that run their own SQL (DM webhook). */
export function getLibsqlClient() {
  if (!url) {
    throw new Error(
      'TURSO_DATABASE_URL is not set. Add it to Cloudflare Pages secrets (runtime) for production.'
    );
  }
  return (_client ??= createClient({ url, authToken: authToken || undefined }));
}

function buildDb(): DB {
  return drizzle(getLibsqlClient());
}

export function getDb(): DB {
  return (_db ??= buildDb());
}