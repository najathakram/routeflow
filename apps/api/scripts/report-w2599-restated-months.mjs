/**
 * READ-ONLY, totals-only count for W-2599: how many past months two approved report fixes would restate.
 *
 * money_received (W-2567, ruling 6): a credit made from a payment counts at its first amount on the day that payment
 * came in (`settledAt ?? paidAt`, UTC month as cash flow windows it), only while the payment stands (the app's own
 * read: PAID or MISAPPLIED, the whole group) and the credit is not reversed; a later use of it stops counting.
 * Plain deposits (no source payment) are unchanged. Door credits with no payment link cannot be placed: counted apart.
 *
 * returned_cost (W-2565): goods on a live credit memo that the stock ledger shows back on the shelf (the return's
 * RET-<id8> movements), less never-billed pieces, costed as the profit report charged the sale line
 * (qty x cost on the issue date), in the month the credit memo nets revenue (its createdAt, tenant zone).
 *
 * No id, slug, name or number is selected. Amounts are class totals, "withheld" under 3 businesses.
 *
 *   railway run --service postgres node apps/api/scripts/report-w2599-restated-months.mjs
 *   optional: --timeout-s=<1-1800, default 120>
 *
 * Exit 0 ok, 1 failure, 2 bad argument or not read-only. See scripts/lib/count-report.mjs for the safety rules.
 */
import { fileURLToPath } from "node:url";
import { runReportMain, tenantClassSql } from "./lib/count-report.mjs";

const NAME = "report-w2599";

/** Both reports end the same way: one row per class, amounts only when 3 or more businesses are affected. */
const byClass = (totals, extraName, extra, amounts) => `,
months_c AS (
  SELECT ${tenantClassSql("t.slug")} AS tenant_class, x.* FROM months x JOIN "Tenant" t ON t.id = x.tenant
),
totals AS (
  SELECT tenant_class, count(DISTINCT tenant) AS businesses, count(*) AS business_months, ${totals}
  FROM months_c GROUP BY tenant_class
),
extra AS (
  SELECT ${tenantClassSql("t.slug")} AS tenant_class, count(*) AS n
  FROM (${extra}) e JOIN "Tenant" t ON t.id = e.tenant GROUP BY 1
)
SELECT c.tenant_class, COALESCE(s.businesses, 0) AS businesses, COALESCE(s.business_months, 0) AS business_months,
  COALESCE(e.n, 0) AS ${extraName},
  CASE WHEN COALESCE(s.businesses, 0) < 3 THEN to_json('withheld'::text) ELSE json_build_object(${amounts}) END AS amounts
FROM (VALUES ('test'), ('other')) c(tenant_class)
LEFT JOIN totals s USING (tenant_class) LEFT JOIN extra e USING (tenant_class)
ORDER BY c.tenant_class;
`;

export const MONEY_RECEIVED_SQL = `-- W-2599 money received. SELECT only.
WITH events AS (
  SELECT a."tenantId" AS tenant, COALESCE(p."settledAt", p."paidAt") AS day, a.amount AS delta
  FROM "AdvancePayment" a
  JOIN "InvoicePayment" p ON p.id = a."sourcePaymentId" AND p."tenantId" = a."tenantId"
  WHERE COALESCE(a.reference, '') NOT LIKE '%:REVERSED'
    AND p.method::text NOT IN ('CREDIT_NOTE', 'ADVANCE')
    AND (p.status::text = 'PAID' OR (p.status::text = 'VOID' AND p."voidReason" IS NOT DISTINCT FROM 'MISAPPLIED'))
    AND NOT EXISTS (
      SELECT 1 FROM "InvoicePayment" g
      WHERE g."paymentGroupId" = p."paymentGroupId" AND g.status::text <> 'PAID'
        AND NOT (g.status::text = 'VOID' AND g."voidReason" IS NOT DISTINCT FROM 'MISAPPLIED'))
  UNION ALL
  SELECT u."tenantId", COALESCE(u."settledAt", u."paidAt"), -u.amount
  FROM "InvoicePayment" u JOIN "AdvancePayment" a ON a.id = u."advancePaymentId"
  WHERE u.status::text = 'PAID' AND u.method::text = 'ADVANCE' AND a."sourcePaymentId" IS NOT NULL
),
months AS (
  SELECT tenant, to_char(day, 'YYYY-MM') AS month, sum(delta) AS d FROM events GROUP BY 1, 2 HAVING sum(delta) <> 0
)${byClass(
  `COALESCE(sum(d) FILTER (WHERE d > 0), 0) AS added, COALESCE(-sum(d) FILTER (WHERE d < 0), 0) AS taken_away, max(abs(d)) AS largest`,
  "door_credits_without_payment_link",
  `SELECT "tenantId" AS tenant FROM "AdvancePayment"
   WHERE "sourcePaymentId" IS NULL AND reference LIKE 'RUN:%' AND reference NOT LIKE '%:REVERSED'`,
  `'added', s.added, 'taken_away', s.taken_away, 'largest_business_month_change', s.largest`,
)}`;

