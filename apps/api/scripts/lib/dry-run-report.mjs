// W-2168 / W-2158: the DRY-RUN wrapper both reports share (unit-repair-cost.mjs's pattern; reads only):
//   railway run --service postgres node apps/api/scripts/<report>.mjs --tenant <tenant>      (or --local, a local database)
// A `default_transaction_read_only` session; ids and amounts only; rows saved under local-assets/, never committed.
// Runs the app's compiled code (npm run build -w apps/api first). Exit: 0 ok, 1 refused, 2 error.
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertFreshBuild,
  fingerprint,
  readOnlyUrl,
  resolveTarget,
} from "../b562-d2-average-repair.mjs";
import { redactUrl } from "./railway-db-url.mjs";

const API = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const argOf = (name) =>
  process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined;
/** Pure: one printed line per row, `key=value` pairs. */
export const rowLine = (row) =>
  Object.entries(row)
    .map(([k, v]) => `${k}=${v}`)
    .join("  ");

/** `core` is the compiled reader under dist/ (and src/), `entry` its export; it gets the tenant-scoped client. `summary` names its export that turns the rows into the owner's totals. */
export async function runDryReport({ tag, help, core, entry, summary }) {
  if (process.argv.includes("--self-test")) {
    const ok = rowLine({ a: 1, b: "x", c: null }) === "a=1  b=x  c=null";
    console.log(ok ? "self-test ok" : "self-test FAILED");
    return ok ? 0 : 1;
  }
  if (process.argv.includes("--help")) {
    console.log(`${tag} (DRY RUN, reads only)\n${help}\nUsage: --tenant <tenant> [--local]`);
    return 0;
  }
  try {
    const tenant = argOf("--tenant");
    if (!tenant)
      throw Object.assign(new Error("--tenant is required (one tenant per run)"), { refuse: true });
    const file = resolve(API, "dist", `${core}.js`);
    assertFreshBuild(file, [resolve(API, "src", `${core}.ts`)], statSync);
    const url = await resolveTarget();
    const fp = await fingerprint(url, tenant);
    console.log(`${tag}: target ${redactUrl(url)} DRY-RUN (tenant ${fp.tenantId})`);
    process.env.DATABASE_URL = readOnlyUrl(url);
    const mod = await import(pathToFileURL(file).href);
    const read = mod[entry];
    const { withTenantApp } = await import(
      pathToFileURL(resolve(API, "dist/inventory/b562-repair/d2-runner.js")).href
    );
    const rows = await withTenantApp(fp.tenantId, ({ prisma }) => read(prisma.forTenant()));
    const dir = resolve(API, "../../local-assets/handoff", new Date().toISOString().slice(0, 10));
    mkdirSync(dir, { recursive: true });
    const out = resolve(dir, `${tag}-${Date.now()}.json`);
    writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), rows }, null, 2));
    console.log(`${tag}: ${rows.length} row(s)`);
    for (const line of mod[summary](rows)) console.log(`  ${line}`);
    for (const r of rows.slice(0, 200)) console.log(`  ${rowLine(r)}`);
    console.log(`saved: ${out}`);
    return 0;
  } catch (e) {
    console.error(`${tag}: ${e.message}${e.refuse ? " -- nothing was written" : ""}`);
    return e.refuse ? 1 : 2;
  }
}
