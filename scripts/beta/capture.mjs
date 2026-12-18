// Mechanical captures: zero model tokens. Order matters: guards first, then the stack, then the image-sha proof, then the browser.
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { BETA_MAX_ROWS } from "./config.mjs";

const require = createRequire(import.meta.url);

export function assertLocalBase(url) {
  if (!/^http:\/\/localhost(:\d+)?(\/|$)/.test(url ?? ""))
    throw new Error(`PLAYWRIGHT_BASE_URL must be http://localhost:*, got ${url ?? "(unset)"}`);
}
/** MF4: without a login nothing can be judged; refuse before any stack starts and post nothing. */
export function assertLogin(env) {
  for (const k of ["BETA_LOGIN_USER", "BETA_LOGIN_PASS"])
    if (!env[k]) throw new Error(`${k} is not set; refusing to run a beta (nothing was posted)`);
}
/** Workspace ID the runner logs in with: BETA_LOGIN_TENANT, default the e2e seed's test tenant. Test tenants only. */
export const DEFAULT_LOGIN_TENANT = "e2e-routeflow";
export function loginTenant(env = {}) {
  const slug = env.BETA_LOGIN_TENANT || DEFAULT_LOGIN_TENANT;
  require("../lib/test-tenants.cjs").assertTestTenant(slug, "beta login");
  return slug;
}
export const SEED_FILE = new URL("../../apps/api/scripts/e2e-seed.js", import.meta.url);
/** W-2348: a persona's password, read from the seed's `const NAME = "...";` at run time. Missing or empty fails closed. */
export function readSeedConst(name, file = SEED_FILE) {
  const m = new RegExp(`^const ${name} = "([^"\\n]+)";`, "m").exec(readFileSync(file, "utf8"));
  if (!m) throw new Error(`seed const ${name} not found as a non-empty string in e2e-seed.js`);
  return m[1];
}
/** First line of a setup error, with any credential value masked, so a setup failure is never silent. */
export function setupError(err, secrets = []) {
  let m = String(err?.message ?? err).split("\n")[0];
  // longest first (a short secret that prefixes a longer one must not split it), and each URL-encoded form too,
  // including the form-encoded copy (URLSearchParams: space becomes "+")
  const all = secrets
    .filter(Boolean)
    .flatMap((s) => [s, encodeURIComponent(s), new URLSearchParams({ k: s }).toString().slice(2)]);
  for (const s of [...new Set(all)].sort((a, b) => b.length - a.length)) m = m.split(s).join("***");
  return m.slice(0, 200);
}
export function assertTenant(slug) {
  require("../lib/test-tenants.cjs").assertTestTenant(slug, "beta capture");
}

/**
 * deps: { install(), up(), proofStack() -> {status, stdout}, seed(), resolveRows(rows) -> rows, runner({rows, outDir, baseUrl}) -> {failed} }.
 * Returns 0 (all rows ran), 3 (stale image: nothing captured) or 4 (a row failed mechanically: still judged, as a FAIL).
 */
export function capture({ head, slug, baseUrl, rows, outDir }, deps) {
  assertLocalBase(baseUrl);
  assertTenant(slug);
  if (rows.length > BETA_MAX_ROWS) throw new Error(`${rows.length} rows: at most ${BETA_MAX_ROWS}`);
  deps.install();
  deps.up();
  const ps = deps.proofStack(head);
  if (ps.status !== 0) {
    console.error(
      `beta capture: stale or unlabelled image, nothing captured. ${ps.stdout?.split("\n").find((l) => l.startsWith("proof-stack:")) ?? ""}`,
    );
    return 3;
  }
  deps.seed();
  // Ids are DB-generated, so they resolve only now that the seed has run (deps.resolveRows throws naming the key).
  const finalRows = deps.resolveRows ? deps.resolveRows(rows) : rows;
  const res = deps.runner({ rows: finalRows, outDir, baseUrl });
  return res.failed > 0 ? 4 : 0;
}
