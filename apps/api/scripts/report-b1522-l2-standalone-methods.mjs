/**
 * READ-ONLY, counts-only report: B1522 L2 count. How many InvoicePayment rows carry method CREDIT_NOTE or ADVANCE with
 * neither creditNoteId nor advancePaymentId set (a standalone method row with no source document), not VOID.
 * Two buckets: created before 2026-12-02 (UTC), and created on 2026-12-02 (UTC, the fix day, #4888). Per method and per
 * tenant class (test = an approved test tenant, other = any other tenant, no_tenant = neither the payment nor its
 * invoice names one). The tenant is COALESCE(payment.tenantId, invoice.tenantId).
 *
 * The SQL selects no amount, id, slug, tenant id or invoice number: counts only.
 *
 *   railway run --service postgres node apps/api/scripts/report-b1522-l2-standalone-methods.mjs
 *   optional: --timeout-s=<1-1800, default 120>
 *
 * Exit 0 ok, 1 failure, 2 bad argument or not read-only. See scripts/lib/count-report.mjs for the safety rules.
 */
import { fileURLToPath } from "node:url";
import { runReportMain, tenantClassSql } from "./lib/count-report.mjs";

const NAME = "report-b1522-l2";

export const B1522_L2_SQL = `-- B1522 L2 count. SELECT only. Counts only: no id, amount, slug, tenant id or invoice number.
SELECT
  CASE WHEN p."createdAt" < TIMESTAMPTZ '2026-12-02T00:00:00Z' THEN 'before_2026-12-02' ELSE 'on_2026-12-02' END AS bucket,
  p.method::text AS method,
  ${tenantClassSql("t.slug")} AS tenant_class,
  count(*) AS payments
FROM "InvoicePayment" p
JOIN "Invoice" i ON i.id = p."invoiceId"
LEFT JOIN "Tenant" t ON t.id = COALESCE(p."tenantId", i."tenantId")
WHERE p.method::text IN ('CREDIT_NOTE', 'ADVANCE')
  AND p."creditNoteId" IS NULL
  AND p."advancePaymentId" IS NULL
  AND p.status::text <> 'VOID'
  AND p."createdAt" < TIMESTAMPTZ '2026-12-03T00:00:00Z'
GROUP BY bucket, method, tenant_class
ORDER BY bucket, method, tenant_class;
`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runReportMain(NAME, { b1522_l2: B1522_L2_SQL }, process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error(e.message);
      process.exit(1);
    },
  );
}
