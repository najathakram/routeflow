/**
 * READ-ONLY census for B1607: how many WRITTEN_OFF invoices have a bad-debt ledger that no longer equals what they owe?
 *
 * The write-off ledger's rule (invoice-write-off.ts `appendWriteOffEvent`, SA-1050 rule 2): while an invoice is
 * WRITTEN_OFF, Σ InvoiceWriteOffEvent.amount = confirmedBalance(total, payments). Before the B1607 fix, a post-delivery
 * order edit routed in place by the order's status or the carrier (an added line, or an undelivered line on a
 * PARTIALLY_DELIVERED order) restated a WRITTEN_OFF invoice's lines and total and kept its status, so the two drifted.
 * This report counts the invoices where they differ today. It changes nothing; any repair is the owner's decision.
 *
 * THE ARITHMETIC (the TS rule `confirmedBalance`, invoice-balance-classify.ts): owes = max(0, roundMoney(total - Σ PAID
 * payment amounts)); ledger = roundMoney(Σ event amounts). An invoice DRIFTS when ledger != owes. Drifting invoices are
 * split by direction (`ledgerOver`: the ledger books more bad debt than is owed; `ledgerUnder`: less) and by whether the
 * invoice has any ledger event at all (`noEvents`: a legacy or imported write-off from before the ledger, not B1607's
 * shape, reported apart so it is not mistaken for one). Drift is any ledger != owes, whatever moved it (a payment recorded
 * on a written-off invoice drifts too), so a count is a list of invoices to look at, not proof that each is B1607's.
 *
 * NEVER RUN FROM AN IMPLEMENTATION SESSION. It runs against production only with the owner's yes:
 *
 *   railway run --service postgres node apps/api/scripts/report-b1607-written-off-ledger-drift.mjs [--json]
 *   node apps/api/scripts/report-b1607-written-off-ledger-drift.mjs --self-test      (no database)
 *
 * Output is COUNTS ONLY, grouped by tenant id: no tenant name or slug, no invoice, order or customer id, and no money
 * figure of any kind. Approved test tenants (scripts/lib/test-tenants.cjs `isTestTenant`) are counted in a separate
 * `test` block and never listed by id.
 *
 * SAFETY: `default_transaction_read_only = on` before any other query; `statement_timeout` and `lock_timeout` cap every
 * query; a keyset cursor by id reads 500 invoices per page; the connection is closed in `finally`; only SELECT
 * statements appear below.
 */
import { createRequire } from "module";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";
const require = createRequire(import.meta.url);
const { isTestTenant } = require("../../../scripts/lib/test-tenants.cjs");
const { roundMoney, CONFIRMED_STATUS } = require("@routeflow/pricing");

const NAME = "report-b1607-written-off-ledger-drift";
const PAGE = 500;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * One page of WRITTEN_OFF invoices with their confirmed payments and ledger sums, summed in SQL (exact DECIMAL).
 * `slug` is read ONLY to tell a test tenant from a live one; it is never printed.
 */
export const PAGE_SQL = `SELECT i.id, i."tenantId", t.slug, i.total::text AS total,
       COALESCE((SELECT SUM(p.amount) FROM "InvoicePayment" p
                  WHERE p."invoiceId" = i.id AND p.status::text = $2::text), 0)::text AS paid,
       COALESCE((SELECT SUM(e.amount) FROM "InvoiceWriteOffEvent" e WHERE e."invoiceId" = i.id), 0)::text AS ledger,
       (SELECT COUNT(*) FROM "InvoiceWriteOffEvent" e WHERE e."invoiceId" = i.id)::int AS events
  FROM "Invoice" i
  LEFT JOIN "Tenant" t ON t.id = i."tenantId"
 WHERE i.status = 'WRITTEN_OFF'
   AND i.id > $1::text
 ORDER BY i.id
 LIMIT ${PAGE}`;

/** One invoice: { total, paid, ledger, events } → { drift, direction: "over" | "under" | null, noEvents }. */
export function classify(row) {
  const owes = Math.max(0, roundMoney(num(row.total) - roundMoney(num(row.paid))));
  const ledger = roundMoney(num(row.ledger));
  const drift = ledger !== owes;
  return {
    drift,
    direction: drift ? (ledger > owes ? "over" : "under") : null,
    noEvents: num(row.events) === 0,
  };
}

const emptyCounts = () => ({
  writtenOff: 0,
  drift: 0,
  ledgerOver: 0,
  ledgerUnder: 0,
  noEvents: 0,
  noEventsDrift: 0,
});

export function newAccumulator() {
  return { live: new Map(), test: emptyCounts(), noTenant: emptyCounts() };
}

function bump(c, k) {
  c.writtenOff += 1;
  if (k.noEvents) c.noEvents += 1;
  if (!k.drift) return;
  if (k.noEvents) {
    c.noEventsDrift += 1; // legacy / imported: kept apart from B1607's shape
    return;
  }
  c.drift += 1;
  if (k.direction === "over") c.ledgerOver += 1;
  else c.ledgerUnder += 1;
}

/** Pure paging step shared by main() and the self-test. */
export function foldPage(acc, rows) {
  for (const row of rows) {
    const k = classify(row);
    if (row.tenantId == null) bump(acc.noTenant, k);
    else if (isTestTenant(row.slug)) bump(acc.test, k);
    else {
      if (!acc.live.has(row.tenantId)) acc.live.set(row.tenantId, emptyCounts());
      bump(acc.live.get(row.tenantId), k);
    }
  }
  return acc;
}

