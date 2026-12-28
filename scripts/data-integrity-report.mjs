/**
 * data-integrity-report.mjs — READ-ONLY forensic integrity report.
 *
 * Runs a battery of SELECT/aggregate checks that detect the database footprints
 * of confirmed RouteFlow bugs (see local-assets/docs/routeflow-bug-register.html:
 * B11, B46, B53, B55, B56, B64, B66, B67, B71, B74, B81, B84 ...) plus general
 * corruption (tenant-scope drift, arithmetic drift, orphans, duplicates).
 *
 * SAFE TO RUN AGAINST PRODUCTION:
 *   • The session sets `default_transaction_read_only = on` BEFORE any check
 *     runs, so the server itself rejects any write that might slip in.
 *   • Every query is a SELECT/aggregate; a statement_timeout caps each one.
 *   • No customer names, addresses, emails, or product names are ever printed —
 *     only row IDs, counts, and amounts.
 *
 * Usage:
 *   railway run --service postgres node scripts/data-integrity-report.mjs
 *   node scripts/data-integrity-report.mjs                       # uses $DATABASE_URL
 *   node scripts/data-integrity-report.mjs --tenant <slug>      # single tenant
 *   node scripts/data-integrity-report.mjs --tenant test --assert-test-tenant  # local:validate gate
 *   node scripts/data-integrity-report.mjs --verbose            # list offending IDs
 *
 * Connection: DATABASE_URL from the environment; when run via `railway run
 * --service postgres` (which injects an internal-only DATABASE_URL) the public
 * TCP proxy URL is assembled from the injected POSTGRES_* / RAILWAY_TCP_PROXY_*
 * variables instead. Nothing is ever hardcoded and credentials are never printed.
 *
 * Exit code: 2 when the run fails or ANY check errors (ERR), 1 when a CRITICAL check returns
 * rows, 0 otherwise.
 *
 * VALIDATION STATUS (Fable adversarial review, Aug 29 2026) — these checks were
 * independently verified against the schema and the services they mirror:
 *   • Forensic check: recurring-duplicate-fire correctly detects B46's midnight re-fire pairs
 *   • Forensic checks: payments-vs-status contradictions mirror recomputeStatus exactly
 *   • Credit-note/advance wallet drift checks sound; dangling-pointer mechanism backwards
 *   • Billing-counter checks valid tripwires, but B84 double-void leaves no negative scar
 *   • Returns exceeding delivered qty — footprint check confirmed against ordered-basis validator
 *   • Tenant-scope drift check confirmed — nullable tenantId class has fired before
 *   • REFUTED: stock-vs-last-movement — the invariant is false by design (movements do not
 *     reconstruct currentStock), so it floods with false positives. B55/B64 are real but
 *     not detectable via that footprint. (Confirmed in prod: 315 rows = noise.)
 *   • B48 (F13): template-order-list-price-vs-tier is CURRENT-basis (tier/override as of now;
 *     promotion-based overcharges are unrecoverable) — read it beside
 *     order-list-price-vs-tier-any (positive control) and f13-gate-state (rows = closed gates).
 *
 */
import { createRequire } from "node:module";
import pg from "pg";

// W-1505: invoice payment sums count CONFIRMED payments only (F03: status PAID). A PENDING cheque
// or a DRAFT row is not collected money, so counting it hid short-paid PAID invoices and faked
// overpayments. Wallet / existence checks below keep "not VOID" on purpose (each says why).
// Loaded dynamically so a missing build is a failed run (exit 2), never exit 1, which means
// "critical rows found" (R-487).
let CONFIRMED_STATUS;
try {
  ({ CONFIRMED_STATUS } = await import("@routeflow/pricing"));
} catch (err) {
  console.error(
    "Cannot load @routeflow/pricing (build it: npm run build -w @routeflow/pricing): " +
      String(err?.message ?? err).split("\n")[0],
  );
  process.exit(2);
}
if (CONFIRMED_STATUS !== "PAID") {
  console.error(`Unexpected CONFIRMED_STATUS from @routeflow/pricing: ${CONFIRMED_STATUS}`);
  process.exit(2);
}

// ─── CLI ─────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const VERBOSE = argv.includes("--verbose");
const tenantIdx = argv.indexOf("--tenant");
const TENANT_SLUG = tenantIdx >= 0 ? argv[tenantIdx + 1] : null;
if (tenantIdx >= 0 && !TENANT_SLUG) {
  console.error("--tenant requires a slug argument");
  process.exit(2);
}
// W-1505: the local:validate gate pins the report to an approved test tenant. Refuses (exit 2) a run
// with no --tenant or a non-test slug BEFORE any connection, so the gate can never read a live tenant.
if (argv.includes("--assert-test-tenant")) {
  if (!TENANT_SLUG) {
    console.error("--assert-test-tenant requires --tenant <slug>");
    process.exit(2);
  }
  try {
    const { assertTestTenant } = createRequire(import.meta.url)("./lib/test-tenants.cjs");
    assertTestTenant(TENANT_SLUG, "data-integrity-report --assert-test-tenant");
  } catch (err) {
    console.error(String(err?.message ?? err));
    process.exit(2);
  }
}
const VERBOSE_ID_LIMIT = 50;

// ─── Connection resolution (mirrors apps/api/scripts/prod-readonly-audit.mjs) ─
function resolveUrl() {
  const direct = process.env.DATABASE_URL;
  if (direct && !direct.includes(".railway.internal")) return direct;
  const {
    POSTGRES_USER,
    POSTGRES_PASSWORD,
    POSTGRES_DB,
    RAILWAY_TCP_PROXY_DOMAIN,
    RAILWAY_TCP_PROXY_PORT,
  } = process.env;
  if (RAILWAY_TCP_PROXY_DOMAIN && POSTGRES_USER && POSTGRES_PASSWORD) {
    const db = POSTGRES_DB || "railway";
    const port = RAILWAY_TCP_PROXY_PORT || "5432";
    return `postgresql://${encodeURIComponent(POSTGRES_USER)}:${encodeURIComponent(
      POSTGRES_PASSWORD,
    )}@${RAILWAY_TCP_PROXY_DOMAIN}:${port}/${db}`;
  }
  return direct || null;
}

