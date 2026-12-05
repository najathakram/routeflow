// R-1711 (SA ruling, decision.md N5): the two owner prod reads that gate the "an order-linked invoice edit reaches its
// order" train. READ-ONLY, ALL TENANTS: no write path exists; the session and transaction are proved read-only and rolled
// back; assertTestTenant governs writes and is not applicable.
//
//   Read 1, over-delivery (gates PR-3p, the min() predicate): live lines on DELIVERED orders whose deliveredQty is above
//           their qty. Gate: zero lines -> the predicate PR merges; otherwise the owner decides (box 2).
//   Read 2, half-save footprint (gates PR-2): orders with a live invoice changed after the order's last revision, judged
//           by the compiled house finder (findOutOfStepOrders from dist, never an SQL twin of the predicate). Orders whose
//           codes include COUNTER_DRIFT or OVER_BILLED are kept. DELIVERED_UNBILLED is counted apart and does not gate.
//           There is no log source for the B761 503 (it writes no row), so the gate is the state a half-save leaves.
//
// stdout prints totals only: no tenant id, order id, name or amount. Per-tenant counts and order ids go to
// local-assets/reports/p5-gates-<UTC yyyy-mm-dd>.json (gitignored). The lead reads that file; ids never go to the repo or the board.
//
// NEVER RUN FROM AN IMPLEMENTATION SESSION. The owner runs it after `npm run build -w packages/pricing -w apps/api`, in two
// steps (the live-target guard): once to see the host it resolves to (exit 64), then naming that host:
//
//   railway run --service postgres node apps/api/scripts/report-p5-gates.mjs
//   railway run --service postgres node apps/api/scripts/report-p5-gates.mjs --target-host=<the host it printed>
//
//   node apps/api/scripts/report-p5-gates.mjs --self-test   (no database)
//
// SAFETY
//   - A loopback target needs no flag. Any other host is refused BEFORE connecting unless `--target-host=<host>` equals the
//     resolved host (exit 64 when missing, 65 on a mismatch). No credentials are printed.
//   - Every session of the pool is read-only, and the run exits 2 unless SHOW transaction_read_only is `on` both on the
//     session and inside the transaction that does the reads. That transaction ends with ROLLBACK. No write flag exists:
//     any argument but --target-host= and --self-test is refused.
import { createRequire } from "node:module";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";
import {
  guardTarget,
  isInvokedDirectly,
  runReadOnly,
  targetOf,
} from "./report-low-stock-digest.mjs";

const require = createRequire(import.meta.url);
const NAME = "report-p5-gates";
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const KEEP_CODES = ["COUNTER_DRIFT", "OVER_BILLED"];

export const HEADER =
  "READ-ONLY, ALL TENANTS: no write path exists; the session and transaction are proved read-only and rolled back; " +
  "assertTestTenant governs writes and is not applicable.";

/** Arguments: `--target-host=<host>` and `--self-test`, each at most once. Anything else is refused. */
export function checkArgs(argv) {
  const hosts = argv.filter((a) => a.startsWith("--target-host="));
  if (hosts.length > 1) return { ok: false, message: "--target-host given more than once" };
  if (argv.filter((a) => a === "--self-test").length > 1)
    return { ok: false, message: "--self-test given more than once" };
  for (const a of argv) {
    if (a.startsWith("--target-host=") || a === "--self-test") continue;
    return {
      ok: false,
      message: `unexpected argument ${a} (this report is read-only and has no write mode)`,
    };
  }
  return {
    ok: true,
    selfTest: argv.includes("--self-test"),
    targetHost: hosts.length ? hosts[0].slice("--target-host=".length) : null,
  };
}

// ---- the reads ------------------------------------------------------------------------------------------------

const OVER_DELIVERY_SQL = (deliveredOnly) => `
  SELECT o."tenantId" AS "tenantId",
         COUNT(*)::int AS lines,
         COUNT(DISTINCT o.id)::int AS orders,
         ARRAY_AGG(DISTINCT o.id) AS "orderIds"
  FROM "OrderItem" oi
  JOIN "Order" o ON o.id = oi."orderId"
  WHERE ${deliveredOnly ? `o.status = 'DELIVERED' AND ` : ""}oi.status <> 'CANCELLED'
    AND oi."deliveredQty" > oi.qty + 0.0005
  GROUP BY o."tenantId"`;

const HALF_SAVE_CANDIDATES_SQL = `
  SELECT o."tenantId" AS "tenantId", o.id AS id
  FROM "Order" o
  WHERE EXISTS (
    SELECT 1 FROM "Invoice" i
    WHERE i."orderId" = o.id AND i.status <> 'VOID'
      AND i."updatedAt" > COALESCE(
        (SELECT MAX(r."createdAt") FROM "OrderRevision" r WHERE r."orderId" = o.id),
        o."createdAt"))
  ORDER BY o."tenantId", o.id`;

