/**
 * READ-ONLY, totals-only count for W-2599: how many past months two approved report fixes would restate.
 *
 * money_received (W-2567, ruling 6): a credit made from a payment counts at its first amount on the day that payment
 * came in (`settledAt ?? paidAt`, UTC month as cash flow windows it), only while the payment stands (the app's own
 * read: PAID or MISAPPLIED, the whole group) and the credit is not reversed; a later use of it stops counting.
 * Plain deposits are unchanged. Credits with no payment link cannot be corrected, so they are counted apart: door
 * credits (RUN:), and "likely" old office overpayments (saved without the link before 2026-10-23, 49885435a7: the same
 * customer has a standing payment with the same method and paidAt = receivedAt).
 *
 * returned_cost (W-2565): goods on a live credit memo that the stock ledger shows back on the shelf (the return's
 * RET-<id8> movements), less never-billed pieces, costed as the profit report charged the sale line
 * (qty x cost on the issue date), in the month the credit memo nets revenue (its createdAt, tenant zone).
 *
 * Finished months only (the business's time zone; a UTC money month must also have ended). No id, slug, name or
 * number is selected. Amounts are class totals, "withheld" under 3 businesses, each figure by its own businesses.
 *
 *   railway run --service postgres node apps/api/scripts/report-w2599-restated-months.mjs
 *   optional: --timeout-s=<1-1800, default 120>
 *
 * Exit 0 ok, 1 failure, 2 bad argument or not read-only. See scripts/lib/count-report.mjs for the safety rules.
 */
import { fileURLToPath } from "node:url";
import { runReportMain, tenantClassSql } from "./lib/count-report.mjs";

const NAME = "report-w2599";

/** Each business's time zone (UTC when unset or unknown) and its current month: only earlier months are finished. */
const ZONES = `zones AS (
  SELECT t.id AS tenant, COALESCE(z.name, 'UTC') AS zone, to_char(now() AT TIME ZONE COALESCE(z.name, 'UTC'), 'YYYY-MM') AS now_month
  FROM "Tenant" t
  LEFT JOIN "TenantConfig" tc ON tc."tenantId" = t.id
  LEFT JOIN pg_timezone_names z ON lower(z.name) = lower(tc.timezone)
)`;

/** A payment that stands, by the app's own spendable-credit read: PAID or MISAPPLIED, and so is its whole group. */
const stands = (p) => `${p}.method::text NOT IN ('CREDIT_NOTE', 'ADVANCE')
    AND (${p}.status::text = 'PAID' OR (${p}.status::text = 'VOID' AND ${p}."voidReason" IS NOT DISTINCT FROM 'MISAPPLIED'))
    AND NOT EXISTS (
      SELECT 1 FROM "InvoicePayment" g
      WHERE g."paymentGroupId" = ${p}."paymentGroupId" AND g.status::text <> 'PAID'
        AND NOT (g.status::text = 'VOID' AND g."voidReason" IS NOT DISTINCT FROM 'MISAPPLIED'))`;

/** A figure that 1 or 2 businesses make up is one they could be read out of. */
const figure = (businesses, value) =>
  `CASE WHEN ${businesses} BETWEEN 1 AND 2 THEN to_json('withheld'::text) ELSE to_json(COALESCE(${value}, 0)) END`;

/** Both reports end the same way: `months` rows summed per class, one row for each class. */
const byClass = (totals, columns) => `,
totals AS (
  SELECT ${tenantClassSql("t.slug")} AS tenant_class, ${totals}
  FROM months x JOIN "Tenant" t ON t.id = x.tenant GROUP BY 1
)
SELECT c.tenant_class, COALESCE(s.businesses, 0) AS businesses, COALESCE(s.business_months, 0) AS business_months,
  ${columns}
FROM (VALUES ('test'), ('other')) c(tenant_class)
LEFT JOIN totals s USING (tenant_class)
ORDER BY c.tenant_class;
`;