export const RETURNED_COST_SQL = `-- W-2599 returned cost. SELECT only.
WITH ret AS (
  SELECT r.id, r."tenantId" AS tenant, ri."productId", cn."createdAt" AS memo_at,
    sum(ri.qty - COALESCE(ri."neverBilledQty", 0)) / NULLIF(sum(ri.qty), 0) AS billed_share,
    array_remove(array_agg(ri."sourceInvoiceItemId"), NULL) AS pinned,
    array_agg(COALESCE(ri."sourceOrderId", r."orderId")) AS sale_orders
  FROM "Return" r
  JOIN "CreditNote" cn ON cn.id = r."creditNoteId" AND cn."tenantId" = r."tenantId" AND cn.status::text <> 'VOID'
  JOIN "ReturnItem" ri ON ri."returnId" = r.id AND ri.restock
  WHERE r.status::text NOT IN ('REJECTED', 'CANCELLED')
  GROUP BY r.id, r."tenantId", ri."productId", cn."createdAt"
),
shelf AS (
  SELECT ret.*, (
    SELECT sum(m.quantity) FROM "StockMovement" m
    WHERE m."tenantId" = ret.tenant AND m.reference = 'RET-' || left(ret.id, 8)
      AND m."productId" = ret."productId" AND m.type::text = 'RETURN') AS pieces
  FROM ret
),
lines AS (
  SELECT s.tenant, s.memo_at, l.cost * LEAST(s.pieces * s.billed_share, l.line_pieces) / NULLIF(l.line_pieces, 0) AS removed
  FROM shelf s
  CROSS JOIN LATERAL (
    SELECT sum(ii.qty * uc.c) AS cost, sum(pc.n) AS line_pieces
    FROM "InvoiceItem" ii
    JOIN "Invoice" i ON i.id = ii."invoiceId"
    JOIN "Product" p ON p.id = ii."productId"
    -- the line in pieces (the toPieces rule): only an unsplit, unit-less boxed line is in boxes
    CROSS JOIN LATERAL (SELECT ii.qty * CASE WHEN btrim(COALESCE(ii."unitLabel", '')) = '' AND ii.boxes IS NULL
      AND ii.pieces IS NULL THEN GREATEST(COALESCE(ii."unitsPerBox", p."unitsPerBox", 1), 1) ELSE 1 END AS n) pc
    -- the profit report's unit cost (resolveUnitCost)
    CROSS JOIN LATERAL (SELECT COALESCE(
      (SELECT m."avgCostAfter" FROM "StockMovement" m
       -- IS NOT DISTINCT FROM: not indexable on purpose, so the plan reads by product, not by the whole tenant
       WHERE m."productId" = p.id AND m."tenantId" IS NOT DISTINCT FROM s.tenant AND m."avgCostAfter" IS NOT NULL
         AND m."effectiveAt" <= i."issueDate"
       ORDER BY m."effectiveAt" DESC, m."createdAt" DESC, m.id DESC LIMIT 1),
      CASE WHEN p."costingMethod"::text = 'STANDARD' THEN p."standardCost" END, p."averageCost", 0) AS c) uc
    WHERE i."tenantId" = s.tenant AND i.status::text NOT IN ('DRAFT', 'VOID') AND i."legacyDocumentId" IS NULL
      AND ii."productId" = s."productId"
      -- the pinned sale lines; when none is left (edited away) or none was stored, the sale order's lines
      AND ii.id = ANY (CASE
        WHEN EXISTS (SELECT 1 FROM "InvoiceItem" x WHERE x.id = ANY (s.pinned)) THEN s.pinned
        ELSE ARRAY(SELECT x.id FROM "Invoice" y JOIN "InvoiceItem" x ON x."invoiceId" = y.id
                   WHERE y."orderId" = ANY (s.sale_orders)) END)
  ) l
  WHERE s.pieces > 0
),
months AS (
  SELECT q.tenant, to_char((q.memo_at AT TIME ZONE 'UTC') AT TIME ZONE COALESCE(z.name, 'UTC'), 'YYYY-MM') AS month,
    round(sum(q.removed), 2) AS d
  FROM lines q
  LEFT JOIN "TenantConfig" tc ON tc."tenantId" = q.tenant
  LEFT JOIN pg_timezone_names z ON lower(z.name) = lower(tc.timezone)
  GROUP BY 1, 2 HAVING round(sum(q.removed), 2) > 0
)${byClass(
  `sum(d) AS removed`,
  "lines_without_cost",
  `SELECT tenant FROM lines WHERE removed IS NULL OR removed <= 0`,
  `'cost_removed', s.removed`,
)}`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runReportMain(
    NAME,
    { money_received: MONEY_RECEIVED_SQL, returned_cost: RETURNED_COST_SQL },
    process.argv.slice(2),
  ).then(
    (c) => process.exit(c),
    (e) => {
      console.error(e.message);
      process.exit(1);
    },
  );
}
