// Per-run BETA harness state (W-1860, W-1859), through the local API as the e2e test user, never raw SQL.
//  - drafts: a capture that opens a builder parks a SaleDraft. `begin` records the ids already there; `end` discards the
//    ones that appeared since (this run's), nothing else, so the "N parked drafts" pill is gone for the next run.
//  - restriction: a row that uses {seed.product.restricted} gets a live federal selling restriction on that one
//    fixture product for the run (so the capture can reach "Sell anyway"); `end` lifts it. Rules are tagged
//    `beta-seed <tag>` in the reason: begin first lifts a stale one a killed run left, end lifts only this run's.
// CLI (run-next uses it): node harness-state.mjs begin|end <outDir> <tag> [rows.json]. Localhost + assertTestTenant only.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { neededKeys, resolveSeedIds } from "./seed-resolve.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const RESTRICTED_KEY = "product.restricted";
export const REASON_PREFIX = "beta-seed";
export const STATE_FILE = "harness-state.json";

export const runTag = (n, head) => `beta-${n}-${String(head).slice(0, 10)}`;
const reasonFor = (tag) => `${REASON_PREFIX} ${tag}`;

/** Signs in as the test user; returns call(method, path, body). Throws (never a silent skip) on a bad host, tenant or login. */
export async function session(cfg, fetchFn = fetch) {
  const host = new URL(cfg.api).hostname;
  if (!["localhost", "127.0.0.1"].includes(host))
    throw new Error(`harness state: API host ${host} is not localhost or 127.0.0.1`);
  const { assertTestTenant } = createRequire(import.meta.url)("../lib/test-tenants.cjs");
  assertTestTenant(cfg.slug, "beta harness state");
  const base = `${cfg.api.replace(/\/$/, "")}/api/v1`;
  const login = await fetchFn(`${base}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-slug": cfg.slug },
    body: JSON.stringify({ username: cfg.user, password: cfg.pass }),
  });
  if (!login.ok) throw new Error("harness state: login as the test user failed");
  const { accessToken } = await login.json();
  return async (method, p, body) => {
    const res = await fetchFn(`${base}${p}`, {
      method,
      headers: {
        authorization: `Bearer ${accessToken}`,
        "x-tenant-slug": cfg.slug,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw new Error(`harness state: ${method} ${p} answered ${res.status}`);
    const text = await res.text?.();
    return text ? JSON.parse(text) : null;
  };
}

const rowsOf = (b) => (Array.isArray(b) ? b : (b?.data ?? b?.items ?? []));
const listDrafts = async (call) => rowsOf(await call("GET", "/drafts")).map((d) => d.id);
/** GET /drafts answers the newest 50 only (drafts.service.ts take: 50), so a full page may hide older drafts. */
export const DRAFTS_PAGE = 50;
/** Live rules on one product whose reason carries our prefix (optionally one run's tag only). */
async function ourRules(call, productId, tag) {
  const want = tag ? reasonFor(tag) : REASON_PREFIX;
  const body = await call("GET", "/selling-restrictions?status=ACTIVE");
  return rowsOf(body).filter(
    (r) =>
      r.productId === productId &&
      typeof r.reason === "string" &&
      (tag ? r.reason === want : r.reason.startsWith(want)),
  );
}
const lift = (call, id, reason) => call("POST", `/selling-restrictions/${id}/lift`, { reason });

/** Start of a run. rows: the unresolved capture rows; map: seed-map.json. Writes <outDir>/harness-state.json. */
export async function begin({ cfg, tag, rows, map, outDir }, fetchFn = fetch) {
  const call = await session(cfg, fetchFn);
  const draftsBefore = await listDrafts(call);
  // A full page means older drafts were not listed; `end` would read those as this run's and delete them.
  if (draftsBefore.length >= DRAFTS_PAGE)
    throw new Error(
      `harness state: the test user already has ${draftsBefore.length} parked drafts (GET /drafts lists at most ${DRAFTS_PAGE}), so this run cannot tell its own drafts apart; discard old drafts on ${cfg.slug} first`,
    );
  const state = { tag, slug: cfg.slug, draftsBefore, rules: [] };
  const save = () => writeFileSync(path.join(outDir, STATE_FILE), JSON.stringify(state));
  save(); // before the rule exists: a begin that dies mid-way still leaves `end` the record of what to undo
  if (neededKeys(rows).includes(RESTRICTED_KEY)) {
    const ids = await resolveSeedIds(map, [RESTRICTED_KEY], cfg, fetchFn);
    const pid = ids[RESTRICTED_KEY];
    state.productId = pid;
    save();
    for (const r of await ourRules(call, pid))
      await lift(call, r.id, `${REASON_PREFIX} stale, lifted by ${tag}`);
    const made = await call("POST", "/selling-restrictions", {
      productId: pid,
      jurisdiction: "FEDERAL",
      reason: reasonFor(tag),
    });
    state.productId = pid;
    state.rules = [made.id];
    save();
  }
  return state;
}

/** End of a run: discard this run's drafts, lift this run's rule. Each step is tried; the first failure is rethrown after. */
export async function end({ cfg, outDir }, fetchFn = fetch) {
  const f = path.join(outDir, STATE_FILE);
  if (!existsSync(f)) return { discarded: [], lifted: [] }; // begin never ran: nothing of ours to undo
  const state = JSON.parse(readFileSync(f, "utf8"));
  if (state.slug !== cfg.slug)
    throw new Error(`harness state: tenant ${cfg.slug} is not the run's ${state.slug}`);
  const call = await session(cfg, fetchFn);
  const out = { discarded: [], lifted: [] };
  let firstErr;
  const keep = (e) => (firstErr ??= e);
  try {
    const before = new Set(state.draftsBefore);
    for (const id of await listDrafts(call)) {
      if (before.has(id)) continue;
      await call("DELETE", `/drafts/${id}`);
      out.discarded.push(id);
    }
  } catch (e) {
    keep(e);
  }
  try {
    if (state.productId)
      for (const r of await ourRules(call, state.productId, state.tag)) {
        await lift(call, r.id, `${REASON_PREFIX} ${state.tag} done`);
        out.lifted.push(r.id);
      }
  } catch (e) {
    keep(e);
  }
  writeFileSync(
    path.join(outDir, "harness-state.done.json"),
    JSON.stringify({ tag: state.tag, ...out }),
  );
  if (firstErr) throw firstErr;
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [cmd, outDir, tag, rowsFile] = process.argv.slice(2);
    const cfg = {
      api: process.env.BETA_API_URL ?? "http://localhost:3000",
      slug: "e2e-routeflow",
      user: process.env.BETA_LOGIN_USER,
      pass: process.env.BETA_LOGIN_PASS,
    };
    if (cmd === "begin") {
      const rows = JSON.parse(readFileSync(rowsFile, "utf8"));
      const map = JSON.parse(
        readFileSync(process.env.BETA_SEED_MAP ?? path.join(HERE, "seed-map.json"), "utf8"),
      );
      await begin({ cfg, tag, rows, map, outDir });
    } else if (cmd === "end") {
      const r = await end({ cfg, outDir });
      console.log(
        `beta: ${tag} discarded ${r.discarded.length} draft(s), lifted ${r.lifted.length} rule(s)`,
      );
    } else throw new Error("usage: harness-state.mjs begin|end <outDir> <tag> [rows.json]");
  } catch (e) {
    console.error(String(e.message ?? e));
    process.exit(1);
  }
}
