// B1659 PR-D: READ-ONLY finder of orders out of step with their live invoices (decision box 1a). Lists tenant ids, order
// ids, order and invoice statuses, invoice ids and reason codes. No name, no amount, no number. The logic is
// `findAllOutOfStepOrders` in src/invoices/out-of-step-finder.ts (the same predicate as the daily report and the office
// badge); this runner only connects. Needs the api built first: `npm run build -w apps/api`.
//
// NEVER RUN FROM AN IMPLEMENTATION SESSION. Against the compose DB (no flags) it is a local check. Against production the
// owner or lead runs it in two steps (the live-target guard): once to see the host it resolves to, then naming that host.
//
//   railway run --service postgres node apps/api/scripts/find-out-of-step-invoices.mjs [--tenant=<tenant id>]
//   railway run --service postgres node apps/api/scripts/find-out-of-step-invoices.mjs [--tenant=<tenant id>] --target-host=<host>
//
// SAFETY
//   - There is no write mode: `--apply` (or any other unknown argument) exits 2 before connecting.
//   - Every pool session is read-only, and the run exits 2 unless SHOW transaction_read_only is `on` on the session and
//     inside the one transaction that does the reads (opened READ ONLY by the session default); it ends with ROLLBACK.
//   - A non-loopback host is refused before connecting unless `--target-host` names it.
import { createRequire } from "module";
import { existsSync } from "fs";
import { fileURLToPath } from "url";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";
import {
  guardTarget,
  isInvokedDirectly,
  runReadOnly,
  targetOf,
} from "./report-low-stock-digest.mjs";

const require = createRequire(import.meta.url);
const NAME = "find-out-of-step-invoices";
const COMPOSE_URL = "postgresql://user:pass@127.0.0.1:5432/routeflow_dev";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `--tenant=<uuid>` and `--target-host=<host>`, each at most once. Anything else, `--apply` included, is refused. */
export function checkArgs(argv) {
  const out = { ok: true, tenantId: undefined, targetHost: undefined };
  for (const a of argv) {
    if (a === "--apply") return { ok: false, message: "read-only: there is no --apply" };
    const t = /^--tenant=(.+)$/.exec(a);
    const h = /^--target-host=(.+)$/.exec(a);
    if (t && out.tenantId === undefined && UUID.test(t[1])) out.tenantId = t[1];
    else if (h && out.targetHost === undefined) out.targetHost = h[1];
    else return { ok: false, message: `unknown, invalid or repeated argument: ${a}` };
  }
  return out;
}

/** Every listed tenant's out-of-step orders, ids and reasons only. `finder` is the built `findAllOutOfStepOrders`. */
export async function findAll(tx, { tenantId, finder, excluded }) {
  const tenants = tenantId
    ? [{ id: tenantId }]
    : await tx.tenant.findMany({
        where: { deletedAt: null, status: { notIn: [...excluded] } },
        select: { id: true },
        orderBy: { id: "asc" },
      });
  const orders = [];
  const byStatus = {};
  for (const t of tenants) {
    for (const o of await finder(tx, t.id)) {
      orders.push({
        tenantId: t.id,
        orderId: o.orderId,
        orderStatus: o.orderStatus,
        reasons: o.reasons,
        invoices: o.invoices.map((i) => ({ id: i.id, status: i.status })),
      });
      for (const i of o.invoices) byStatus[i.status] = (byStatus[i.status] ?? 0) + 1;
    }
  }
  return {
    tenants: tenants.length,
    orders: orders.length,
    invoicesByStatus: byStatus,
    list: orders,
  };
}

async function main() {
  const args = checkArgs(process.argv.slice(2));
  if (!args.ok) {
    console.error(`${NAME}: ${args.message}`);
    process.exit(2);
  }
  const underRailway = Object.keys(process.env).some((k) => k.startsWith("RAILWAY_"));
  const url =
    process.env.REPORT_DATABASE_URL ?? (underRailway ? resolveReportDbUrl(NAME) : COMPOSE_URL);
  if (!url) process.exit(2);
  const target = targetOf(url);
  console.error(`${NAME}: DB host ${target.host} · database ${target.database}`);
  const guard = guardTarget(args.targetHost, target);
  if (!guard.ok) {
    console.error(`${NAME}: ${guard.message}`);
    process.exit(guard.code);
  }
  const built = fileURLToPath(new URL("../dist/invoices/out-of-step-finder.js", import.meta.url));
  if (!existsSync(built)) throw new Error("build the api first (npm run build -w apps/api)");
  const { findAllOutOfStepOrders } = require(built);
  const { RECORD_KEEPING_EXCLUDED_STATUSES } = require(
    fileURLToPath(new URL("../dist/tenant/tenant-automation.js", import.meta.url)),
  );
  const { Pool } = require("pg");
  const { PrismaClient } = require("@prisma/client");
  const { PrismaPg } = require("@prisma/adapter-pg");
  const pool = new Pool({ connectionString: url, options: "-c default_transaction_read_only=on" });
  pool.on("connect", (c) => {
    c.query("SET default_transaction_read_only = on").catch(() => {});
  });
  const db = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const result = await runReadOnly(pool, db, (tx) =>
      findAll(tx, {
        tenantId: args.tenantId,
        finder: findAllOutOfStepOrders,
        excluded: RECORD_KEEPING_EXCLUDED_STATUSES,
      }),
    );
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(`${NAME}: ${e.message}`);
    process.exitCode = e.exitCode ?? 1;
  } finally {
    await db.$disconnect().catch(() => {});
    await pool.end().catch(() => {});
  }
}

if (isInvokedDirectly(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(`${NAME}: ${e.message}`);
    process.exit(e.exitCode ?? 1);
  });
}