const url = resolveUrl();
if (!url) {
  console.error(
    "No usable connection string. Set DATABASE_URL, or run via:\n" +
      "  railway run --service postgres node scripts/data-integrity-report.mjs",
  );
  process.exit(2);
}

const client = new pg.Client({ connectionString: url });

/**
 * Check definition contract:
 *   name        short identifier printed in the summary table
 *   severity    critical | high | medium | low  (critical rows ⇒ non-zero exit)
 *   explain     one line: what a returned row MEANS
 *   sql(t)      returns the SELECT; `t` is "" (no filter) or an "AND ..." clause
 *               referencing $1 = tenant id. First column MUST be the row id;
 *               additional numeric columns are shown in --verbose.
 *   skipWithTenant  optional: check is meaningless under a tenant filter
 */
const CHECKS = [
  // ── Payments vs invoices ───────────────────────────────────────────────────
  {
    name: "invoice-overpaid",
    severity: "critical",
    explain: "confirmed (PAID) payments exceed the invoice total (money double-counted)",
    sql: (t) => `
      SELECT i.id, i.total::float8 AS total, p.paid::float8 AS paid
      FROM "Invoice" i
      JOIN (
        SELECT "invoiceId", SUM(amount) AS paid
        FROM "InvoicePayment" WHERE status = '${CONFIRMED_STATUS}' GROUP BY 1
      ) p ON p."invoiceId" = i.id
      WHERE i.status <> 'VOID' ${t.replace(/x./g, "i.")}
        AND p.paid > i.total + 0.01`,
  },
  {
    name: "invoice-paid-with-balance",
    severity: "critical",
    explain:
      "status PAID but confirmed payments < total (invoice lies as settled — B74/B84 family)",
    sql: (t) => `
      SELECT i.id, i.total::float8 AS total, COALESCE(p.paid, 0)::float8 AS paid
      FROM "Invoice" i
      LEFT JOIN (
        SELECT "invoiceId", SUM(amount) AS paid
        FROM "InvoicePayment" WHERE status = '${CONFIRMED_STATUS}' GROUP BY 1
      ) p ON p."invoiceId" = i.id
      WHERE i.status = 'PAID' ${t.replace(/x./g, "i.")}
        AND COALESCE(p.paid, 0) < i.total - 0.01`,
  },
  {
    name: "invoice-unpaid-with-payments",
    severity: "high",
    explain:
      "status SENT/VIEWED/OVERDUE yet carries confirmed payments (status never recomputed — B74/B76); paid over the total is SENT on purpose",
    sql: (t) => `
      SELECT i.id, i.status::text, p.paid::float8 AS paid
      FROM "Invoice" i
      JOIN (
        SELECT "invoiceId", SUM(amount) AS paid
        FROM "InvoicePayment" WHERE status = '${CONFIRMED_STATUS}' GROUP BY 1
      ) p ON p."invoiceId" = i.id
      WHERE i.status IN ('SENT','VIEWED','OVERDUE') ${t.replace(/x./g, "i.")}
        AND p.paid > 0.01 AND p.paid <= i.total + 0.005`, // OVERPAID_EPSILON
  },
  {
    name: "payment-stuck-draft",
    severity: "critical",
    explain:
      "DRAFT InvoicePayment older than 7 days — money recorded but invisible everywhere (B11)",
    sql: (t) => `
      SELECT x.id, x.amount::float8 AS amount
      FROM "InvoicePayment" x
      WHERE x.status = 'DRAFT' ${t}
        AND x."createdAt" < now() - interval '7 days'`,
  },
  {
    name: "payment-on-dead-invoice",
    severity: "critical",
    explain:
      "live CREDIT_NOTE/ADVANCE payment on a VOID invoice, or on a WRITTEN_OFF invoice created AFTER the write-off (B66/B67); credit applied before the write-off is legitimate",
    // B1665: a write-off covers only what is still owed after every payment (writeOffInTx), so credit applied BEFORE it paid real
    // money on the invoice and is fine. Only credit created AFTER writtenOffAt is the B67 footprint. A void releases every wallet
    // application first, so a live row on a VOID invoice is always wrong. WRITTEN_OFF invoices with writtenOffAt NULL (undated:
    // legacy rows from before SA-1050, or an imported WRITTEN_OFF invoice, since import.service.ts leaves writtenOffAt NULL)
    // cannot be dated: they are reported by payment-on-undated-writeoff below.
    sql: (t) => `
      SELECT x.id, x.amount::float8 AS amount, i.status::text AS invoice_status
      FROM "InvoicePayment" x
      JOIN "Invoice" i ON i.id = x."invoiceId"
      -- not VOID on purpose (W-1505): a CREDIT_NOTE/ADVANCE row is written PAID by default and
      -- any live row has already drawn the wallet, so a DRAFT/PENDING one on a dead invoice is
      -- still money parked on it.
      WHERE x.status <> 'VOID'
        AND x.method IN ('CREDIT_NOTE','ADVANCE')
        AND (
          i.status = 'VOID'
          OR (i.status = 'WRITTEN_OFF'
              AND i."writtenOffAt" IS NOT NULL
              AND x."createdAt" > i."writtenOffAt")
        ) ${t}`,
  },
  {
    name: "payment-unrecorded",
    severity: "high",
    explain:
      "InvoicePayment with no recordedVia written after the tenant's first row stamped by a live surface (STAFF, DRIVER, COUNTER, BUYER_ONLINE): a writer skipped the one row door (W-1503 K2a, I5); no money moves",
    // L-436: rows from before the door stay null forever, so only a row created AFTER the tenant's first live-stamped row counts.
    // Import and seed rows back-date createdAt, and carry IMPORT / SYSTEM once stamped, so they never set the cut.
    sql: (t) => `
      SELECT x.id, x.amount::float8 AS amount, x.method::text AS method
      FROM "InvoicePayment" x
      JOIN (
        SELECT "tenantId", MIN("createdAt") AS first_live
        FROM "InvoicePayment"
        WHERE "recordedVia" IN ('STAFF','DRIVER','COUNTER','BUYER_ONLINE')
        GROUP BY 1
      ) f ON f."tenantId" = x."tenantId"
      WHERE x."recordedVia" IS NULL
        AND x."createdAt" > f.first_live ${t}`,
  },
  {
    name: "payment-void-unstamped",
    severity: "high",
    explain:
      "VOID InvoicePayment with no voidReason, dated after the tenant's first stamped void: a void writer skipped voidedById/voidReason (W-1503 K2a, I6); no money moves",
    // L-436: voids from before K2a stay unstamped forever, so only a void dated AFTER the tenant's first stamped one counts.
    // A bounce is dated by bouncedAt (voidedAt stays null), a repair script by voidedAt: COALESCE reads either.
    sql: (t) => `
      SELECT x.id, x.amount::float8 AS amount, x.method::text AS method
      FROM "InvoicePayment" x
      JOIN (
        SELECT "tenantId", MIN(COALESCE("voidedAt", "bouncedAt")) AS first_stamped
        FROM "InvoicePayment"
        WHERE status = 'VOID' AND "voidReason" IS NOT NULL
        GROUP BY 1
      ) f ON f."tenantId" = x."tenantId"
      WHERE x.status = 'VOID' AND x."voidReason" IS NULL
        AND COALESCE(x."voidedAt", x."bouncedAt") > f.first_stamped ${t}`,
  },
  {
    name: "payment-on-undated-writeoff",
    severity: "high",
    explain:
      "undated write-off (writtenOffAt NULL: legacy rows from before SA-1050, or an imported WRITTEN_OFF invoice, since import.service.ts leaves writtenOffAt NULL) carrying a live CREDIT_NOTE/ADVANCE payment, kept visible: it may be fine (credit applied before the write-off) or a B67 footprint (credit applied after), and it cannot be told apart without a date",
    sql: (t) => `
      SELECT x.id, x.amount::float8 AS amount, i.status::text AS invoice_status
      FROM "InvoicePayment" x
      JOIN "Invoice" i ON i.id = x."invoiceId"
      WHERE x.status <> 'VOID'
        AND x.method IN ('CREDIT_NOTE','ADVANCE')
        AND i.status = 'WRITTEN_OFF'
        AND i."writtenOffAt" IS NULL ${t}`,
  },
  // ── Invoice arithmetic ─────────────────────────────────────────────────────
  {
    name: "invoice-header-math",
    severity: "high",
    explain: "stored total ≠ subtotal − discount + tax + shipping (header math drift)",
    sql: (t) => `
      SELECT i.id, i.total::float8 AS total,
             (i.subtotal - i.discount + i."taxAmount" + i."shippingFee")::float8 AS computed
      FROM "Invoice" i
      WHERE i.status <> 'VOID' ${t.replace(/x./g, "i.")}
        AND abs(i.total - (i.subtotal - i.discount + i."taxAmount" + i."shippingFee")) > 0.02`,
  },
  {
    name: "invoice-lines-vs-subtotal",
    severity: "high",
    explain: "stored subtotal ≠ Σ line subtotals (a line edit that never re-summed the header)",
    sql: (t) => `
      SELECT i.id, i.subtotal::float8 AS header, s.line_sum::float8 AS line_sum
      FROM "Invoice" i
      JOIN (
        SELECT "invoiceId", SUM(subtotal) AS line_sum FROM "InvoiceItem" GROUP BY 1
      ) s ON s."invoiceId" = i.id
      WHERE i.status <> 'VOID' ${t.replace(/x./g, "i.")}
        AND abs(i.subtotal - s.line_sum) > 0.02`,
  },
  {
    name: "invoice-number-dup-null-tenant",
    severity: "high",
    explain: "duplicate invoiceNumber among tenantId-NULL rows (the unique index can't see NULLs)",
    skipWithTenant: true,
    sql: () => `
      SELECT MIN(id) AS id, COUNT(*)::int AS copies
      FROM "Invoice"
      WHERE "tenantId" IS NULL
      GROUP BY "invoiceNumber"
      HAVING COUNT(*) > 1`,
  },
  // ── Orders / billing bookkeeping ───────────────────────────────────────────
  {
    name: "orderitem-overbilled",
    severity: "critical",
    explain: "invoicedQty exceeds ordered qty (billing bookkeeping overran the line)",
    sql: (t) => `
      SELECT x.id, x.qty::float8 AS ordered, x."invoicedQty"::float8 AS invoiced
      FROM "OrderItem" x
      WHERE x."invoicedQty" > x.qty + 0.001 ${t}`,
  },
  {
    name: "orderitem-invoicedqty-underrun",
    severity: "critical",
    explain:
      "live (non-VOID) invoice lines bill MORE than the line's invoicedQty records — double-billing or a double-void release (B84)",
    sql: (t) => `
      SELECT x.id, x."invoicedQty"::float8 AS recorded, b.billed::float8 AS live_billed
      FROM "OrderItem" x
      JOIN (
        SELECT ii."orderItemId", SUM(ii.qty) AS billed
        FROM "InvoiceItem" ii
        JOIN "Invoice" iv ON iv.id = ii."invoiceId"
        WHERE ii."orderItemId" IS NOT NULL AND iv.status <> 'VOID'
        GROUP BY 1
      ) b ON b."orderItemId" = x.id
      WHERE b.billed > x."invoicedQty" + 0.001 ${t}`,
  },
  {
    name: "orderitem-negative-counters",
    severity: "high",
    explain: "negative invoicedQty or deliveredQty (a release/compensation ran twice)",
    sql: (t) => `
      SELECT x.id, x."invoicedQty"::float8 AS invoiced, x."deliveredQty"::float8 AS delivered
      FROM "OrderItem" x
      WHERE (x."invoicedQty" < -0.001 OR x."deliveredQty" < -0.001) ${t}`,
  },
  {
    name: "cancelled-order-delivered-goods",
    severity: "critical",
    explain: "CANCELLED order with deliveredQty > 0 — goods handed over, revenue voided (B56)",
    sql: (t) => `
      SELECT o.id, SUM(oi."deliveredQty")::float8 AS delivered_units
      FROM "Order" o
      JOIN "OrderItem" oi ON oi."orderId" = o.id
      WHERE o.status = 'CANCELLED' ${t.replace(/x\./g, "o.")}
      GROUP BY o.id
      HAVING SUM(oi."deliveredQty") > 0.001`,
  },
  // ── Returns ────────────────────────────────────────────────────────────────
  {
    name: "return-exceeds-delivered",
    severity: "high",
    explain:
      "returned qty > delivered qty for an order line (returns validated against ORDERED qty — B53)",
    sql: (t) => `
      WITH ret AS (
        SELECT r."orderId", ri."productId", SUM(ri.qty) AS returned
        FROM "ReturnItem" ri
        JOIN "Return" r ON r.id = ri."returnId"
        WHERE r.status NOT IN ('CANCELLED','REJECTED') ${t.replace(/x\./g, "r.")}
        GROUP BY 1, 2
      ),
      del AS (
        SELECT oi."orderId", oi."productId",
               SUM(oi."deliveredQty") AS delivered, SUM(oi.qty) AS ordered
        FROM "OrderItem" oi
        WHERE oi."productId" IS NOT NULL
        GROUP BY 1, 2
      )
      SELECT (ret."orderId" || ':' || ret."productId") AS id,
             ret.returned::float8, del.delivered::float8, del.ordered::float8
      FROM ret
      JOIN del ON del."orderId" = ret."orderId" AND del."productId" = ret."productId"
      WHERE ret.returned > del.delivered + 0.001`,
  },
  {
    name: "return-exceeds-ordered",
    severity: "critical",
    explain:
      "returned qty > ORDERED qty for an order line (even the buggy validator should stop this)",
    sql: (t) => `
      WITH ret AS (
        SELECT r."orderId", ri."productId", SUM(ri.qty) AS returned
        FROM "ReturnItem" ri
        JOIN "Return" r ON r.id = ri."returnId"
        WHERE r.status NOT IN ('CANCELLED','REJECTED') ${t.replace(/x\./g, "r.")}
        GROUP BY 1, 2
      ),
      del AS (
        SELECT oi."orderId", oi."productId", SUM(oi.qty) AS ordered
        FROM "OrderItem" oi
        WHERE oi."productId" IS NOT NULL
        GROUP BY 1, 2
      )
      SELECT (ret."orderId" || ':' || ret."productId") AS id,
             ret.returned::float8, del.ordered::float8
      FROM ret
      JOIN del ON del."orderId" = ret."orderId" AND del."productId" = ret."productId"
      WHERE ret.returned > del.ordered + 0.001`,
  },
  {
    name: "return-dangling-creditnote",
    severity: "high",
    explain:
      "Return.creditNoteId points at a credit note that does not exist (no FK backs this column)",
    sql: (t) => `
      SELECT x.id, x."refundAmount"::float8 AS refund_amount
      FROM "Return" x
      LEFT JOIN "CreditNote" cn ON cn.id = x."creditNoteId"
      WHERE x."creditNoteId" IS NOT NULL AND cn.id IS NULL ${t}`,
  },
  // B1660 PR-10: four checks on a credit memo vs the return it backs (1 amount drift, 2 live return/VOID memo, 3 CANCELLED
  // return/live memo, 4 memo cut by an invoice void). Check 1 skips only what an invoice void can explain (a memo on a VOID
  // invoice whose amount is BELOW refundAmount, the F09/B66 cut, reported by check 4); an above-refund or NULL-refund memo on a
  // VOID invoice is plain drift and reports in check 1 (`IS TRUE` keeps a NULL refundAmount from excluding it). Check 2 skips
  // every memo on a VOID invoice (check 4 reports those). Link = Return.creditNoteId (no FK, CreditNote has no return column).
  // Every writer sets Return.refundAmount to the memo's amount (STANDARD: claimRefund + credit-notes.service.ts, INLINE:
  // inline-returns.service.ts issueCreditInTx), so refundAmount is the figure a memo is compared to, in cents. A held
  // INLINE return has no memo yet (creditNoteId NULL) and is outside all four.
  {
    name: "return-memo-amount-drift",
    severity: "high",
    explain:
      "a live return's credit memo amount differs from Return.refundAmount (cents); a NULL refundAmount on a memo-linked live return counts as drift. Skips only what an invoice void can explain (a memo on a VOID invoice whose amount is BELOW refundAmount, reported by return-memo-cut-by-invoice-void); an above-refund or NULL-refund memo on a VOID invoice is plain drift and reports here. Old rows with a NULL refundAmount will show up as drift on the first run against a production-sized database: expect them as legacy noise, and read the verbose row's refund_amount=null to tell them apart from a real amount difference",
    sql: (t) => `
      SELECT x.id, x.status, cn.id AS credit_note_id, cn.amount::float8 AS memo_amount,
             x."refundAmount"::float8 AS refund_amount
      FROM "Return" x
      JOIN "CreditNote" cn ON cn.id = x."creditNoteId"
      WHERE x."creditNoteId" IS NOT NULL
        AND cn.status <> 'VOID'
        AND x.status NOT IN ('CANCELLED','REJECTED')
        AND round(cn.amount::numeric, 2) IS DISTINCT FROM round(x."refundAmount"::numeric, 2)
        AND NOT (EXISTS (SELECT 1 FROM "Invoice" i WHERE i.id = cn."invoiceId" AND i.status = 'VOID') AND (round(cn.amount::numeric, 2) < round(x."refundAmount"::numeric, 2)) IS TRUE) ${t}`,
  },
  {
    name: "return-live-memo-void",
    severity: "high",
    explain:
      "a live return (not CANCELLED/REJECTED) points at a VOID credit memo: the customer's credit is gone while the return still stands",
    sql: (t) => `
      SELECT x.id, x.status, cn.id AS credit_note_id, cn.status AS cn_status,
             cn.amount::float8 AS memo_amount, x."refundAmount"::float8 AS refund_amount
      FROM "Return" x
      JOIN "CreditNote" cn ON cn.id = x."creditNoteId"
      WHERE x.status NOT IN ('CANCELLED','REJECTED') AND cn.status = 'VOID'
        AND NOT EXISTS (SELECT 1 FROM "Invoice" i WHERE i.id = cn."invoiceId" AND i.status = 'VOID') ${t}`,
  },
  {
    name: "return-cancelled-memo-live",
    severity: "high",
    explain:
      "a CANCELLED return still has a credit memo that is not VOID: credit the customer can spend for a return that was undone",
    sql: (t) => `
      SELECT x.id, x.status, cn.id AS credit_note_id, cn.status AS cn_status,
             cn.amount::float8 AS memo_amount, x."refundAmount"::float8 AS refund_amount
      FROM "Return" x
      JOIN "CreditNote" cn ON cn.id = x."creditNoteId"
      WHERE x.status = 'CANCELLED' AND cn.status <> 'VOID' ${t}`,
  },
  // Check 4 (medium): the F09/B66 path. voidInvoice voids a memo's UNUSED part with its source invoice (VOID, or capped to
  // amountUsed and APPLIED), while the STANDARD return still records the full refundAmount: not a writer fault, so the two
  // high checks above skip memos whose source invoice is VOID and this one reports them. kind is NOT NULL (default
  // STANDARD), so `= 'STANDARD'` is exact. Product question: follow-up B1664 (owner question queued)
  {
    name: "return-memo-cut-by-invoice-void",
    severity: "medium",
    explain:
      "an invoice void voided or capped this return's credit memo (F09/B66); the return still records the full refund. Since B1664 the void refuses this, so a row here was cut before B1664: undo the return to clear it",
    sql: (t) => `
      SELECT x.id, x.status, cn.id AS credit_note_id, cn.status AS cn_status, cn."invoiceId" AS invoice_id,
             cn.amount::float8 AS memo_amount, x."refundAmount"::float8 AS refund_amount
      FROM "Return" x
      JOIN "CreditNote" cn ON cn.id = x."creditNoteId"
      WHERE x.status NOT IN ('CANCELLED','REJECTED')
        AND x.kind = 'STANDARD'
        AND EXISTS (SELECT 1 FROM "Invoice" i WHERE i.id = cn."invoiceId" AND i.status = 'VOID')
        AND (cn.status = 'VOID' OR round(cn.amount::numeric, 2) < round(x."refundAmount"::numeric, 2)) ${t}`,
  },
  // ── Credit notes / advances (wallet truth) ─────────────────────────────────
  {
    name: "creditnote-overdrawn",
    severity: "critical",
    explain:
      "amountUsed exceeds the note's amount (wallet gave out more credit than issued — B66/B81)",
    sql: (t) => `
      SELECT x.id, x.amount::float8, x."amountUsed"::float8 AS used
      FROM "CreditNote" x
      WHERE x."amountUsed" > x.amount + 0.01 ${t}`,
  },
  {
    name: "creditnote-used-drift",
    severity: "high",
    explain:
      "amountUsed disagrees with Σ live CREDIT_NOTE payments + paid refunds of the note (B68/B81/B85 footprint)",
    sql: (t) => `
      SELECT x.id, x."amountUsed"::float8 AS used, COALESCE(p.applied, 0)::float8 AS applied
      FROM "CreditNote" x
      LEFT JOIN (
        SELECT "creditNoteId", SUM(amount) AS applied
        FROM (
          -- not VOID on purpose (W-1505): the wallet is drawn when the application row is written
          -- and a DRAFT application has already drawn it, so every live row counts against it.
          SELECT "creditNoteId", amount FROM "InvoicePayment" WHERE status <> 'VOID'
          UNION ALL
          SELECT "creditNoteId", amount FROM "CustomerRefund" WHERE status = 'PAID' -- only a paid refund drew the wallet
        ) d
        WHERE "creditNoteId" IS NOT NULL
        GROUP BY 1
      ) p ON p."creditNoteId" = x.id
      WHERE abs(x."amountUsed" - COALESCE(p.applied, 0)) > 0.01 ${t}`,
  },
  {
    name: "advance-balance-drift",
    severity: "critical",
    explain:
      "AdvancePayment.balance ≠ amount − Σ live applications − paid refunds (customer wallet corrupted — B81); a reversed one is emptied without a use",
    sql: (t) => `
      SELECT x.id, x.amount::float8, x.balance::float8,
             (x.amount - COALESCE(p.applied, 0))::float8 AS computed
      FROM "AdvancePayment" x
      LEFT JOIN (
        SELECT "advancePaymentId", SUM(amount) AS applied
        FROM (
          -- not VOID on purpose (W-1505): the wallet is drawn when the application row is written
          -- and a DRAFT application has already drawn it, so every live row counts against it.
          SELECT "advancePaymentId", amount FROM "InvoicePayment" WHERE status <> 'VOID'
          UNION ALL
          SELECT "advancePaymentId", amount FROM "CustomerRefund" WHERE status = 'PAID' -- only a paid refund drew the wallet
        ) d
        WHERE "advancePaymentId" IS NOT NULL
        GROUP BY 1
      ) p ON p."advancePaymentId" = x.id
      WHERE abs(x.balance - (x.amount - COALESCE(p.applied, 0))) > 0.01
        AND NOT (x.balance = 0 AND COALESCE(x.reference, '') LIKE '%:REVERSED') ${t}`,
  },
  // ── W-1505 PR1: balance and payment-group conservation ─────────────────────
  {
    name: "invoice-partial-status-drift",
    severity: "high",
    explain:
      "status PARTIAL but confirmed payments are zero or already cover the total (status never recomputed)",
    sql: (t) => `
      SELECT i.id, i.total::float8 AS total, COALESCE(p.paid, 0)::float8 AS paid
      FROM "Invoice" i
      LEFT JOIN (
        SELECT "invoiceId", SUM(amount) AS paid
        FROM "InvoicePayment" WHERE status = '${CONFIRMED_STATUS}' GROUP BY 1
      ) p ON p."invoiceId" = i.id
      WHERE i.status = 'PARTIAL' ${t.replace(/x\./g, "i.")}
        AND (COALESCE(p.paid, 0) <= 0 OR COALESCE(p.paid, 0) >= i.total - 0.001)`,
  },
  {
    name: "payment-group-mixed-tenant",
    severity: "critical",
    explain:
      "one paymentGroupId spans rows of more than one tenant (or a NULL tenant): a payment event leaked across tenants",
    sql: (t) => `
      SELECT g."paymentGroupId" AS id, COUNT(DISTINCT COALESCE(g."tenantId", '-'))::int AS tenants
      FROM "InvoicePayment" g
      WHERE g."paymentGroupId" IN (
        SELECT x."paymentGroupId" FROM "InvoicePayment" x
        WHERE x."paymentGroupId" IS NOT NULL ${t})
      GROUP BY 1
      HAVING COUNT(DISTINCT COALESCE(g."tenantId", '-')) > 1`,
  },
  {
    name: "buyer-request-group-overapplied",
    severity: "high",
    explain:
      "an APPROVED (cash) buyer payment request whose payment group applied more than the request amount (excess belongs on the wallet; a SETTLED card request records the charged amount, so it is not compared)",
    sql: (t) => `
      SELECT x.id, x.amount::float8 AS amount, s.applied::float8 AS applied
      FROM "BuyerPaymentRequest" x
      JOIN (
        SELECT "paymentGroupId", SUM(amount) AS applied
        FROM "InvoicePayment"
        WHERE status <> 'VOID' AND "paymentGroupId" IS NOT NULL
        GROUP BY 1
      ) s ON s."paymentGroupId" = x."paymentGroupId"
      WHERE x.status = 'APPROVED' AND s.applied > x.amount + 0.01 ${t}`,
  },
  // ── Inventory ──────────────────────────────────────────────────────────────
  {
    name: "product-negative-stock",
    severity: "high",
    explain: "currentStock below zero (oversell or a decrement that ran twice)",
    sql: (t) => `
      SELECT x.id, x."currentStock"::float8 AS stock
      FROM "Product" x
      WHERE x."currentStock" < -0.001 ${t}`,
  },
  {
    name: "stock-vs-last-movement",
    severity: "high",
    explain:
      "currentStock ≠ latest movement's stockAfter snapshot (stock written without a movement — B55/B64 footprint)",
    sql: (t) => `
      SELECT p.id, p."currentStock"::float8 AS stock, m."stockAfter"::float8 AS snapshot
      FROM "Product" p
      JOIN LATERAL (
        SELECT "stockAfter"
        FROM "StockMovement"
        WHERE "productId" = p.id
        ORDER BY "createdAt" DESC, id DESC
        LIMIT 1
      ) m ON true
      WHERE m."stockAfter" IS NOT NULL ${t.replace(/x\./g, "p.")}
        AND abs(p."currentStock" - m."stockAfter") > 0.001`,
  },
  // ── Recurring invoices (B46) ───────────────────────────────────────────────
  {
    name: "recurring-duplicate-fire",
    severity: "critical",
    explain:
      "two invoices from one template closer together than its frequency allows (midnight re-fire — B46)",
    sql: (t) => `
      WITH inv AS (
        SELECT i.id, r.frequency, i."createdAt",
               lag(i."createdAt") OVER (
                 PARTITION BY i."recurringInvoiceId" ORDER BY i."createdAt", i.id
               ) AS prev
        FROM "Invoice" i
        JOIN "RecurringInvoice" r ON r.id = i."recurringInvoiceId"
        WHERE i."recurringInvoiceId" IS NOT NULL AND i.status <> 'VOID' ${t.replace(/x./g, "i.")}
      )
      SELECT id, extract(epoch FROM ("createdAt" - prev)) / 3600.0 AS hours_since_prev
      FROM inv
      WHERE prev IS NOT NULL
        AND ("createdAt" - prev) < (CASE frequency
              WHEN 'WEEKLY'   THEN interval '5 days'
              WHEN 'BIWEEKLY' THEN interval '12 days'
              WHEN 'MONTHLY'  THEN interval '25 days'
            END)`,
  },
  {
    name: "recurring-stalled",
    severity: "medium",
    explain: "active template whose nextRunAt is > 3 days past (cron missed it or died)",
    sql: (t) => `
      SELECT x.id, extract(day FROM (now() - x."nextRunAt"))::int AS days_overdue
      FROM "RecurringInvoice" x
      WHERE x."isActive" = true ${t}
        AND x."nextRunAt" < now() - interval '3 days'`,
  },
  // ── Standing-order pricing (B48, F13) ───────────────────────────────────────
  {
    name: "template-order-list-price-vs-tier",
    severity: "high",
    explain:
      "template-generated line billed at the CURRENT list price while the customer's CURRENT tier/override price differs (B48 overcharge candidates — current-basis; promotions unrecoverable)",
    sql: (t) => `
      SELECT li.id, o.id AS order_id, o.status::text AS order_status,
             li."unitPrice"::float8 AS billed, tp.tier_price::float8 AS tier_price,
             (li."unitPrice" - tp.tier_price)::float8 AS delta_per_unit, li.qty::float8 AS qty
      FROM "OrderItem" li
      JOIN "Order" o ON o.id = li."orderId"
      JOIN "Product" p ON p.id = li."productId"
      JOIN "Customer" c ON c.id = o."customerId"
      LEFT JOIN "CustomerPrice" cp ON cp."customerId" = c.id AND cp."productId" = p.id
      CROSS JOIN LATERAL (
        SELECT CASE COALESCE(cp."pricingTier", c."pricingTier", 1)
                 WHEN 2 THEN p."priceTier2" WHEN 3 THEN p."priceTier3"
                 WHEN 4 THEN p."priceTier4" WHEN 5 THEN p."priceTier5"
                 ELSE p."pricePerUnit" END AS tier_price
      ) tp
      WHERE o."templateId" IS NOT NULL
        AND li.status <> 'CANCELLED'
        AND li."priceType" = 'STANDARD'
        AND abs(li."unitPrice" - p."pricePerUnit") <= 0.005
        AND tp.tier_price > 0
        AND abs(li."unitPrice" - tp.tier_price) > 0.005 ${t.replace(/x\./g, "o.")}`,
  },
  {
    name: "order-list-price-vs-tier-any",
    severity: "info",
    explain:
      "POSITIVE CONTROL for the check above: the same arithmetic over ALL orders — expected > 0 on any tenant with tiered customers; if this is ALSO 0, distrust the predicate, not the data",
    sql: (t) => `
      SELECT li.id, o.id AS order_id, li."unitPrice"::float8 AS billed, tp.tier_price::float8 AS tier_price
      FROM "OrderItem" li
      JOIN "Order" o ON o.id = li."orderId"
      JOIN "Product" p ON p.id = li."productId"
      JOIN "Customer" c ON c.id = o."customerId"
      LEFT JOIN "CustomerPrice" cp ON cp."customerId" = c.id AND cp."productId" = p.id
      CROSS JOIN LATERAL (
        SELECT CASE COALESCE(cp."pricingTier", c."pricingTier", 1)
                 WHEN 2 THEN p."priceTier2" WHEN 3 THEN p."priceTier3"
                 WHEN 4 THEN p."priceTier4" WHEN 5 THEN p."priceTier5"
                 ELSE p."pricePerUnit" END AS tier_price
      ) tp
      WHERE li.status <> 'CANCELLED'
        AND li."priceType" = 'STANDARD'
        AND abs(li."unitPrice" - p."pricePerUnit") <= 0.005
        AND tp.tier_price > 0
        AND abs(li."unitPrice" - tp.tier_price) > 0.005 ${t.replace(/x\./g, "o.")}`,
  },
  {
    name: "f13-gate-state",
    severity: "info",
    explain:
      "each row is a CLOSED gate for the B46/B48 checks (recurring-duplicate-fire, template-order-list-price-vs-tier): a 0-row result on those is only evidence of no damage while THIS returns 0 rows",
    sql: (t) => `
      SELECT g.id, g.n
      FROM (
        SELECT 'monthly-templates-ever-run' AS id,
               (SELECT count(*) FROM "RecurringInvoice" x
                 WHERE x.frequency = 'MONTHLY' AND x."lastRunAt" IS NOT NULL ${t})::int AS n
        UNION ALL
        SELECT 'template-generated-orders',
               (SELECT count(*) FROM "Order" x WHERE x."templateId" IS NOT NULL ${t})::int
        UNION ALL
        SELECT 'template-orders-for-tiered-or-override-customers',
               (SELECT count(*) FROM "Order" x
                 JOIN "Customer" c ON c.id = x."customerId"
                 WHERE x."templateId" IS NOT NULL ${t}
                   AND (c."pricingTier" <> 1 OR EXISTS (
                     SELECT 1 FROM "CustomerPrice" cp
                     WHERE cp."customerId" = c.id AND cp."pricingTier" IS NOT NULL)))::int
      ) g
      WHERE g.n = 0`,
  },
  // ── Routes / delivery record honesty ───────────────────────────────────────
  {
    name: "stop-completed-no-timestamp",
    severity: "high",
    explain:
      "COMPLETED stop with no completedAt (the delivery record lies about when — B34/B71 family)",
    sql: (t) => `
      SELECT x.id
      FROM "RouteRunStop" x
      WHERE x.status = 'COMPLETED' AND x."completedAt" IS NULL ${t}`,
  },
  {
    name: "delivered-order-skipped-stop",
    severity: "high",
    explain: "DELIVERED order whose route stop is SKIPPED (the COMPLETED→SKIPPED flip fired — B71)",
    sql: (t) => `
      SELECT o.id
      FROM "Order" o
      JOIN "RouteRunStop" s ON s.id = o."routeRunStopId"
      WHERE o.status = 'DELIVERED' AND s.status = 'SKIPPED' ${t.replace(/x\./g, "o.")}`,
  },
  // ── Tenant-scope hygiene ───────────────────────────────────────────────────
  ...[
    ["InvoiceItem", "Invoice", "invoiceId"],
    ["InvoicePayment", "Invoice", "invoiceId"],
    ["OrderItem", "Order", "orderId"],
    ["ReturnItem", "Return", "returnId"],
    ["Return", "Order", "orderId"],
    ["StockMovement", "Product", "productId"],
  ].map(([child, parent, fk]) => ({
    name: `tenant-drift-${child.toLowerCase()}`,
    severity: "high",
    explain: `${child}.tenantId NULL or ≠ its ${parent}'s tenantId (rows invisible to forTenant() scoping)`,
    sql: (t) => `
      SELECT c.id
      FROM "${child}" c
      JOIN "${parent}" p ON p.id = c."${fk}"
      WHERE p."tenantId" IS NOT NULL
        AND (c."tenantId" IS NULL OR c."tenantId" <> p."tenantId")
        ${t.replace(/x\./g, "p.")}`,
  })),
  // SA-1050 G-b2: the bad-debt ledger's one writer takes the tenant from the LOCKED invoice row; PR-0's CHECKs and FK
  // admit a row whose tenantId differs from its invoice's, so this is the standing read-only count (expected 0).
  {
    name: "write-off-event-tenant-mismatch",
    severity: "high",
    explain:
      "InvoiceWriteOffEvent.tenantId ≠ its invoice's tenantId (a bad-debt row booked in another tenant's period)",
    sql: (t) => `
      SELECT e.id
      FROM "InvoiceWriteOffEvent" e
      JOIN "Invoice" p ON p.id = e."invoiceId"
      WHERE e."tenantId" IS DISTINCT FROM p."tenantId"
        ${t.replace(/x\./g, "p.")}`,
  },
  // W-1797 PR-3: read-only detection of write-offs the new refusals (PR-1) do not repair; the repair rides 662. Severity
  // high on purpose (never critical): exit codes and the clean test-tenant gate stay as they are.
  //   confirmed balance = GREATEST(0, round(total - SUM(PAID payments), 2)), the reading of confirmedBalance
  //     (invoice-balance-classify.ts:38): an overpaid written-off invoice reads 0, as the app does.
  //   net events = SUM(InvoiceWriteOffEvent.amount): a WRITE_OFF is stored positive and a REINSTATE its exact negative
  //     (the kind/sign CHECK), so the sum is WRITE_OFF total minus REINSTATE total.
  {
    name: "writeoff-events-differ-from-balance",
    severity: "high",
    explain:
      "WRITTEN_OFF, every write-off event dated, net events ≠ the confirmed balance (cents exact); diff = events − balance",
    sql: (t) => `
      SELECT i.id, b.bal::float8 AS balance, e.net::float8 AS events, round(e.net - b.bal, 2)::float8 AS diff
      FROM "Invoice" i
      JOIN (
        SELECT "invoiceId", SUM(amount) AS net, COUNT(*) FILTER (WHERE "at" IS NULL) AS undated
        FROM "InvoiceWriteOffEvent" GROUP BY 1
      ) e ON e."invoiceId" = i.id
      LEFT JOIN (
        SELECT "invoiceId", SUM(amount) AS paid
        FROM "InvoicePayment" WHERE status = '${CONFIRMED_STATUS}' GROUP BY 1
      ) pd ON pd."invoiceId" = i.id
      CROSS JOIN LATERAL (SELECT GREATEST(0, round(i.total - COALESCE(pd.paid, 0), 2)) AS bal) b
      WHERE i.status = 'WRITTEN_OFF' ${t.replace(/x\./g, "i.")}
        AND e.undated = 0
        AND round(e.net, 2) <> b.bal`,
  },
  {
    name: "writeoff-legacy-no-events-or-date",
    severity: "high",
    explain:
      "WRITTEN_OFF with no write-off event, or with an event whose at is NULL (legacy or imported): kept apart from the differ check so old rows are not read as new breakage",
    sql: (t) => `
      SELECT i.id, i.total::float8 AS total,
             (SELECT COUNT(*) FROM "InvoiceWriteOffEvent" e WHERE e."invoiceId" = i.id)::int AS events
      FROM "Invoice" i
      WHERE i.status = 'WRITTEN_OFF' ${t.replace(/x\./g, "i.")}
        AND (
          NOT EXISTS (SELECT 1 FROM "InvoiceWriteOffEvent" e WHERE e."invoiceId" = i.id)
          OR EXISTS (SELECT 1 FROM "InvoiceWriteOffEvent" e WHERE e."invoiceId" = i.id AND e."at" IS NULL)
        )`,
  },
  {
    name: "void-with-net-writeoff-events",
    severity: "high",
    explain: "VOID invoice whose write-off events do not net to zero (net = WRITE_OFF − REINSTATE)",
    sql: (t) => `
      SELECT i.id, round(e.net, 2)::float8 AS net
      FROM "Invoice" i
      JOIN (
        SELECT "invoiceId", SUM(amount) AS net FROM "InvoiceWriteOffEvent" GROUP BY 1
      ) e ON e."invoiceId" = i.id
      WHERE i.status = 'VOID' ${t.replace(/x\./g, "i.")}
        AND round(e.net, 2) <> 0`,
  },
  {
    name: "writeoff-check-payment-not-cleared",
    severity: "high",
    explain:
      "CHECK payment (not VOID) on a WRITTEN_OFF invoice whose checkStatus is not CLEARED (NULL, RECORDED, DEPOSITED or BOUNCED)",
    sql: (t) => `
      SELECT x.id, x.amount::float8 AS amount, COALESCE(x."checkStatus"::text, 'NULL') AS check_status
      FROM "InvoicePayment" x
      JOIN "Invoice" i ON i.id = x."invoiceId"
      WHERE i.status = 'WRITTEN_OFF'
        AND x.method = 'CHECK'
        AND x.status <> 'VOID'
        AND x."checkStatus" IS DISTINCT FROM 'CLEARED' ${t}`,
  },
];