const sum = (rows, key) => rows.reduce((a, r) => a + Number(r[key] ?? 0), 0);

/** Read 1. `db` is a read-only transaction. Per-tenant rows carry order ids (for the file only). */
export async function readOverDelivery(db) {
  const delivered = await db.$queryRawUnsafe(OVER_DELIVERY_SQL(true));
  const anyStatus = await db.$queryRawUnsafe(OVER_DELIVERY_SQL(false));
  return {
    lines: sum(delivered, "lines"),
    orders: sum(delivered, "orders"),
    tenants: delivered.length,
    allStatusLines: sum(anyStatus, "lines"),
    allStatusOrders: sum(anyStatus, "orders"),
    perTenant: delivered.map((r) => ({
      tenantId: r.tenantId,
      lines: r.lines,
      orders: r.orders,
      orderIds: r.orderIds,
    })),
  };
}

/** Read 2. `finder` is the compiled `findOutOfStepOrders`; it is paged per tenant with `onlyHigh: false`. */
export async function readHalfSave(db, finder) {
  const candidates = await db.$queryRawUnsafe(HALF_SAVE_CANDIDATES_SQL);
  const byCode = {};
  const kept = new Map(); // tenantId -> [{ orderId, reasons }]
  let judged = 0;
  let noTenant = 0;
  let deliveredUnbilledOnly = 0;
  // Page the finder per tenant (cursor over the tenant's invoiced orders), never one call per order: prod has
  // tens of thousands of candidates and the read-only transaction is 120 s. A finding counts only if it is a candidate.
  const byTenant = new Map(); // tenantId -> Set of candidate order ids
  for (const c of candidates) {
    if (!c.tenantId) {
      noTenant += 1;
      continue;
    }
    const ids = byTenant.get(c.tenantId) ?? new Set();
    ids.add(c.id);
    byTenant.set(c.tenantId, ids);
  }
  for (const [tenantId, ids] of byTenant) {
    judged += ids.size;
    let after;
    do {
      const page = await finder(db, tenantId, { after, onlyHigh: false });
      for (const f of page.found) {
        if (!ids.has(f.orderId)) continue;
        const codes = new Set(f.reasons);
        for (const code of codes) byCode[code] = (byCode[code] ?? 0) + 1;
        if (KEEP_CODES.some((k) => codes.has(k))) {
          const list = kept.get(tenantId) ?? [];
          list.push({ orderId: f.orderId, reasons: [...codes].sort() });
          kept.set(tenantId, list);
        } else if (codes.has("DELIVERED_UNBILLED")) deliveredUnbilledOnly += 1;
      }
      after = page.next ?? undefined;
    } while (after);
  }
  return {
    candidates: candidates.length,
    judged,
    noTenant,
    kept: [...kept.values()].reduce((a, l) => a + l.length, 0),
    byCode,
    deliveredUnbilledOnly,
    perTenant: [...kept].map(([tenantId, orders]) => ({ tenantId, orders })),
  };
}

// ---- output ---------------------------------------------------------------------------------------------------

/** Totals only: no tenant id, order id, name or amount. */
export function formatTotals(r) {
  const o = r.overDelivery;
  const h = r.halfSave;
  const codes = Object.keys(h.byCode)
    .sort()
    .map((k) => `${k} ${h.byCode[k]}`)
    .join(", ");
  return [
    HEADER,
    `Read 1, over-delivery: ${o.lines} live line(s) on ${o.orders} DELIVERED order(s) in ${o.tenants} business(es) have deliveredQty above qty.`,
    `  (information only, any order status: ${o.allStatusLines} line(s) on ${o.allStatusOrders} order(s))`,
    `  GATE PR-3p (the min() predicate): ${o.lines === 0 ? "ZERO -> it may merge" : "NOT ZERO -> owner box 2, the file lists the order ids first"}`,
    `Read 2, half-save footprint: ${h.candidates} order(s) have a live invoice changed after the order's last revision; ${h.judged} judged by the finder.`,
    `  finding codes among them: ${codes || "none"}`,
    `  kept (COUNTER_DRIFT or OVER_BILLED): ${h.kept} order(s) in ${h.perTenant.length} business(es); DELIVERED_UNBILLED alone (does not gate): ${h.deliveredUnbilledOnly}` +
      (h.noTenant ? `; skipped, no business on the order: ${h.noTenant}` : ""),
    `  GATE PR-2: ${h.kept === 0 ? "none kept -> nothing to review first" : "the lead reads the kept list in the file before PR-2 deploys"}`,
    "Ids are in the report file only; nothing was written to the database.",
  ];
}

/** The per-tenant file body: ids only, never a name. */
export function fileBody(r, at = new Date()) {
  return {
    runAt: at.toISOString(),
    note: "ids only; never paste these into the repo or the board",
    overDelivery: r.overDelivery,
    halfSave: r.halfSave,
  };
}

export const reportFilePath = (at = new Date()) =>
  join(REPO_ROOT, "local-assets", "reports", `p5-gates-${at.toISOString().slice(0, 10)}.json`);

