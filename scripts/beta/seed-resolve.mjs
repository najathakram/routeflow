// Resolves the stable seed keys in scripts/beta/seed-map.json to the ids the local seed generated, through the local API
// (signed in as the e2e test-tenant user), never raw SQL. A key that does not resolve throws and names the key.
// CLI (run-next uses it after local:seed): node seed-resolve.mjs <rows.json>  -> resolved rows on stdout.
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { substitutePath } from "./rows.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = /\{seed\.([^}]+)\}/g;

export const neededKeys = (rows) => [
  ...new Set(
    rows.flatMap((r) =>
      [r.path, ...(r.steps ?? []).map((s) => s.goto ?? "")].flatMap((p) =>
        [...p.matchAll(TOKEN)].map((m) => m[1]),
      ),
    ),
  ),
];

/** cfg: { api, slug, user, pass }. fetchFn is injectable for tests. Returns { key: id }. */
export async function resolveSeedIds(map, keys, cfg, fetchFn = fetch) {
  const host = new URL(cfg.api).hostname;
  if (!["localhost", "127.0.0.1"].includes(host))
    throw new Error(`seed resolve: API host ${host} is not localhost or 127.0.0.1`);
  const { assertTestTenant } = createRequire(import.meta.url)("../lib/test-tenants.cjs");
  assertTestTenant(cfg.slug);
  const ids = {};
  if (!keys.length) return ids;
  for (const k of keys) if (!map[k]) throw new Error(`seed key ${k} is not in seed-map.json`);
  const base = `${cfg.api.replace(/\/$/, "")}/api/v1`;
  // A key may name its own test workspace (`tenant`), whose admin the seed made with the same login.
  const sessions = new Map();
  const headersFor = async (slug) => {
    if (sessions.has(slug)) return sessions.get(slug);
    assertTestTenant(slug);
    const login = await fetchFn(`${base}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tenant-slug": slug },
      body: JSON.stringify({ username: cfg.user, password: cfg.pass }),
    });
    if (!login.ok) throw new Error(`seed resolve: login as the test user failed`);
    const { accessToken } = await login.json();
    const headers = { authorization: `Bearer ${accessToken}`, "x-tenant-slug": slug };
    sessions.set(slug, headers);
    return headers;
  };
  for (const k of keys) {
    const { path: p, search, field, searchParam, tenant } = map[k];
    const headers = await headersFor(tenant ?? cfg.slug);
    // searchParam:false = the list endpoint has no `search` (it 400s on unknown params): list, then match the field.
    const q = searchParam === false ? "" : `search=${encodeURIComponent(search)}&`;
    const res = await fetchFn(`${base}${p}?${q}limit=50`, { headers });
    if (!res.ok) throw new Error(`seed key ${k}: ${p} answered ${res.status}`);
    const body = await res.json();
    const list = Array.isArray(body) ? body : (body.data ?? body.items ?? []);
    const hit = list.find((x) => x?.[field] === search);
    if (!hit?.id) throw new Error(`seed key ${k} did not resolve (${p} ${field}=${search})`);
    ids[k] = hit.id;
  }
  return ids;
}

export async function resolveRows(rows, map, cfg, fetchFn) {
  const ids = await resolveSeedIds(map, neededKeys(rows), cfg, fetchFn);
  const fill = (s) => (s.goto ? { ...s, goto: substitutePath(s.goto, ids) } : s);
  return rows.map((r) => ({
    ...r,
    path: substitutePath(r.path, ids),
    ...(r.steps && { steps: r.steps.map(fill) }),
  }));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const rows = JSON.parse(readFileSync(process.argv[2], "utf8"));
    const map = JSON.parse(
      readFileSync(process.env.BETA_SEED_MAP ?? path.join(HERE, "seed-map.json"), "utf8"),
    );
    const cfg = {
      api: process.env.BETA_API_URL ?? "http://localhost:3000",
      slug: "e2e-routeflow",
      user: process.env.BETA_LOGIN_USER,
      pass: process.env.BETA_LOGIN_PASS,
    };
    process.stdout.write(JSON.stringify(await resolveRows(rows, map, cfg)));
  } catch (e) {
    console.error(String(e.message ?? e));
    process.exit(1);
  }
}
