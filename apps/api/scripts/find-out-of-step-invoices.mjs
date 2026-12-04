// B1659 PR-D: READ-ONLY finder of orders out of step with their live invoices (decision box 1a). Lists tenant ids, order
// ids, order and invoice statuses, invoice ids and reason codes. No name, no amount, no number. The judgement is
// `orderInvoiceMismatch` from @routeflow/pricing, the same predicate as the api finder, the daily report and the office
// badge (SA amendment: no second copy, no SQL twin). This script only reads the rows. Build the package first:
// `npm run build -w packages/pricing`.
//
// NEVER RUN FROM AN IMPLEMENTATION SESSION. Against the compose DB (no flags) it is a local check. Against production the
// owner or lead runs it in two steps (the live-target guard): once to see the host it resolves to, then naming that host.
//
//   railway run --service postgres node apps/api/scripts/find-out-of-step-invoices.mjs [--tenant=<tenant id>]
//   railway run --service postgres node apps/api/scripts/find-out-of-step-invoices.mjs [--tenant=<tenant id>] --target-host=<host>
//
// SAFETY
//   - There is no write mode: `--apply` (or any other unknown argument) exits 2 before connecting.
//   - One session, forced read-only; every read runs inside BEGIN TRANSACTION READ ONLY ... ROLLBACK, after
//     SHOW transaction_read_only reads `on` (else exit 2). SELECT statements only.
//   - A non-loopback host is refused before connecting unless `--target-host` names it.
import { createRequire } from "module";
import { fileURLToPath } from "url";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";
import { guardTarget, isInvokedDirectly, targetOf } from "./report-low-stock-digest.mjs";

const require = createRequire(import.meta.url);
const NAME = "find-out-of-step-invoices";
const COMPOSE_URL = "postgresql://user:pass@127.0.0.1:5432/routeflow_dev";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 500;
export const BEGIN_READ_ONLY = "BEGIN TRANSACTION READ ONLY";
/** The record-keeping exclusion, as in TENANT_JOBS (apps/api/src/tenant/tenant-automation.ts). */
const EXCLUDED = ["SUSPENDED", "CANCELLED"];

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

const rows = async (client, sql, params) => (await client.query(sql, params)).rows;

/** One tenant's orders that have a live invoice, judged by `judge` (the package predicate). Every read names the tenant. */
async function tenantFindings(client, tenantId, judge) {
  const found = [];
  for (let after = ""; ;) {
    const orders = await rows(
      client,
      `SELECT o.id, o.status FROM "Order" o WHERE o."tenantId" = $1 AND o.id > $2
         AND EXISTS (SELECT 1 FROM "Invoice" i WHERE i."orderId" = o.id AND i."tenantId" = $1 AND i.status <> 'VOID')
       ORDER BY o.id LIMIT ${PAGE}`,
      [tenantId, after],
    );
    if (orders.length === 0) return found;
    const ids = orders.map((o) => o.id);
    const lines = await rows(
      client,
      `SELECT oi.id, oi."orderId", oi.name, oi."productId", oi.qty, oi."deliveredQty", oi."invoicedQty", oi.subtotal
       FROM "OrderItem" oi JOIN "Order" o ON o.id = oi."orderId"
       WHERE o."tenantId" = $1 AND oi."orderId" = ANY($2) AND oi.status <> 'CANCELLED'`,
      [tenantId, ids],
    );
    const items = await rows(
      client,
      `SELECT i.id AS "invoiceId", i."orderId", i.status, ii.id, ii."orderItemId", ii."productId", ii."systemKind",
              ii.description, ii.qty, ii.subtotal
       FROM "Invoice" i LEFT JOIN "InvoiceItem" ii ON ii."invoiceId" = i.id
       WHERE i."tenantId" = $1 AND i."orderId" = ANY($2) AND i.status <> 'VOID'`,
      [tenantId, ids],
    );
    const billed = await rows(
      client,
      `SELECT ii."orderItemId", ii.qty, ii.subtotal FROM "InvoiceItem" ii JOIN "Invoice" i ON i.id = ii."invoiceId"
       WHERE i."tenantId" = $1 AND i.status <> 'VOID' AND ii."orderItemId" = ANY($2)`,
      [tenantId, lines.map((l) => l.id)],
    );
    for (const o of orders) {
      const own = lines.filter((l) => l.orderId === o.id);
      const ownIds = new Set(own.map((l) => l.id));
      const invoices = new Map();
      for (const r of items.filter((x) => x.orderId === o.id)) {
        const inv = invoices.get(r.invoiceId) ?? { id: r.invoiceId, status: r.status, items: [] };
        if (r.id) inv.items.push(r);
        invoices.set(r.invoiceId, inv);
      }
      const report = judge(
        { id: o.id, status: o.status, lines: own },
        [...invoices.values()],
        billed.filter((b) => ownIds.has(b.orderItemId)),
      );
      if (report?.high)
        found.push({
          tenantId,
          orderId: o.id,
          orderStatus: o.status,
          reasons: [...new Set(report.findings.map((f) => f.code))],
          invoices: [...invoices.values()].map((i) => ({ id: i.id, status: i.status })),
        });
    }
    after = ids[ids.length - 1];
  }
}

/** The whole run inside one READ ONLY transaction, always rolled back. Ids, statuses and reasons only. */
export async function runFinder(client, { tenantId, judge }) {
  await client.query("SET default_transaction_read_only = on");
  await client.query(BEGIN_READ_ONLY);
  try {
    const [{ transaction_read_only: ro }] = await rows(client, "SHOW transaction_read_only");
    if (ro !== "on")
      throw Object.assign(new Error("transaction is not read-only"), { exitCode: 2 });
    const tenants = tenantId
      ? [{ id: tenantId }]
      : await rows(
          client,
          `SELECT id FROM "Tenant" WHERE "deletedAt" IS NULL AND status::text <> ALL($1) ORDER BY id`,
          [EXCLUDED],
        );
    const list = [];
    for (const t of tenants) list.push(...(await tenantFindings(client, t.id, judge)));
    const invoicesByStatus = {};
    for (const f of list)
      for (const i of f.invoices)
        invoicesByStatus[i.status] = (invoicesByStatus[i.status] ?? 0) + 1;
    return { tenants: tenants.length, orders: list.length, invoicesByStatus, list };
  } finally {
    await client.query("ROLLBACK");
  }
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
  const { orderInvoiceMismatch } = require("@routeflow/pricing");
  const { Client } = require("pg");
  const client = new Client({
    connectionString: url,
    options: "-c default_transaction_read_only=on",
  });
  try {
    await client.connect();
    const result = await runFinder(client, {
      tenantId: args.tenantId,
      judge: orderInvoiceMismatch,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (e) {
    console.error(`${NAME}: ${e.code ? `failed (${e.code})` : e.message}`);
    process.exitCode = e.exitCode ?? 1;
  } finally {
    await client.end().catch(() => {});
  }
}

if (isInvokedDirectly(process.argv[1], fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(`${NAME}: ${e.message}`);
    process.exit(e.exitCode ?? 1);
  });
}