export const MONEY_RECEIVED_SQL = `-- W-2599 money received. SELECT only.
WITH ${ZONES},
events AS (
  SELECT a."tenantId" AS tenant, COALESCE(p."settledAt", p."paidAt") AS day, a.amount AS delta,
    NULL::numeric AS likely, NULL::int AS door
  FROM "AdvancePayment" a
  JOIN "InvoicePayment" p ON p.id = a."sourcePaymentId" AND p."tenantId" = a."tenantId"
  WHERE COALESCE(a.reference, '') NOT LIKE '%:REVERSED' AND ${stands("p")}
  UNION ALL
  SELECT u."tenantId", COALESCE(u."settledAt", u."paidAt"), -u.amount, NULL, NULL
  FROM "InvoicePayment" u JOIN "AdvancePayment" a ON a.id = u."advancePaymentId"
  WHERE u.status::text = 'PAID' AND u.method::text = 'ADVANCE' AND a."sourcePaymentId" IS NOT NULL
  UNION ALL
  SELECT a."tenantId", a."receivedAt", NULL,
    CASE WHEN a.reference LIKE 'RUN:%' THEN NULL ELSE a.amount END,
    CASE WHEN a.reference LIKE 'RUN:%' THEN 1 END
  FROM "AdvancePayment" a
  WHERE a."sourcePaymentId" IS NULL AND COALESCE(a.reference, '') NOT LIKE '%:REVERSED'
    AND (a.reference LIKE 'RUN:%' OR (a."legacyDocumentId" IS NULL AND EXISTS (
      SELECT 1 FROM "InvoicePayment" p JOIN "Invoice" i ON i.id = p."invoiceId"
      WHERE p."tenantId" = a."tenantId" AND i."customerId" = a."customerId" AND p.method = a.method
        AND p."paidAt" = a."receivedAt" AND ${stands("p")})))
),
months AS (
  SELECT e.tenant, to_char(e.day, 'YYYY-MM') AS month, COALESCE(sum(e.delta), 0) AS d,
    sum(e.likely) AS likely, count(e.likely) AS likely_n, count(e.door) AS door
  FROM events e JOIN zones z ON z.tenant = e.tenant
  -- money months are UTC, so one is finished only when it has also ended in UTC
  WHERE to_char(e.day, 'YYYY-MM') < LEAST(z.now_month, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM'))
  GROUP BY 1, 2
)${byClass(
  `count(DISTINCT tenant) FILTER (WHERE d <> 0) AS businesses, count(*) FILTER (WHERE d <> 0) AS business_months,
    count(DISTINCT tenant) FILTER (WHERE d > 0) AS up_businesses, sum(d) FILTER (WHERE d > 0) AS added,
    count(DISTINCT tenant) FILTER (WHERE d < 0) AS down_businesses, -sum(d) FILTER (WHERE d < 0) AS taken_away,
    count(DISTINCT tenant) FILTER (WHERE likely_n > 0) AS likely_businesses, sum(likely_n) AS likely_credits,
    count(*) FILTER (WHERE likely_n > 0) AS likely_months, sum(likely) AS likely_amount, sum(door) AS door`,
  `COALESCE(s.door, 0) AS door_credits_without_payment_link,
  CASE WHEN COALESCE(s.businesses, 0) < 3 THEN to_json('withheld'::text) ELSE json_build_object(
    'added', ${figure("s.up_businesses", "s.added")},
    'taken_away', ${figure("s.down_businesses", "s.taken_away")}) END AS amounts,
  json_build_object('businesses', COALESCE(s.likely_businesses, 0), 'credits', COALESCE(s.likely_credits, 0),
    'business_months', COALESCE(s.likely_months, 0), 'amount', CASE WHEN COALESCE(s.likely_businesses, 0) < 3
      THEN to_json('withheld'::text) ELSE to_json(s.likely_amount) END) AS likely_no_link`,
)}`;

export const RETURNED_COST_SQL = `-- W-2599 returned cost. SELECT only.
WITH ${ZONES},
ret AS (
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
  SELECT s.tenant, s.memo_at, s.id, s."productId", s.pieces * s.billed_share AS back, l.*,
    -- pieces already given back from the same sale lines, so several returns never remove more than was charged
    sum(s.pieces * s.billed_share) OVER (PARTITION BY s.tenant, l.ids ORDER BY s.memo_at, s.id, s."productId") AS so_far
  FROM shelf s
  CROSS JOIN LATERAL (
    SELECT sum(ii.qty * uc.c) AS cost, sum(pc.n) AS line_pieces, array_agg(ii.id ORDER BY ii.id) AS ids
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
  SELECT q.tenant, to_char((q.memo_at AT TIME ZONE 'UTC') AT TIME ZONE z.zone, 'YYYY-MM') AS month,
    COALESCE(round(sum(q.cost * (LEAST(q.so_far, q.line_pieces) - LEAST(q.so_far - q.back, q.line_pieces))
      / NULLIF(q.line_pieces, 0)), 2), 0) AS d,
    count(*) FILTER (WHERE COALESCE(q.cost, 0) = 0 OR q.back = 0) AS without_cost
  FROM lines q JOIN zones z ON z.tenant = q.tenant
  WHERE to_char((q.memo_at AT TIME ZONE 'UTC') AT TIME ZONE z.zone, 'YYYY-MM') < z.now_month
  GROUP BY 1, 2
)${byClass(
  `count(DISTINCT tenant) FILTER (WHERE d > 0) AS businesses, count(*) FILTER (WHERE d > 0) AS business_months,
    sum(d) AS removed, sum(without_cost) AS without_cost`,
  `COALESCE(s.without_cost, 0) AS lines_without_cost,
  CASE WHEN COALESCE(s.businesses, 0) < 3 THEN to_json('withheld'::text)
    ELSE json_build_object('cost_removed', s.removed) END AS amounts`,
)}`;

// Last in the output, so the numbers never travel without them. It takes $1 and $2 like every report query.
export const NOTES_SQL = `SELECT note FROM unnest(ARRAY[
  'Net changes per business per month, finished months only. If fewer than 3 businesses are affected, the amounts are not shown.',
  'Some older overpayments have no link to their payment. They are counted apart and can''t be corrected, so the money received change is a minimum.',
  'Returned cost is an estimate, placed in the month of the credit memo, for goods that went back on the shelf on a credit memo. It reads low for full-box returns before 22 September.'
]) note WHERE $1::text[] IS NOT NULL AND $2::text IS NOT NULL;
`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runReportMain(
    NAME,
    { money_received: MONEY_RECEIVED_SQL, returned_cost: RETURNED_COST_SQL, notes: NOTES_SQL },
    process.argv.slice(2),
  ).then(
    (c) => process.exit(c),
    (e) => {
      console.error(e.message);
      process.exit(1);
    },
  );
}
