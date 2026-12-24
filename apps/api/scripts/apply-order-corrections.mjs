// B1659 owner-decided corrections: restate an order's existing fee line onto its issued invoice, through the app's own
// writers; and W-1726 `cut`: a delivered line cut to what its paid invoice bills, the units back to stock. One tenant per run, from a LOCAL plan file (gitignored; ids and 2-dp money strings, no name).
//
//   node apps/api/scripts/apply-order-corrections.mjs --tenant=<uuid> --plan <file>                       DRY RUN (the default)
//   node apps/api/scripts/apply-order-corrections.mjs --tenant=<uuid> --plan <file> --apply \
//       --confirm-plan <sha256> --i-have-a-fresh-backup                                                   apply to a test tenant
//   ... --apply ... --live-tenant-override        a tenant that is not a test tenant: also types APPLY <n> CORRECTIONS at a terminal
//
// The dry run is read only: for each op it prints the current figures beside expectBefore and expectAfter, plus a REAL
// preview (the app's own resync run inside a transaction that is rolled back), then the plan sha256 and the exact apply
// command. An op is applied, already applied (skipped) or REFUSED; any REFUSED op stops the whole run before a write.
// After each write the script re-reads and compares to expectAfter; a mismatch stops at once (no automatic undo).
// A `cut` op is { lineId, toQty, billOnly: false, voidDraftId? }, the only op on its order. Its dry run is the real edit,
// draft void included, rolled back; apply writes only if those figures equal expectAfter. Run away from :05 and :30.
// Every write is `InvoicesService.resyncOrderInvoicesForEdit` or `OrdersService.updateOrderItems` (the staff call), booted
// as a script-only Nest module (`dist/order-corrections`): never AppModule, never ScheduleModule. Nothing is sent: no mail,
// no push, no websocket.
//
// Needs `npm run build -w apps/api` first (the module runs from `dist`) and a database: run it under
// `railway run --service postgres`, or add `--local` for a docker-compose database. A PROTECTED tenant (paying,
// Stripe-linked, env-listed; lib/live-target-guard.cjs) also needs `--allow-protected <tenantId>` and the typed
// "ALLOW PROTECTED <tenantId>" at a real terminal.
// Exit: 0 ok · 1 refused (nothing written) · 2 environment error · 3 stopped after a write (see the output).
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import pg from "pg";
import { redactUrl, resolveDatabaseUrl } from "./lib/railway-db-url.mjs";

const require = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));
const DIST = resolve(here, "../dist/order-corrections");
const TAG = "order-corrections";

const guard = require("./lib/live-target-guard.cjs");
const { loadProtectedSlugs } = require("./lib/protected-slugs.cjs");

/** Flags the guard helpers read straight from argv; the argument parser must not see them. */
function stripGuardFlags(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--allow-protected") i += 1;
    else if (argv[i] !== "--local") out.push(argv[i]);
  }
  return out;
}

function readPhrase(prompt) {
  if (!process.stdin.isTTY) return Promise.resolve(null);
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((done) =>
    rl.question(prompt, (answer) => {
      rl.close();
      done(answer);
    }),
  );
}

async function main() {
  if (!existsSync(resolve(DIST, "order-corrections.runner.js"))) {
    console.error(`${TAG}: dist is missing -- run \`npm run build -w apps/api\` first`);
    return 2;
  }
  const { parseApplyArgs, GuardRefusal } = await import(
    pathToFileURL(resolve(DIST, "order-corrections.guard.js")).href
  );
  const { runOrderCorrections } = await import(
    pathToFileURL(resolve(DIST, "order-corrections.runner.js")).href
  );
  let args;
  let planText;
  try {
    args = parseApplyArgs(stripGuardFlags(process.argv.slice(2)));
    planText = readFileSync(resolve(args.plan), "utf8");
  } catch (e) {
    console.error(`${TAG}: ${e instanceof GuardRefusal ? "refused: " : ""}${e.message}`);
    return e instanceof GuardRefusal ? 1 : 2;
  }
  // A writer: the Railway proxy variables win and it never falls back (requireProxy), unless the operator says --local.
  let dbUrl;
  try {
    dbUrl = resolveDatabaseUrl(process.env, { requireProxy: !process.argv.includes("--local") });
  } catch (e) {
    console.error(`${TAG}: ${e.message}`);
    return 2;
  }
  process.env.DATABASE_URL = dbUrl;
  console.error(`${TAG}: target ${redactUrl(dbUrl)}`);

  // Row 195 / SA-756r: a PROTECTED tenant is written only when the operator names its id with --allow-protected and
  // types the confirmation at a real terminal. Runs after the plan and the guards, before the first write.
  const beforeWrite = async ({ tenantId, slug }) => {
    const { isTestTenant } = require("../../../scripts/lib/test-tenants.cjs");
    if (isTestTenant(slug)) return;
    const client = new pg.Client({ connectionString: dbUrl });
    await client.connect();
    try {
      const protectedIds = new Set(
        await guard.protectedTenantIds(client, loadProtectedSlugs(process.env, dbUrl)),
      );
      if (protectedIds.has(tenantId)) {
        await guard.confirmProtectedOverride({ tenantId, argv: process.argv });
      }
    } finally {
      await client.end();
    }
  };

  try {
    return await runOrderCorrections(args, planText, { readPhrase, beforeWrite });
  } catch (e) {
    console.error(`${TAG}: ${e.message}`);
    return e?.name === "ProtectedTenantError" ? 1 : 2;
  }
}

main().then((code) => process.exit(code));