// ---- self-test ------------------------------------------------------------------------------------------------

export async function selfTest() {
  const eq = (got, want, what) => {
    if (JSON.stringify(got) !== JSON.stringify(want))
      throw new Error(`self-test: ${what}: got ${JSON.stringify(got)}`);
  };
  eq(checkArgs([]).ok, true, "no arguments");
  eq(checkArgs(["--self-test"]).selfTest, true, "self-test");
  eq(checkArgs(["--target-host=a"]).targetHost, "a", "a target host");
  eq(checkArgs(["--target-host=a", "--target-host=b"]).ok, false, "two hosts");
  eq(checkArgs(["--write"]).ok, false, "a write flag is refused");
  eq(checkArgs(["--tenant=x"]).ok, false, "an unknown flag is refused");
  eq(checkArgs(["--apply"]).ok, false, "apply is refused");
  eq(guardTarget(null, { host: "localhost" }).ok, true, "loopback needs no flag");
  eq(guardTarget(null, { host: "db.example.test" }).code, 64, "remote without a flag");
  eq(guardTarget("x", { host: "db.example.test" }).code, 65, "remote with the wrong host");
  eq(guardTarget("db.example.test", { host: "db.example.test" }).ok, true, "remote named");
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const text = formatTotals({
    overDelivery: {
      lines: 2,
      orders: 1,
      tenants: 1,
      allStatusLines: 3,
      allStatusOrders: 2,
      perTenant: [{ tenantId: id, lines: 2, orders: 1, orderIds: [id] }],
    },
    halfSave: {
      candidates: 4,
      judged: 4,
      noTenant: 0,
      kept: 1,
      byCode: { COUNTER_DRIFT: 1 },
      deliveredUnbilledOnly: 1,
      perTenant: [{ tenantId: id, orders: [{ orderId: id, reasons: ["COUNTER_DRIFT"] }] }],
    },
  }).join("\n");
  if (UUID.test(text)) throw new Error("self-test: the totals text carries a UUID");
  eq(text.includes("NOT ZERO"), true, "a non-zero gate says so");
  eq(text.startsWith(HEADER), true, "the header leads the output");
  const zero = formatTotals({
    overDelivery: {
      lines: 0,
      orders: 0,
      tenants: 0,
      allStatusLines: 0,
      allStatusOrders: 0,
      perTenant: [],
    },
    halfSave: {
      candidates: 0,
      judged: 0,
      noTenant: 0,
      kept: 0,
      byCode: {},
      deliveredUnbilledOnly: 0,
      perTenant: [],
    },
  }).join("\n");
  eq(zero.includes("ZERO -> it may merge"), true, "a zero gate says so");
  return "self-test ok";
}

// ---- main -----------------------------------------------------------------------------------------------------

async function main() {
  const args = checkArgs(process.argv.slice(2));
  if (!args.ok) {
    console.error(`${NAME}: ${args.message}`);
    process.exit(2);
  }
  if (args.selfTest) {
    console.log(await selfTest());
    return;
  }
  console.error(`${NAME}: ${HEADER}`);
  const url = process.env.REPORT_DATABASE_URL ?? resolveReportDbUrl(NAME);
  if (!url) process.exit(2);
  const target = targetOf(url);
  console.error(`${NAME}: DB host ${target.host} · database ${target.database}`);
  const guard = guardTarget(args.targetHost, target);
  if (!guard.ok) {
    console.error(`${NAME}: ${guard.message}`);
    process.exit(guard.code);
  }
  const built = join(HERE, "..", "dist", "invoices", "out-of-step-finder.js");
  if (!existsSync(built))
    throw new Error(
      "build first: npm run build -w packages/pricing -w apps/api (dist/invoices/out-of-step-finder.js is missing)",
    );
  const { findOutOfStepOrders } = require(built);
  if (typeof findOutOfStepOrders !== "function")
    throw new Error("findOutOfStepOrders is not exported from dist: build the branch that has it");
  const { Pool } = require("pg");
  const { PrismaClient } = require("@prisma/client");
  const { PrismaPg } = require("@prisma/adapter-pg");
  const pool = new Pool({ connectionString: url, options: "-c default_transaction_read_only=on" });
  // a pooler can drop the startup option: set it on every new connection too, before any query runs
  pool.on("connect", (c) => {
    c.query("SET default_transaction_read_only = on").catch(() => {});
  });
  const db = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const result = await runReadOnly(pool, db, async (tx) => ({
      overDelivery: await readOverDelivery(tx),
      halfSave: await readHalfSave(tx, findOutOfStepOrders),
    }));
    const at = new Date();
    const file = reportFilePath(at);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(fileBody(result, at), null, 2)}\n`);
    for (const line of formatTotals(result)) console.log(line);
    console.log(`report file (ids): local-assets/reports/${file.split(/[\\/]/).pop()}`);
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
