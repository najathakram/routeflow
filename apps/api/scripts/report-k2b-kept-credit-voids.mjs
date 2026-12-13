/**
 * READ-ONLY census for W-1503 K2b (owner box 3, 2026-12-10): receipts whose credit came from a payment that was later
 * voided. K2b makes that credit spendable when the only voided payments were stored as MISAPPLIED. Four counts:
 *
 *   noReason       unspent credit, a voided payment with no stored reason and no bounce: frozen today, stays frozen
 *   opens          unspent credit, frozen today, spendable after K2b
 *   opensUnproven  a receipt K2b treats as MISAPPLIED (spent or not) whose payment's LATEST void history row does not
 *                  show it was PAID when voided, or whose check never cleared. Its money may never have arrived.
 *                  K2b must not ship while this is above 0.
 *   opensUncleared part of `opensUnproven`: a MISAPPLIED check that was not CLEARED (K2b now refuses that with a 409)
 *
 * Reversed advances (reference ends `:REVERSED`) are skipped.
 *
 * It runs against production only with the owner's yes:
 *
 *   railway run --service postgres node apps/api/scripts/report-k2b-kept-credit-voids.mjs
 *
 * Output: the four counts per tenant id, approved test tenants in one `test` row. No name, slug, customer, payment or
 * money figure. `--tenant <id>` limits it to one tenant.
 *
 * SAFETY: the session is read-only before the one SELECT; statement and lock timeouts; closed in `finally`.
 */
import { createRequire } from "module";
import { resolveReportDbUrl } from "./lib/report-db-url.mjs";
const require = createRequire(import.meta.url);
const { isTestTenant } = require("../../../scripts/lib/test-tenants.cjs");
const { CONFIRMED_STATUS } = require("@routeflow/pricing");

const NAME = "report-k2b-kept-credit-voids";

/** A receipt is the payment an advance came from, or every payment of its group. `slug` only tells a test tenant apart. */
const SQL = `
WITH receipt AS (
  SELECT a.id, a."tenantId", a.balance > 0 AS "left",
         bool_or(p.status = 'VOID' AND p."voidReason" IS NULL AND p."checkStatus"::text IS DISTINCT FROM 'BOUNCED') AS no_reason,
         bool_or(p.status = 'VOID')
           AND bool_and(p.status::text = $1 OR (p.status = 'VOID' AND p."voidReason" = 'MISAPPLIED')) AS opens,
         bool_or(p.status = 'VOID' AND p."voidReason" = 'MISAPPLIED' AND p.method = 'CHECK'
                 AND p."checkStatus"::text IS DISTINCT FROM 'CLEARED') AS uncleared,
         bool_or(p.status = 'VOID' AND p."voidReason" = 'MISAPPLIED' AND NOT COALESCE((
           SELECT l.meta->>'reason' = 'MISAPPLIED' AND l.meta->'before'->>'status' = $1
             FROM "AuditLog" l
            WHERE l."entityType" = 'payment' AND l."entityId" = p.id AND l.action = 'payment.voided'
            ORDER BY l."createdAt" DESC LIMIT 1), false)) AS unproven
    FROM "AdvancePayment" a
    JOIN "InvoicePayment" s ON s.id = a."sourcePaymentId"
    JOIN "InvoicePayment" p
      ON p.id = s.id OR (p."paymentGroupId" = s."paymentGroupId" AND p."tenantId" = s."tenantId")
   WHERE COALESCE(a.reference, '') NOT LIKE '%:REVERSED' AND ($2::text IS NULL OR a."tenantId" = $2)
   GROUP BY a.id, a."tenantId", a.balance
)
SELECT r."tenantId", t.slug,
       count(*) FILTER (WHERE "left" AND no_reason)::int AS "noReason",
       count(*) FILTER (WHERE "left" AND opens)::int AS opens,
       count(*) FILTER (WHERE opens AND (unproven OR uncleared))::int AS "opensUnproven",
       count(*) FILTER (WHERE opens AND uncleared)::int AS "opensUncleared"
  FROM receipt r LEFT JOIN "Tenant" t ON t.id = r."tenantId"
 WHERE ("left" AND no_reason) OR opens
 GROUP BY 1, 2 ORDER BY 1`;

async function main() {
  const at = process.argv.indexOf("--tenant");
  const tenantId = at > 0 ? process.argv[at + 1] : null;
  if (at > 0 && !tenantId) throw new Error("--tenant needs an id");
  const connectionString = resolveReportDbUrl(NAME);
  if (!connectionString) process.exit(2);
  const { Client } = require("pg");
  const client = new Client({ connectionString });
  try {
    await client.connect();
    await client.query("SET default_transaction_read_only = on");
    await client.query("SET statement_timeout = '45s'");
    await client.query("SET lock_timeout = '5s'");
    const { rows } = await client.query(SQL, [CONFIRMED_STATUS, tenantId]);
    const zero = () => ({ noReason: 0, opens: 0, opensUnproven: 0, opensUncleared: 0 });
    const out = { live: zero(), test: zero(), tenants: [] };
    for (const { tenantId: id, slug, ...counts } of rows) {
      const test = isTestTenant(slug);
      for (const k of Object.keys(counts)) out[test ? "test" : "live"][k] += counts[k];
      if (!test) out.tenants.push({ tenantId: id, ...counts });
    }
    console.log(JSON.stringify(out, null, 2));
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((e) => {
  console.error(`${NAME}: ${e.message}`);
  process.exit(1);
});
