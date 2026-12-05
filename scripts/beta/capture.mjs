// Mechanical captures: zero model tokens. Order matters: guards first, then the stack, then the image-sha proof, then the browser.
import { createRequire } from "node:module";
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
export function assertTenant(slug) {
  require("../lib/test-tenants.cjs").assertTestTenant(slug, "beta capture");
}

/**
 * deps: { install(), up(), proofStack() -> {status, stdout}, seed(), runner({rows, outDir, baseUrl}) -> {failed} }.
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
  const res = deps.runner({ rows, outDir, baseUrl });
  return res.failed > 0 ? 4 : 0;
}