export function summarize(acc) {
  const tenants = [...acc.live.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([tenantId, counts]) => ({ tenantId, ...counts }));
  const total = emptyCounts();
  for (const t of tenants) for (const key of Object.keys(total)) total[key] += t[key];
  return { live: { total, tenants }, test: acc.test, noTenant: acc.noTenant };
}

export function selfTest() {
  const rows = [
    { tenantId: "t-1", slug: "acme", total: "150.00", paid: "0", ledger: "150.00", events: 1 }, // holds
    { tenantId: "t-1", slug: "acme", total: "130.00", paid: "0", ledger: "150.00", events: 1 }, // B1607 (b): over
    { tenantId: "t-1", slug: "acme", total: "50.00", paid: "0", ledger: "40.00", events: 1 }, // B1607 (c): under
    { tenantId: "t-2", slug: "acme-2", total: "100.00", paid: "60.00", ledger: "40.00", events: 1 }, // part paid, holds
    { tenantId: "t-2", slug: "acme-2", total: "100.00", paid: "120.00", ledger: "0.00", events: 2 }, // overpaid: owes 0, holds
    { tenantId: "t-2", slug: "acme-2", total: "80.00", paid: "0", ledger: "0", events: 0 }, // legacy, no events
    { tenantId: "t-3", slug: "qa-b1607-x", total: "10.00", paid: "0", ledger: "20.00", events: 1 }, // test tenant
    { tenantId: null, slug: null, total: "10.00", paid: "0", ledger: "10.00", events: 1 }, // no tenant, holds
  ];
  const got = summarize(foldPage(newAccumulator(), rows));
  const want = {
    live: {
      total: {
        writtenOff: 6,
        drift: 2,
        ledgerOver: 1,
        ledgerUnder: 1,
        noEvents: 1,
        noEventsDrift: 1,
      },
      tenants: [
        {
          tenantId: "t-1",
          writtenOff: 3,
          drift: 2,
          ledgerOver: 1,
          ledgerUnder: 1,
          noEvents: 0,
          noEventsDrift: 0,
        },
        {
          tenantId: "t-2",
          writtenOff: 3,
          drift: 0,
          ledgerOver: 0,
          ledgerUnder: 0,
          noEvents: 1,
          noEventsDrift: 1,
        },
      ],
    },
    test: { writtenOff: 1, drift: 1, ledgerOver: 1, ledgerUnder: 0, noEvents: 0, noEventsDrift: 0 },
    noTenant: {
      writtenOff: 1,
      drift: 0,
      ledgerOver: 0,
      ledgerUnder: 0,
      noEvents: 0,
      noEventsDrift: 0,
    },
  };
  if (JSON.stringify(got) !== JSON.stringify(want))
    throw new Error(`self-test failed: ${JSON.stringify(got)}`);
  return "self-test ok";
}

function printCounts(label, c) {
  console.log(
    `${label}: writtenOff ${c.writtenOff}, drift ${c.drift} (ledgerOver ${c.ledgerOver}, ledgerUnder ${c.ledgerUnder}), ` +
      `noEvents ${c.noEvents} (of which drift ${c.noEventsDrift})`,
  );
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--self-test")) {
    console.log(selfTest());
    return;
  }
  const json = argv.includes("--json");
  const databaseUrl = resolveReportDbUrl(NAME);
  if (!databaseUrl) process.exit(2);

  const { Client } = require("pg");
  const client = new Client({ connectionString: databaseUrl });
  try {
    await client.connect();
    await client.query("SET default_transaction_read_only = on");
    await client.query("SET statement_timeout = '45s'");
    await client.query("SET lock_timeout = '5s'");

    const acc = newAccumulator();
    let cursor = "";
    for (;;) {
      const { rows } = await client.query(PAGE_SQL, [cursor, CONFIRMED_STATUS]);
      if (rows.length === 0) break;
      foldPage(acc, rows);
      cursor = rows[rows.length - 1].id;
      if (rows.length < PAGE) break;
    }
    const report = summarize(acc);
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      printCounts("live total", report.live.total);
      for (const t of report.live.tenants)
        if (t.drift + t.noEventsDrift > 0) printCounts(`tenant ${t.tenantId}`, t);
      printCounts("test tenants", report.test);
      printCounts("no tenant", report.noTenant);
    }
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Run only when invoked directly: importing this module (for `classify` / `selfTest`) must never start a report.
 * Paths are compared after realpath, case-insensitively on Windows (the report-b1043 pattern).
 */
export function isInvokedDirectly(entry = process.argv[1], self = fileURLToPath(import.meta.url)) {
  if (!entry) return false;
  const norm = (p) => {
    let r = p;
    try {
      r = realpathSync(p);
    } catch {
      // keep the path as given
    }
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  if (norm(entry) === norm(self)) return true;
  if (basename(entry).toLowerCase() === basename(self).toLowerCase()) {
    console.error(
      `${NAME}: warning: entry path ${entry} did not match ${self} exactly; running anyway.`,
    );
    return true;
  }
  return false;
}

if (isInvokedDirectly()) {
  main().catch((e) => {
    console.error(`${NAME}: ${e.message}`);
    process.exit(1);
  });
}
