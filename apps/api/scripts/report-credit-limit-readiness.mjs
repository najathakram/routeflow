/**
 * READ-ONLY, cross-tenant, COUNTS-ONLY credit-limit readiness report (W-1963 C0: "credit limit first").
 * The output never carries a tenant id, slug or name, a customer id or name, or an invoice id or number:
 * every query below returns only counts and a short bucket label, and `runReport` copies only those columns.
 *
 *   (a) `SystemConfig` rows for `credit_limit.enforce_new_orders` and `credit_limit.enforce_delivery`
 *       (read by orders/credit-limit-guard.ts): per key, absent (tenants with no row = tenants minus rows),
 *       "dark", "true" and "other" (every other stored value; never printed).
 *   (b) active `PolicyValue` rows for `credit.approvalThreshold` (policy-registry.ts; `value` is a JSON number
 *       or null; an active row is `supersededAt IS NULL`): count per distinct value.
 *   (c) `Customer.creditLimit` not null: customers, and distinct tenants that have any.
 *   (d) open invoices paid above their total. `Invoice` has no stored paid column, so "amount paid" is the sum
 *       of its `InvoicePayment.amount` rows with `status = 'PAID'` (DRAFT / VOID / PENDING rows are not money
 *       taken), compared with `Invoice.total` as a plain column comparison. Open = InvoiceStatus SENT, VIEWED,
 *       PARTIAL, OVERDUE (the OPEN_INVOICE_STATUS_VALUES set); DRAFT, PAID, VOID and WRITTEN_OFF are excluded.
 *
 * NEVER RUN FROM AN IMPLEMENTATION SESSION. The owner runs it:
 *
 *   railway run --service postgres node apps/api/scripts/report-credit-limit-readiness.mjs [--json]
 *
 * SAFETY: `default_transaction_read_only = on` is the first statement on the session, `statement_timeout` caps
 * every query, only SELECT appears below, the connection is closed in `finally`, and a missing database url
 * refuses (exit 2) before any connection. The redacted target goes to stderr, so `--json` stdout stays clean.
 */
import { createRequire } from "module";
import { pathToFileURL } from "node:url";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";

export const KEYS = Object.freeze([
  "credit_limit.enforce_new_orders",
  "credit_limit.enforce_delivery",
]);

/** SELECT only. Buckets and value labels are decided in SQL; runReport re-checks them before anything prints. */
export const QUERIES = Object.freeze({
  tenants: `SELECT count(*)::int AS n FROM "Tenant"`,
  systemConfig: `
  SELECT c.key AS key,
         CASE WHEN c.value = 'dark' THEN 'dark' WHEN c.value = 'true' THEN 'true' ELSE 'other' END AS bucket,
         count(*)::int AS n
    FROM "SystemConfig" c
   WHERE c.key IN ('credit_limit.enforce_new_orders', 'credit_limit.enforce_delivery')
   GROUP BY 1, 2`,
  approvalThreshold: `
  SELECT CASE WHEN jsonb_typeof(p.value::jsonb) = 'number' THEN (p.value::jsonb)::text
              WHEN jsonb_typeof(p.value::jsonb) = 'null' THEN 'null' ELSE 'other' END AS value,
         count(*)::int AS n
    FROM "PolicyValue" p
   WHERE p.key = 'credit.approvalThreshold' AND p."supersededAt" IS NULL
   GROUP BY 1`,
  customers: `
  SELECT count(*)::int AS customers, count(DISTINCT c."tenantId")::int AS tenants
    FROM "Customer" c WHERE c."creditLimit" IS NOT NULL`,
  // Open = SENT, VIEWED, PARTIAL, OVERDUE. Paid = the invoice's PAID payment rows summed (no stored paid column).
  invoices: `
  SELECT count(*)::int AS n FROM (
    SELECT i.id FROM "Invoice" i JOIN "InvoicePayment" p ON p."invoiceId" = i.id
     WHERE i.status::text IN ('SENT', 'VIEWED', 'PARTIAL', 'OVERDUE') AND p.status::text = 'PAID'
     GROUP BY i.id, i.total HAVING sum(p.amount) > i.total
  ) over_paid`,
});

const int = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const BUCKETS = ["absent", "dark", "true", "other"];
const NUMBER_LABEL = /^-?\d+(\.\d+)?$/;

/** Runs every query on the injected client (read-only session first) and returns the counts only. */
export async function runReport(client) {
  await client.query("SET default_transaction_read_only = on");
  await client.query("SET statement_timeout = '45s'");
  const rows = async (sql) => (await client.query(sql)).rows;

  const tenants = int((await rows(QUERIES.tenants))[0]?.n);
  const systemConfig = {};
  for (const key of KEYS) systemConfig[key] = { absent: 0, dark: 0, true: 0, other: 0 };
  for (const r of await rows(QUERIES.systemConfig)) {
    if (!KEYS.includes(r.key)) continue;
    const bucket = BUCKETS.includes(r.bucket) && r.bucket !== "absent" ? r.bucket : "other";
    systemConfig[r.key][bucket] += int(r.n);
  }
  for (const key of KEYS) {
    const b = systemConfig[key];
    b.absent = Math.max(0, tenants - b.dark - b.true - b.other);
  }

  const approvalThreshold = {};
  for (const r of await rows(QUERIES.approvalThreshold)) {
    const label =
      r.value === "null" || NUMBER_LABEL.test(String(r.value)) ? String(r.value) : "other";
    approvalThreshold[label] = (approvalThreshold[label] ?? 0) + int(r.n);
  }

  const cust = (await rows(QUERIES.customers))[0] ?? {};
  return {
    tenants,
    systemConfig,
    approvalThreshold,
    creditLimit: { customers: int(cust.customers), tenants: int(cust.tenants) },
    invoices: { overpaidOpen: int((await rows(QUERIES.invoices))[0]?.n) },
  };
}

/** The report as plain output lines: one per distinct stored value. */
export function formatReport(report) {
  const lines = [`tenants: ${report.tenants}`];
  for (const key of KEYS)
    for (const b of BUCKETS) lines.push(`${key}  ${b}: ${report.systemConfig[key][b]}`);
  for (const [value, n] of Object.entries(report.approvalThreshold))
    lines.push(`credit.approvalThreshold  ${value}: ${n}`);
  lines.push(`customers with a credit limit: ${report.creditLimit.customers}`);
  lines.push(`tenants with a credit limit: ${report.creditLimit.tenants}`);
  lines.push(`open invoices overpaid (paid above total): ${report.invoices.overpaidOpen}`);
  return lines;
}

async function main() {
  const json = process.argv.slice(2).includes("--json");
  // Fail closed BEFORE any connection (B768: the shared report url resolution; target logged to stderr).
  const databaseUrl = resolveReportDbUrl("report-credit-limit-readiness");
  if (!databaseUrl) {
    process.exitCode = 2;
    return;
  }
  const { Client } = createRequire(import.meta.url)("pg");
  const client = new Client({ connectionString: databaseUrl });
  try {
    await client.connect();
    const report = await runReport(client);
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log("=== CREDIT LIMIT READINESS (counts only; session was read-only) ===");
      for (const line of formatReport(report)) console.log(line);
    }
  } catch (e) {
    console.error("credit-limit readiness report failed:", e.message);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) await main();
