/**
 * IF-3c PR 23b: what each Invoice reader decides about an opening-balance invoice. See invoice-reader-census.ts for the
 * meanings. A new reader fails the census until it adds a row here.
 */
import type { Declaration } from "./invoice-reader-census";

export const READER_DECLARATIONS: Record<string, { v: Declaration; why: string }> = {
  "analytics/analytics.service.ts": { v: "X", why: "sales, last-sale and DSO analytics (23a)" },
  "auth/access/open-rules.ts": {
    v: "N/A",
    why: "reads one invoice by id, for its customer's email addresses only; no money is selected or totalled",
  },
  "bookkeeping/bookkeeping.service.ts": {
    v: "per-site",
    why: "mixes P&L sales (X) with receivables and lists (I); each site is marked",
  },
  "buyer/buyer-dashboard.service.ts": { v: "I", why: "open invoices the buyer still owes" },
  "buyer/buyer-spend.ts": { v: "X", why: "buyer spend is sales (23a)" },
  "buyer/buyer.controller.ts": {
    v: "I",
    why: "paid count and open balance of the buyer's own account; spend goes through buyer-spend (X)",
  },
  "buyer/statement.service.ts": { v: "I", why: "buyer statement lists what is owed" },
  "common/returned-cost.ts": { v: "X", why: "cost of returned goods, from sale lines (W-2565)" },
  "common/invoiced-sales.ts": {
    v: "per-site",
    why: "sales fetchers (X) and the bad-debt read (I); each site is marked",
  },
  "credit-notes/auto-apply-candidates.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "credit-notes/credit-notes.service.ts": {
    v: "N/A",
    why: "credit-note writes against one invoice by id",
  },
  "credit-notes/line-credit-headroom.ts": {
    v: "N/A",
    why: "per-line credit headroom of one invoice",
  },
  "credit-notes/sourced-credit-guard.ts": {
    v: "N/A",
    why: "a write or guard on one invoice by id: a marked invoice is reached only by its own id",
  },
  "customers/advance-pairs-report.ts": {
    v: "N/A",
    why: "W-2158 dry run, order-bound: reads invoices on DELIVERED orders, and a marked invoice has no order",
  },
  "customers/account-statement.ts": { v: "I", why: "account statement" },
  "customers/customer-price-history.service.ts": {
    v: "X",
    why: "price history of real sales (23a)",
  },
  "customers/customer-statement.ts": {
    v: "I",
    why: "customer statement: the marked row is owed money",
  },
  "customers/customers.service.ts": {
    v: "I",
    why: "row lock by id and the customer-has-invoices count that blocks a delete: a marked invoice must count",
  },
  "customers/invoice-account-balance.ts": { v: "I", why: "the account block printed on invoices" },
  "import/duplicate-match.service.ts": {
    v: "I",
    why: "duplicate detection compares against every real document, marked ones included",
  },
  "legacy-import/post/opening-poster.ts": {
    v: "I",
    why: "reads back only the marked rows it just wrote, for its own reconcile gate and the one-batch check",
  },
  "import/import.service.ts": { v: "N/A", why: "import sync reads one invoice by number or id" },
  "invoices/correction/sale-invoice-links.ts": {
    v: "N/A",
    why: "order-bound: the live invoices of one sale, their goods and discount (W-3453); a marked invoice has no order",
  },
  "invoices/credit-exposure.ts": {
    v: "X",
    why: "D6: opening-balance invoices are outside the credit limit by default (tenant key to count them is LATER); a paid-back charge (W-3415) counts, so it spreads the _ONLY form",
  },
  "invoices/delivered-reconcile.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "invoices/delivery-payment-writer.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "invoices/invoice-audit.ts": {
    v: "N/A",
    why: "one invoice by id: its addresses and customer name for the version being saved, no money (W-3914)",
  },
  "invoices/invoice-customer-move.ts": {
    v: "N/A",
    why: "one invoice by id: reads its stored figures to prove a move changes none (W-1850, W-1854)",
  },
  "invoices/invoice-balance-sql.ts": {
    v: "I",
    why: "balance and overdue SQL: aging and receivables",
  },
  "invoices/invoice-credit-gate.ts": {
    v: "N/A",
    why: "a write or guard on one invoice by id: a marked invoice is reached only by its own id",
  },
  "invoices/invoice-kpi-summary.ts": {
    v: "per-site",
    why: "open-balance tiles are I, average days to pay is X; each site is marked",
  },
  "invoices/lowered-after-payment.ts": {
    v: "N/A",
    why: "number of invoices named by id from their own revision rows; no figure is read from Invoice",
  },
  "invoices/invoice-line-relink.ts": {
    v: "N/A",
    why: "a write or guard on one invoice by id: a marked invoice is reached only by its own id",
  },
  "invoices/invoice-list.ts": { v: "I", why: "the invoice list shows every invoice" },
  "invoices/invoice-payments.ts": { v: "N/A", why: "payment writes on one invoice by id" },
  "invoices/nightly-checks.ts": { v: "I", why: "does each stored status match its payments" },
  "invoices/nsf-fee-invoice.ts": {
    v: "N/A",
    why: "W-1903: writes one new fee invoice and reads one invoice by id for the write-off ledger check",
  },
  "invoices/invoice-restriction-lines.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "invoices/invoice-send-state.ts": {
    v: "N/A",
    why: "by id: reads sentAt and the email row for invoices already listed, no figures (W-3600)",
  },
  "invoices/invoice-send-guard.ts": {
    v: "N/A",
    why: "a write or guard on one invoice by id: a marked invoice is reached only by its own id",
  },
  "invoices/invoice-write-off-backfill.ts": {
    v: "N/A",
    why: "backfill over written-off invoices by id",
  },
  "invoices/invoices.service.ts": {
    v: "I",
    why: "lists, one-invoice writes and order-bound fee aggregates; none is a sales total",
  },
  "invoices/locked-invoice-edit.ts": {
    v: "N/A",
    why: "a write or guard on one invoice by id: a marked invoice is reached only by its own id",
  },
  "invoices/order-backsync-preflight.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "invoices/order-backsync.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "invoices/order-discount-share.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "invoices/order-edit-revert-set.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "invoices/partial-price-follow.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "invoices/pickup-due.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "invoices/split-draft-reconcile.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "invoices/payment-allocation.service.ts": {
    v: "I",
    why: "oldest-first allocation pays opening invoices too",
  },
  "invoices/payment-history-query.ts": {
    v: "I",
    why: "reads only the customer's invoice ids to find released payment rows: a marked invoice's payments count",
  },
  "invoices/payment-void-tx.ts": {
    v: "N/A",
    why: "a write or guard on one invoice by id: a marked invoice is reached only by its own id",
  },
  "invoices/price-adjustment-ledger.ts": {
    v: "N/A",
    why: "a write or guard on one invoice by id: a marked invoice is reached only by its own id",
  },
  "invoices/order-draft-plan.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "invoices/resync-plan.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "invoices/return-undo-ledger.ts": {
    v: "N/A",
    why: "a write or guard on one invoice by id: a marked invoice is reached only by its own id",
  },
  "invoices/standalone-payment-writer.ts": {
    v: "N/A",
    why: "a write or guard on one invoice by id: a marked invoice is reached only by its own id",
  },
  "invoices/stored-tax-state.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "invoices/update-from-order.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "order-corrections/order-corrections.service.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "orders/invoice-owed.ts": { v: "N/A", why: "order-bound: one order's live invoices" },
  "orders/held-short-counts.ts": { v: "N/A", why: "order-bound: one order's live invoices" },
  "orders/counter-sale/counter-sale.service.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "orders/counter-sale/pickup-complete.service.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "invoices/restated-money.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "orders/delivered-line-correction.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "orders/edit-overpay-judge.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "orders/invoice-first-sale.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "orders/merge-lock-recheck.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "orders/order-cancel-impact.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "orders/order-edit-invoice-sync.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "orders/order-edit-restrictions.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "orders/orders.service.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "payment-requests/payment-requests.service.ts": {
    v: "I",
    why: "open invoices to pay: the customer owes them",
  },
  "platform-admin/platform-admin.service.ts": {
    v: "X",
    why: "first-ever send per tenant is activity; imported history is not",
  },
  "receivables/receivables-reader.ts": {
    v: "I",
    why: "the receivables reader: aging and balances",
  },
  "regulated/regulated-ledger.service.ts": {
    v: "N/A",
    why: "a write or guard on one invoice by id: a marked invoice is reached only by its own id",
  },
  "returns/cash-on-older-invoice.ts": {
    v: "N/A",
    why: "by id: the one invoice the returned goods were sold on, and the new one it pays",
  },
  "returns/inline-return-refund.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "returns/inline-returns-quote.service.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "returns/inline-returns.service.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "returns/order-bound-census.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "routes/complete-payment-reconcile.ts": {
    v: "N/A",
    why: "order-bound: a marked invoice has no order",
  },
  "routes/routes.service.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "routes/run-invoice-balance.ts": { v: "N/A", why: "order-bound: a marked invoice has no order" },
  "sales-agents/commission-engine.service.ts": {
    v: "per-site",
    why: "commission sweep (X) and the per-order sync (N/A); each site is marked",
  },
  "sales-facts/sales-facts.service.ts": {
    v: "per-site",
    why: "sales facts (X) and one id lookup (N/A); each site is marked",
  },
  "units/units.service.ts": {
    v: "N/A",
    why: "reads InvoiceItem unit labels; a marked invoice has no lines",
  },
};