// ─── Runner ──────────────────────────────────────────────────────────────────
function pad(s, n) {
  s = String(s);
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

async function main() {
  await client.connect();
  // Hard read-only guarantee + query cap, before anything else runs.
  await client.query("SET default_transaction_read_only = on");
  await client.query("SET statement_timeout = '60s'");

  let tenantId = null;
  if (TENANT_SLUG) {
    const r = await client.query(`SELECT id FROM "Tenant" WHERE slug = $1`, [TENANT_SLUG]);
    if (!r.rows.length) {
      console.error(`Tenant slug not found: ${TENANT_SLUG}`);
      process.exit(2);
    }
    tenantId = r.rows[0].id;
  }

  console.log(`\n=== ROUTEFLOW DATA-INTEGRITY REPORT (read-only) ===`);
  console.log(`    scope: ${TENANT_SLUG ? `tenant "${TENANT_SLUG}"` : "ALL tenants"}`);
  console.log(`    ${new Date().toISOString()}\n`);

  const results = [];
  let criticalHits = 0;

  for (const check of CHECKS) {
    if (tenantId && check.skipWithTenant) {
      results.push({ ...check, count: "skip", note: "not applicable with --tenant" });
      continue;
    }
    const tenantClause = tenantId ? `AND x."tenantId" = $1` : "";
    const params = tenantId ? [tenantId] : [];
    try {
      const res = await client.query(check.sql(tenantClause), params);
      const count = res.rows.length;
      results.push({ ...check, count, rows: res.rows });
      if (count > 0 && check.severity === "critical") criticalHits += count;
    } catch (err) {
      results.push({ ...check, count: "ERR", note: err.message.split("\n")[0] });
    }
  }

  // Summary table
  console.log(pad("CHECK", 36) + pad("SEVERITY", 10) + pad("ROWS", 8) + "EXPLANATION");
  console.log("-".repeat(110));
  for (const r of results) {
    const flag = typeof r.count === "number" && r.count > 0 ? " <<<" : "";
    console.log(
      pad(r.name, 36) +
        pad(r.severity, 10) +
        pad(r.count, 8) +
        (r.note ? `[${r.note}] ` : "") +
        r.explain +
        flag,
    );
  }

  if (VERBOSE) {
    console.log(
      "\n--- VERBOSE: offending rows (IDs/amounts only, capped at " +
        VERBOSE_ID_LIMIT +
        " per check) ---",
    );
    for (const r of results) {
      if (typeof r.count !== "number" || r.count === 0) continue;
      console.log(`\n[${r.severity}] ${r.name} (${r.count} rows):`);
      for (const row of r.rows.slice(0, VERBOSE_ID_LIMIT)) {
        // Print only whitelisted shapes: the id plus numeric/status columns the
        // check itself selected. No names/emails/addresses are ever selected.
        const rest = Object.entries(row)
          .filter(([k]) => k !== "id")
          .map(([k, v]) => `${k}=${v}`)
          .join("  ");
        console.log(`  ${row.id}${rest ? "  " + rest : ""}`);
      }
      if (r.count > VERBOSE_ID_LIMIT) console.log(`  ... and ${r.count - VERBOSE_ID_LIMIT} more`);
    }
  }

  const errored = results.filter((r) => r.count === "ERR").length;
  console.log(
    `\n=== DONE — ${results.length} checks, ` +
      `${results.filter((r) => typeof r.count === "number" && r.count > 0).length} with findings, ` +
      `${criticalHits} CRITICAL rows${errored ? `, ${errored} checks errored` : ""} ===\n`,
  );

  process.exitCode = exitCodeFor(results);
}

/**
 * 2 when any check errored (a check that could not run is not a clean check), else 1 when a
 * critical check returned rows, else 0. Before W-1505 an ERR row exited 0.
 */
function exitCodeFor(results) {
  if (results.some((r) => r.count === "ERR")) return 2;
  return results.some(
    (r) => r.severity === "critical" && typeof r.count === "number" && r.count > 0,
  )
    ? 1
    : 0;
}

main()
  .catch((err) => {
    console.error("Report failed:", err.message);
    process.exitCode = 2;
  })
  .finally(() => client.end());
