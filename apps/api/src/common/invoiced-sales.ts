import { CostingMethod, CreditNoteStatus, InvoiceStatus, Prisma } from "@prisma/client";
import {
  badDebtPreTax,
  roundMoney,
  soldLineCost,
  type StoredCost,
  toPieces,
} from "@routeflow/pricing";
import { effectiveUnitCost, standardUnitCost } from "../inventory/effective-unit-cost";
import { CONFIRMED_PAYMENT } from "../invoices/payment-predicates";
import {
  costAnswersIn,
  PACK_ANSWER_COST_NOTE,
  type PackIntroRow,
} from "../products/pack-intro-undo";
import { attributeCreditNote, attributeExternalRefund } from "../sales-facts/sales-facts.rules";
import { startOfLocalDay, tenantPeriod, tenantTodayDay } from "./calendar-date";
import {
  externalSplitWhere,
  groupSplitTax,
  noteReturnWhere,
  refundNet,
  splitTax,
  sumSplitTax,
} from "./refund-net-terms";
import { SOLD_UNITS_SELECT, type SoldUnits, answersForCost, salePieces } from "./sale-line-pieces";

/**
 * Invoiced-sales sourcing for the analytics / forecasting / COGS readers.
 *
 * Source of truth for "what sold" is INVOICED SALES, not `StockMovement
 * type:"SALE"`. B562 PR-2 (SA-136 §2): SALE rows are written again, by the
 * order stock paths (orders/order-stock.ts — create, edit, cancel, uncancel,
 * promote/demote, standing orders), but they exist for the STOCK LEDGER and
 * the cost replay: they move at order time, carry no invoice pricing, and
 * nothing before that PR has them. COGS and demand keep reading invoices,
 * which cover every flow (route deliveries are invoiced too, via
 * delivered-basis invoicing). A SALE row's `avgCostAfter` is the unchanged
 * average, so the point-in-time cost index below reads it harmlessly.
 *
 * ⚠️ Always query THROUGH `invoice.findMany`, never top-level
 * `invoiceItem.findMany`: invoice lines are created as NESTED writes, which
 * bypass the tenant extension's `data.tenantId` injection, so historical /
 * imported lines can carry `tenantId = null` — and `forTenant()` injects
 * `where.tenantId`, silently dropping every one of them. Same guard as
 * `analytics.service.ts getProductDemand` and `bookkeeping getSalesByItem`.
 *
 * Conventions (see @routeflow/pricing):
 * - units = `Number(item.qty)` AS-IS, the line's own unit: BOXES on an unsplit
 *   line of a boxed product. Cost and stock math read pieces (`salePieces`, `pieces`).
 * - revenue = `Number(item.subtotal)` — NEVER `qty × unitPrice` (re-introduces
 *   the boxed-line overcharge by unitsPerBox).
 * - Ad-hoc lines (`productId = null`) are excluded from per-product
 *   aggregates and contribute $0 to COGS.
 *
 * Known limitation: returns / credit notes are not netted out of the units or
 * COGS these LINE readers return (the two profit reports take the cost of
 * shelved credit-memo goods out themselves, `returned-cost.ts`), and their status filter
 * (`REAL_INVOICE_STATUSES`) drops DRAFT / VOID / WRITTEN_OFF invoices wholesale.
 * The revenue side is different since #2118 (plan A2): `fetchAccrualNetSales`
 * and the product demand / sales reads (`sales-facts/`, which
 * `getProductDemand` / `getProductSales` delegate to) use
 * `ACCRUAL_REVENUE_STATUSES`, which keeps WRITTEN_OFF as a sale; only the net
 * figures (`fetchAccrualNetSales`, the insights endpoints) subtract credits.
 */

/**
 * Invoice statuses that represent a real sale — mirrors the tobacco report
 * services. Uses the generated enum rather than string literals so a schema
 * change can't silently drift the filter (the sibling copies use `as any` on
 * a string array).
 */
export const REAL_INVOICE_STATUSES = {
  notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID, InvoiceStatus.WRITTEN_OFF],
};

/**
 * Revenue/net-sales predicate (B440) — WRITTEN_OFF *is* revenue at issue (bad
 * debt is a later expense, see `fetchBadDebtExpense`); only DRAFT/VOID are
 * excluded. Deliberately different from `REAL_INVOICE_STATUSES` (the units/
 * COGS-lines predicate, which excludes WRITTEN_OFF too) — do not merge them.
 */
export const ACCRUAL_REVENUE_STATUSES = {
  notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID],
} as const;

/** IF-3c: an opening balance alone. Only the credit limit uses it as it is: there a paid-back charge counts. */
export const EXCLUDE_OPENING_INVOICES_ONLY = { legacyDocumentId: null } as const;

/**
 * W-3415: `Invoice.feeForPaymentId` starts with this on an invoice that bills kept credit which was paid back before its
 * check bounced or its payment was voided. The rest is the id of that payment (or of the check kept whole as credit). A
 * returned-check fee holds the bare payment id and stays a sale.
 */
export const PAID_BACK_CHARGE_PREFIX = "paid-back:";

/**
 * IF-3c PR 23a: the sales predicate for opening-balance invoices. An invoice posted from a staged opening item carries the
 * marker `legacyDocumentId` (shape owned by legacy-import/post/opening-marker.ts); it is a receivable, not a sale. Spread this
 * into the `where` of every SALES, TAX, COMMISSION and ANALYTICS read of Invoice. Receivables, statements, aging and the
 * account block do NOT spread it: the customer still owes the money.
 *
 * W-3415: a paid-back charge is the same (owed, never a sale), so it is left out here too. The `not: null` keeps every
 * ordinary invoice in: a NULL never matches a bare NOT LIKE.
 */
export const EXCLUDE_OPENING_INVOICES = {
  ...EXCLUDE_OPENING_INVOICES_ONLY,
  NOT: { feeForPaymentId: { not: null, startsWith: PAID_BACK_CHARGE_PREFIX } },
} as const;

/**
 * IF-3c: credit notes against an opening-balance invoice come off neither net sales nor buyer spend (the invoice was never
 * counted as a sale); they still reduce the receivable. A freeform credit (invoiceId NULL) stays in: the NULL case is
 * spelled out, never left to a NOT over a nullable relation. Spread into the
 * `where` of the net-sales and buyer-spend credit-note reads.
 */
export const EXCLUDE_OPENING_CREDIT_NOTES = {
  OR: [{ invoiceId: null }, { invoice: EXCLUDE_OPENING_INVOICES }],
} as const;

/** The same predicate for a raw `FROM "Invoice"` query (unaliased table). */
export const EXCLUDE_OPENING_INVOICES_SQL = Prisma.sql`AND "legacyDocumentId" IS NULL AND ("feeForPaymentId" IS NULL OR "feeForPaymentId" NOT LIKE ${`${PAID_BACK_CHARGE_PREFIX}%`})`;

/** The same predicate for an invoice already in memory (a read by id, where there is no `where` to spread into). */
export function isOpeningInvoice(invoice: { legacyDocumentId?: string | null }): boolean {
  return invoice.legacyDocumentId != null;
}

/** W-3415: this invoice bills credit that was paid out. */
export function isPaidBackCharge(invoice: { feeForPaymentId?: string | null }): boolean {
  return !!invoice.feeForPaymentId?.startsWith(PAID_BACK_CHARGE_PREFIX);
}

/**
 * Quantities are `Decimal(10,3)`, so they round to 3dp — NOT through `roundMoney`,
 * which is 2dp and would silently truncate a fractional imported qty. Money still
 * goes through `roundMoney` per the repo's money discipline.
 */
export function roundQty(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 1000) / 1000;
}

/**
 * Narrow structural surface of `prisma.forTenant()` — callers pass the real
 * tenant-scoped client; tests pass a stub with just these models.
 */
export interface InvoicedSalesDb {
  invoice: { findMany(args: any): Promise<any[]> };
  stockMovement: { findMany(args: any): Promise<any[]> };
  product: { findMany(args: any): Promise<any[]> };
}

/**
 * Additive surface for the B440 accrual-net-sales helpers — extends
 * `InvoicedSalesDb` rather than widening it, so `fetchInvoicedSaleLines`'s own
 * (narrower) callers/stubs are untouched. Return types are `any`, matching
 * `InvoicedSalesDb`'s own convention — a stricter structural `_sum` shape
 * makes the REAL Prisma delegate (whose `.aggregate()`/`.groupBy()` return
 * types are far richer) fail assignability against this interface.
 */
export interface AccrualSalesDb extends InvoicedSalesDb {
  invoice: InvoicedSalesDb["invoice"] & {
    aggregate(args: any): Promise<any>;
    groupBy(args: any): Promise<any[]>;
  };
  creditNote: {
    aggregate(args: any): Promise<any>;
    groupBy(args: any): Promise<any[]>;
  };
  return: {
    aggregate(args: any): Promise<any>;
    groupBy(args: any): Promise<any[]>;
  };
  /** SA-1050: the bad-debt ledger, read by `fetchBadDebtExpense` (Σ preTax of the events in the window). */
  invoiceWriteOffEvent: { aggregate(args: any): Promise<any> };
}

/** One flattened invoice line of a real sale. qty/subtotal already Number()ed. */
export interface InvoicedSaleLine {
  /** null = ad-hoc "unlisted" line. */
  productId: string | null;
  /** `Number(item.qty)` as-is — normalized base units for box-split lines. */
  qty: number;
  /**
   * W-1998: `qty` in PIECES (the unit `Product.currentStock` counts), via the one
   * `toPieces` conversion. `qty` is BOXES on a box-unaware boxed line, so stock math
   * (forecasting) reads this, never `qty`.
   */
  pieces: number;
  /** The stored line and its product's pack, for its cost (`lineCost`). */
  sold: SoldUnits;
  /** `Number(item.subtotal)` — authoritative, never qty × unitPrice. */
  subtotal: number;
  productName: string | null;
  isTobacco: boolean;
  /** The sale's business date (from the parent invoice). */
  issueDate: Date;
  paidAt: Date | null;
}

export async function fetchInvoicedSaleLines(
  db: InvoicedSalesDb,
  opts: {
    from: Date;
    /** Inclusive `lte` — matches the `dateRange()` callers. */
    to: Date;
    /** Which Invoice field the window filters. Cost lookups always use issueDate. */
    dateBasis: "issueDate" | "paidAt";
    /** Default REAL_INVOICE_STATUSES; the P&L passes ACCRUAL_REVENUE_STATUSES
     *  (B440) for its COGS fetch, sharing revenue's accrual basis. */
    status?: InvoiceStatus | typeof REAL_INVOICE_STATUSES | typeof ACCRUAL_REVENUE_STATUSES;
  },
): Promise<InvoicedSaleLine[]> {
  // census: X sold lines
  const invoices = await db.invoice.findMany({
    where: {
      status: opts.status ?? REAL_INVOICE_STATUSES,
      ...EXCLUDE_OPENING_INVOICES,
      [opts.dateBasis]: { gte: opts.from, lte: opts.to },
    },
    select: {
      issueDate: true,
      paidAt: true,
      items: {
        select: {
          productId: true,
          ...SOLD_UNITS_SELECT,
          product: { select: { name: true, isTobacco: true, unitsPerBox: true } },
        },
      },
    },
  });

  const lines: InvoicedSaleLine[] = [];
  for (const inv of invoices) {
    for (const item of inv.items ?? []) {
      lines.push({
        productId: item.productId ?? null,
        qty: Number(item.qty),
        pieces: toPieces(item, item.qty, item.product?.unitsPerBox),
        sold: item,
        subtotal: Number(item.subtotal),
        productName: item.product?.name ?? null,
        isTobacco: item.product?.isTobacco ?? false,
        issueDate: inv.issueDate,
        paidAt: inv.paidAt ?? null,
      });
    }
  }
  return lines;
}

// ─── Accrual net sales (B440/B455/B456) ─────────────────────────────────────
//
// Revenue/sales is booked at ISSUE, never at PAYMENT — `getCashFlow` and the
// three other legitimate cash consumers (analytics.service.ts,
// buyer/statement.service.ts, customers.service.ts) keep reading `paidAt`;
// nothing here ever does. `gross` excludes sales tax collected (standard
// accounting) via one `total - taxAmount` subtraction — `Invoice.taxAmount`
// already folds in category/excise tax, so a second term is never needed;
// shipping and discount stay IN revenue.

export interface AccrualNetSales {
  gross: number;
  creditNotes: number;
  externalRefunds: number;
  net: number;
}

/** The three accrual-net terms as summed by a reader, before rounding. */
export type AccrualNetTerms = Omit<AccrualNetSales, "net">;

/**
 * The ONE B440 composition (#2118): each term is rounded to cents FIRST, then `net` is taken
 * from the rounded terms — never clamped (a credit-heavy window legitimately nets negative).
 * `fetchAccrualNetSales*` below and the sales-facts layer (`apps/api/src/sales-facts/`) all
 * call this, so no reader restates the arithmetic.
 */
export function netOf(terms: AccrualNetTerms): AccrualNetSales {
  const gross = roundMoney(terms.gross);
  const creditNotes = roundMoney(terms.creditNotes);
  const externalRefunds = roundMoney(terms.externalRefunds);
  return {
    gross,
    creditNotes,
    externalRefunds,
    net: roundMoney(gross - creditNotes - externalRefunds),
  };
}

/**
 * B440 credit-note term predicate: every non-VOID credit note nets, keyed on its OWN
 * `createdAt` (never `appliedAt`). Shared by `fetchAccrualNetSales*` and the sales-facts
 * readers so the two can never drift (L-167).
 */
export const ACCRUAL_CREDIT_NOTE_FILTER = {
  status: { not: CreditNoteStatus.VOID },
} as const;

/**
 * B455 return term predicate: only EXTERNAL_REFUND-method returns net here, keyed on
 * `refundedAt` — a CREDIT_NOTE-method return is already netted through its credit note.
 */
export const EXTERNAL_REFUND_FILTER = { refundMethod: "EXTERNAL_REFUND" } as const;

/**
 * The filter for a REAL-INSTANT column (`CreditNote.createdAt`, `Return.refundedAt`, `Invoice.writtenOffAt`) given the report's
 * calendar-day `window` (the one the calendar columns use). With the tenant's zone it is that period's `instants` (SA-906,
 * `tenantPeriod`): a credit at 23:30 local on the last day stays in that window, one at 22:00 local the day before stays out.
 * No zone = the window as given (today's UTC behaviour exactly). The all-time sentinel (year 9999) has no day arithmetic: its
 * instant end is now.
 */
export function eventWindowOf(
  window: { gte: Date; lte: Date },
  timeZone?: string | null,
  now: Date = new Date(),
): { gte: Date; lte?: Date; lt?: Date } {
  if (!timeZone) return window;
  const fromDay = window.gte.toISOString().slice(0, 10);
  if (window.lte.getUTCFullYear() >= 9999) {
    return { gte: startOfLocalDay(fromDay, timeZone), lte: now };
  }
  return tenantPeriod({ fromDay, toDay: window.lte.toISOString().slice(0, 10) }, timeZone, now)
    .instants;
}

/** Inclusive date window — `lte` matches the `dateRange()` callers. */
export interface AccrualWindow {
  gte: Date;
  lte: Date;
}

/**
 * Accrual net sales for one tenant-window: `net = gross - creditNotes -
 * externalRefunds`, never clamped (a CN-heavy period legitimately nets
 * negative). Every component is keyed on its OWN event date — issueDate for
 * the invoice, `createdAt` for the credit note (never `appliedAt`, a
 * settlement event — the same trap as `paidAt`), `refundedAt` for the return
 * — never `paidAt` anywhere in this function.
 */
export async function fetchAccrualNetSales(
  db: AccrualSalesDb,
  // B440 fix-round finding 2: fails CLOSED, not ambient. `forTenant()` under
  // a null tenant context returns the UNSCOPED client, so relying on it
  // alone to inject `where.tenantId` would sum across every tenant; every
  // caller must resolve a non-null tenantId (throw if null) and this
  // function puts it in every where-clause explicitly.
  tenantId: string,
  window: AccrualWindow,
  opts?: { customerId?: string; timeZone?: string | null },
): Promise<AccrualNetSales> {
  const customerFilter = opts?.customerId ? { customerId: opts.customerId } : {};
  const eventWindow = eventWindowOf(window, opts?.timeZone); // credits and refunds are instants (SA-906)

  const [invoiceAgg, creditNoteAgg, returnAgg, externalTax, noteReturnTax] = await Promise.all([
    // census: X net sales
    db.invoice.aggregate({
      where: {
        tenantId,
        status: ACCRUAL_REVENUE_STATUSES,
        ...EXCLUDE_OPENING_INVOICES,
        issueDate: window,
        ...customerFilter,
      },
      _sum: { total: true, taxAmount: true },
    }),
    // TODO B459 (returns-in-orders lane): once CreditNote.taxAmount ships,
    // subtract (amount - taxAmount) here instead of amount — a freeform/
    // lump-sum credit (no line selected) has no cap tying it to an invoice
    // figure and may include tax in practice; a line-based credit is
    // provably pre-tax (UI caps each line at InvoiceItem.subtotal). A CN
    // issued against an invoice that is LATER voided/written-off is still
    // counted here as-is — netting a credit note's own lifecycle against a
    // separate invoice status change is out of this helper's scope.
    db.creditNote.aggregate({
      where: {
        tenantId,
        createdAt: eventWindow,
        ...ACCRUAL_CREDIT_NOTE_FILTER,
        ...EXCLUDE_OPENING_CREDIT_NOTES,
        ...customerFilter,
      },
      _sum: { amount: true },
    }),
    // `refundMethod` is load-bearing: a CN-method return is already netted via the CreditNote read above. SA-840: a
    // refund returns the tax too; the two reads after this one take that tax back out (see refund-net-terms.ts).
    db.return.aggregate({
      where: { tenantId, ...EXTERNAL_REFUND_FILTER, refundedAt: eventWindow, ...customerFilter },
      _sum: { refundAmount: true },
    }),
    sumSplitTax(
      db,
      externalSplitWhere({
        tenantId,
        ...EXTERNAL_REFUND_FILTER,
        refundedAt: eventWindow,
        ...customerFilter,
      }),
    ),
    sumSplitTax(db, noteReturnWhere({ tenantId, refundedAt: eventWindow, ...customerFilter })),
  ]);

  const sumTotal = Number(invoiceAgg._sum.total ?? 0);
  const sumTaxAmount = Number(invoiceAgg._sum.taxAmount ?? 0);
  return netOf({
    gross: sumTotal - sumTaxAmount,
    creditNotes: Number(creditNoteAgg._sum.amount ?? 0) - noteReturnTax,
    externalRefunds: Number(returnAgg._sum.refundAmount ?? 0) - externalTax,
  });
}

/** Per-customer accrual net sales for one tenant-window — union of customers
 *  appearing in any of the three underlying reads. */
export async function fetchAccrualNetSalesByCustomer(
  db: AccrualSalesDb,
  tenantId: string,
  window: AccrualWindow,
  opts?: { timeZone?: string | null },
): Promise<Map<string, AccrualNetSales>> {
  const eventWindow = eventWindowOf(window, opts?.timeZone); // credits and refunds are instants (SA-906)
  const [invoiceRows, creditNoteRows, returnRows, externalTax, noteReturnTax] = await Promise.all([
    // census: X net sales by customer
    db.invoice.groupBy({
      by: ["customerId"],
      where: {
        tenantId,
        status: ACCRUAL_REVENUE_STATUSES,
        ...EXCLUDE_OPENING_INVOICES,
        issueDate: window,
      },
      _sum: { total: true, taxAmount: true },
    }),
    db.creditNote.groupBy({
      by: ["customerId"],
      where: {
        tenantId,
        createdAt: eventWindow,
        ...ACCRUAL_CREDIT_NOTE_FILTER,
        ...EXCLUDE_OPENING_CREDIT_NOTES,
      },
      _sum: { amount: true },
    }),
    db.return.groupBy({
      by: ["customerId"],
      where: { tenantId, ...EXTERNAL_REFUND_FILTER, refundedAt: eventWindow },
      _sum: { refundAmount: true },
    }),
    groupSplitTax(
      db,
      externalSplitWhere({ tenantId, ...EXTERNAL_REFUND_FILTER, refundedAt: eventWindow }),
    ),
    groupSplitTax(db, noteReturnWhere({ tenantId, refundedAt: eventWindow })),
  ]);

  const gross = new Map<string, number>();
  for (const row of invoiceRows) {
    gross.set(row.customerId, Number(row._sum.total ?? 0) - Number(row._sum.taxAmount ?? 0));
  }
  const creditNotes = new Map<string, number>();
  for (const row of creditNoteRows) {
    creditNotes.set(row.customerId, Number(row._sum.amount ?? 0));
  }
  const externalRefunds = new Map<string, number>();
  for (const row of returnRows) {
    externalRefunds.set(row.customerId, Number(row._sum.refundAmount ?? 0));
  }

  // SA-840: the tax a refund returned comes off the credit terms (a customer may appear here by that tax alone)
  for (const [id, tax] of noteReturnTax) creditNotes.set(id, (creditNotes.get(id) ?? 0) - tax);
  for (const [id, tax] of externalTax)
    externalRefunds.set(id, (externalRefunds.get(id) ?? 0) - tax);

  const customerIds = new Set([...gross.keys(), ...creditNotes.keys(), ...externalRefunds.keys()]);
  const result = new Map<string, AccrualNetSales>();
  for (const customerId of customerIds) {
    result.set(
      customerId,
      netOf({
        gross: gross.get(customerId) ?? 0,
        creditNotes: creditNotes.get(customerId) ?? 0,
        externalRefunds: externalRefunds.get(customerId) ?? 0,
      }),
    );
  }
  return result;
}

/** The row readers below also page the credit-note and return rows (a separate, wider surface than `AccrualSalesDb`). */
export interface AccrualNetRowsDb extends AccrualSalesDb {
  creditNote: AccrualSalesDb["creditNote"] & { findMany(args: any): Promise<any[]> };
  return: AccrualSalesDb["return"] & { findMany(args: any): Promise<any[]> };
}

/** One bucket of the row-based net-sales reader: the three accrual terms plus the invoice count. */
export interface AccrualNetBucket extends AccrualNetSales {
  orderCount: number;
}

export interface AccrualNetRowsOptions {
  /** The tenant's IANA zone (null = UTC): credit notes and refunds are instants and bucket by their LOCAL day. */
  timeZone?: string | null;
  /**
   * Main-analytics tobacco switch (SA-859 rule 3), on the pre-tax basis: the tobacco lines' `subtotal` leave the gross; the
   * tobacco-attributed share of each line-based credit note and inline return leaves those terms (the shared
   * `attributeCreditNote` / `attributeExternalRefund`). A freeform credit (no lines) cannot be attributed and stays in the
   * figure: the conservative reading, it never inflates the main revenue. Never set for Bookkeeping / P&L.
   */
  excludeTobacco?: boolean;
}

/**
 * Row-based sibling of `fetchAccrualNetSales*` (SA-859, row 2126): the SAME three predicates and the ONE `netOf`
 * composition, with the rows bucketed by `keyOf` in JS (three reads total, never one call per bucket). Invoices
 * carry a calendar `issueDate` (their bucket is read from it); credit notes (`createdAt`) and external refunds
 * (`refundedAt`) are instants and are handed to `keyOf` as their tenant-local calendar day.
 */
async function fetchAccrualNetRows(
  db: AccrualNetRowsDb,
  tenantId: string,
  window: AccrualWindow,
  keyOf: (src: {
    customerId: string;
    day: string;
    kind: "invoice" | "credit" | "refund";
  }) => string,
  opts: AccrualNetRowsOptions = {},
): Promise<Map<string, AccrualNetBucket>> {
  const tobacco = !!opts.excludeTobacco;
  // SA-869: credits and refunds are instants, so with a zone they are WINDOWED on the tenant-local day (not only bucketed
  // on it): a credit at 23:30 local on the last day stays in that window, one at 22:00 local the day before the window stays
  // out. Invoices keep their calendar issueDate window. No zone = the window as given. The all-time sentinel (year 9999) has
  // no day arithmetic: its instant end is now.
  const eventWindow = eventWindowOf(window, opts.timeZone);
  const [invoices, creditNotes, returns, noteReturns] = await Promise.all([
    // census: X net sales rows
    db.invoice.findMany({
      where: {
        tenantId,
        status: ACCRUAL_REVENUE_STATUSES,
        ...EXCLUDE_OPENING_INVOICES,
        issueDate: window,
      },
      select: {
        customerId: true,
        issueDate: true,
        total: true,
        taxAmount: true,
        ...(tobacco
          ? { items: { select: { subtotal: true, product: { select: { isTobacco: true } } } } }
          : {}),
      },
    }),
    db.creditNote.findMany({
      where: {
        tenantId,
        createdAt: eventWindow,
        ...ACCRUAL_CREDIT_NOTE_FILTER,
        ...EXCLUDE_OPENING_CREDIT_NOTES,
      },
      select: {
        customerId: true,
        createdAt: true,
        amount: true,
        ...(tobacco
          ? {
              items: { select: { invoiceItemId: true, amount: true } },
              invoice: {
                select: {
                  items: {
                    select: { id: true, productId: true, product: { select: { isTobacco: true } } },
                  },
                },
              },
            }
          : {}),
      },
    }),
    db.return.findMany({
      where: { tenantId, ...EXTERNAL_REFUND_FILTER, refundedAt: eventWindow },
      select: {
        customerId: true,
        refundedAt: true,
        refundAmount: true,
        creditSubtotal: true,
        ...(tobacco ? { kind: true, items: { select: { productId: true, subtotal: true } } } : {}),
      },
    }),
    // SA-840: the frozen tax of the store-credit refunds minted in the window (their notes net it in, gross)
    db.return.findMany({
      where: noteReturnWhere({ tenantId, refundedAt: eventWindow }),
      select: { customerId: true, refundedAt: true, creditTax: true, creditCategoryTax: true },
    }),
  ]);

  const tobaccoProducts = new Set<string>();
  if (tobacco) {
    const ids = new Set<string>();
    for (const r of returns)
      for (const it of r.items ?? []) if (it.productId) ids.add(it.productId);
    if (ids.size > 0) {
      const found = await db.product.findMany({
        where: { id: { in: [...ids] } },
        select: { id: true, isTobacco: true },
      });
      for (const pr of found) if (pr.isTobacco) tobaccoProducts.add(pr.id);
    }
  }

  type Acc = { gross: number; creditNotes: number; externalRefunds: number; orderCount: number };
  const acc = new Map<string, Acc>();
  const at = (key: string): Acc => {
    let a = acc.get(key);
    if (!a) acc.set(key, (a = { gross: 0, creditNotes: 0, externalRefunds: 0, orderCount: 0 }));
    return a;
  };
  const dayOf = (d: Date) => tenantTodayDay(opts.timeZone ?? null, d);

  for (const inv of invoices) {
    const a = at(
      keyOf({
        customerId: inv.customerId,
        day: new Date(inv.issueDate).toISOString().slice(0, 10),
        kind: "invoice",
      }),
    );
    let gross = Number(inv.total ?? 0) - Number(inv.taxAmount ?? 0);
    if (tobacco) {
      for (const it of inv.items ?? [])
        if (it.product?.isTobacco) gross -= Number(it.subtotal ?? 0);
    }
    a.gross += gross;
    a.orderCount += 1;
  }
  for (const cn of creditNotes) {
    const a = at(
      keyOf({ customerId: cn.customerId, day: dayOf(new Date(cn.createdAt)), kind: "credit" }),
    );
    let amount = Number(cn.amount ?? 0);
    if (tobacco && cn.items?.length) {
      const lineProduct = new Map<string, string | null>();
      const tobaccoLine = new Set<string>();
      for (const it of cn.invoice?.items ?? []) {
        lineProduct.set(it.id, it.productId ?? null);
        if (it.product?.isTobacco && it.productId) tobaccoLine.add(it.productId);
      }
      const split = attributeCreditNote(
        {
          amount: Number(cn.amount),
          items: cn.items.map((i: any) => ({
            invoiceItemId: i.invoiceItemId,
            amount: Number(i.amount),
          })),
        },
        lineProduct,
      );
      for (const [productId, share] of split.byProduct)
        if (tobaccoLine.has(productId)) amount -= share;
    }
    a.creditNotes += amount;
  }
  for (const rt of returns) {
    const a = at(
      keyOf({ customerId: rt.customerId, day: dayOf(new Date(rt.refundedAt)), kind: "refund" }),
    );
    let amount = refundNet(rt);
    if (tobacco) {
      const split = attributeExternalRefund({
        kind: rt.kind,
        refundAmount: refundNet(rt),
        items: (rt.items ?? []).map((i: any) => ({
          productId: i.productId,
          subtotal: i.subtotal == null ? null : Number(i.subtotal),
        })),
      });
      for (const [productId, share] of split.byProduct)
        if (tobaccoProducts.has(productId)) amount -= share;
    }
    a.externalRefunds += amount;
  }
  for (const rt of noteReturns) {
    const tax = splitTax(rt);
    if (!tax || !rt.refundedAt) continue;
    at(
      keyOf({ customerId: rt.customerId, day: dayOf(new Date(rt.refundedAt)), kind: "credit" }),
    ).creditNotes -= tax;
  }

  const out = new Map<string, AccrualNetBucket>();
  for (const [key, a] of acc) out.set(key, { ...netOf(a), orderCount: a.orderCount });
  return out;
}

/**
 * Accrual net sales per period (SA-859): `groupBy` "month" (YYYY-MM) or "day" (YYYY-MM-DD). The dashboard revenue trend
 * reads this, so it can never disagree with Bookkeeping's `fetchAccrualNetSales` for the same window.
 */
export async function fetchAccrualNetSalesByPeriod(
  db: AccrualNetRowsDb,
  tenantId: string,
  window: AccrualWindow,
  opts: AccrualNetRowsOptions & { groupBy?: string } = {},
): Promise<Map<string, AccrualNetBucket>> {
  const width = opts.groupBy === "month" ? 7 : 10;
  return fetchAccrualNetRows(db, tenantId, window, (src) => src.day.slice(0, width), opts);
}

/** The whole window as ONE bucket (the gross-margin card's revenue; SA-869 MUST 3). */
export async function fetchAccrualNetSalesTotal(
  db: AccrualNetRowsDb,
  tenantId: string,
  window: AccrualWindow,
  opts: AccrualNetRowsOptions = {},
): Promise<AccrualNetBucket> {
  const all = await fetchAccrualNetRows(db, tenantId, window, () => "all", opts);
  return (
    all.get("all") ?? { ...netOf({ gross: 0, creditNotes: 0, externalRefunds: 0 }), orderCount: 0 }
  );
}

/** Row-based per-customer accrual net sales with the invoice count (for the dashboard's top customers; SA-859). */
export async function fetchAccrualNetSalesByCustomerRows(
  db: AccrualNetRowsDb,
  tenantId: string,
  window: AccrualWindow,
  opts: AccrualNetRowsOptions = {},
): Promise<Map<string, AccrualNetBucket>> {
  return fetchAccrualNetRows(db, tenantId, window, (src) => src.customerId, opts);
}

/**
 * Bad-debt expense (B456, SA-1050 rule 4): the PRE-TAX share of what was written off inside `window`, keyed on the
 * accounting moment, NEVER `issueDate` (a write-off can land in a period long after the sale). Uncollected sales tax is
 * a liability reversal, not an expense (owner ruling 2026-09-15), so only the pre-tax share counts.
 *
 *  - The LEDGER term: Σ `preTax` of the `InvoiceWriteOffEvent` rows whose `at` is in the window. A write-off adds its
 *    row and a reinstate adds the exact negative (SA-1050 rule 2), so a closed month never moves. An UNDATED write-off
 *    (imported) is in no window, so its part of the take-back is left out as well (W-3625, amends rule 6): no month
 *    carried that expense, and the invoice is already a sale here.
 *  - The LEGACY term (goes in PR-6, after the owner's prod backfill and a census of 0): WRITTEN_OFF invoices with
 *    `writtenOffAt` in the window and NO event, `badDebtPreTax` of their confirmed balance, rounded PER INVOICE (the
 *    old sum-then-round could read half a cent differently: three invoices of 10.70, tax 0.70, 0.03 paid each, were
 *    29.92 and are 29.91). `paid` sums only CONFIRMED (PAID) payments: a VOIDed (bounced) or DRAFT payment row is not
 *    recovered money; a credit-note application counts (`applyCreditInTx` writes a CONFIRMED `method:CREDIT_NOTE` row).
 */
export async function fetchBadDebtExpense(
  db: AccrualSalesDb,
  tenantId: string,
  window: AccrualWindow,
  opts?: { timeZone?: string | null },
): Promise<number> {
  return (await fetchBadDebtTotals(db, tenantId, window, opts)).preTax;
}

/** The period's bad-debt figures (662 S1). All of them are signed the way the ledger holds them. */
export interface BadDebtTotals {
  /** Σ `amount` of the WRITE_OFF events in the window, plus the legacy invoices' unpaid balance. */
  writtenOff: number;
  /** Σ of the REINSTATE events in the window, shown positive (the ledger holds them as negatives), undated part left out. */
  reinstated: number;
  /** `writtenOff - reinstated`. */
  net: number;
  /** The pre-tax share of `net`: what `fetchBadDebtExpense` returns. */
  preTax: number;
  /** `net - preTax`: the sales tax inside the written-off balances. A figure only; nothing is posted. */
  salesTax: number;
}

/**
 * The ONE bad-debt period formula (662 S1, SA-1050 rule 9): `fetchBadDebtExpense` is its `.preTax`, and the Bad Debts
 * report prints the rest. The ledger terms read the events' snapshots (`at` in the window, tenant-scoped); the legacy
 * term (until PR-6) reads WRITTEN_OFF invoices with no event, rounded PER INVOICE, as `fetchBadDebtExpense` always did.
 */
export async function fetchBadDebtTotals(
  db: AccrualSalesDb,
  tenantId: string,
  window: AccrualWindow,
  opts?: { timeZone?: string | null },
): Promise<BadDebtTotals> {
  const eventWindow = eventWindowOf(window, opts?.timeZone); // an instant (SA-906)
  const [ledger, writeOffs, reinstates, undated, legacy] = await Promise.all([
    db.invoiceWriteOffEvent.aggregate({
      where: { tenantId, at: eventWindow },
      _sum: { preTax: true },
    }),
    db.invoiceWriteOffEvent.aggregate({
      where: { tenantId, at: eventWindow, kind: "WRITE_OFF" },
      _sum: { amount: true },
    }),
    db.invoiceWriteOffEvent.aggregate({
      where: { tenantId, at: eventWindow, kind: "REINSTATE" },
      _sum: { amount: true },
    }),
    // the undated write-offs whose FIRST take-back is in the window (a later one takes back a dated write-off)
    db.invoiceWriteOffEvent.aggregate({
      where: {
        tenantId,
        at: null,
        invoice: {
          writeOffEvents: {
            some: { kind: "REINSTATE", at: eventWindow },
            none: { kind: "REINSTATE", at: { lt: eventWindow.gte } },
          },
        },
      },
      _sum: { amount: true, preTax: true },
    }),
    // census: I bad debt: a write-off after cutover is a real expense (lead 12-06)
    db.invoice.findMany({
      where: {
        tenantId,
        status: InvoiceStatus.WRITTEN_OFF,
        writtenOffAt: eventWindow,
        writeOffEvents: { none: {} },
      },
      select: {
        total: true,
        taxAmount: true,
        payments: { where: CONFIRMED_PAYMENT, select: { amount: true } },
      },
    }),
  ]);

  let preTax = roundMoney(Number(ledger?._sum?.preTax ?? 0) + Number(undated?._sum?.preTax ?? 0));
  let writtenOff = roundMoney(Number(writeOffs?._sum?.amount ?? 0));
  const reinstated = roundMoney(
    -Number(reinstates?._sum?.amount ?? 0) - Number(undated?._sum?.amount ?? 0),
  );
  for (const inv of legacy) {
    const paid = (inv.payments ?? []).reduce((s: number, p: any) => s + Number(p.amount ?? 0), 0);
    // Fable review of #791: an overpaid write-off (paid > total) must never contribute a NEGATIVE expense:
    // clamp at 0, same as every other balance computation in this file.
    const unpaid = Math.max(0, roundMoney(Number(inv.total ?? 0) - paid));
    preTax = roundMoney(preTax + badDebtPreTax(unpaid, inv.total, inv.taxAmount));
    writtenOff = roundMoney(writtenOff + unpaid);
  }
  const net = roundMoney(writtenOff - reinstated);
  return { writtenOff, reinstated, net, preTax, salesTax: roundMoney(net - preTax) };
}

/** Distinct non-null productIds of a line set (cost-resolver input). */
export function soldProductIds(lines: { productId: string | null }[]): string[] {
  return [...new Set(lines.map((l) => l.productId).filter((x): x is string => x != null))];
}

// ─── Point-in-time COGS estimation ──────────────────────────────────────────
//
// Invoice lines carry no unit cost, so COGS is an ESTIMATE: each line is
// costed at the product's point-in-time average cost — the `avgCostAfter`
// snapshot of the latest StockMovement (any type) whose `effectiveAt` is at or
// before the sale's issueDate. This is the exact pattern the schema comment on
// StockMovement documents ("Point-in-time average cost = avgCostAfter of the
// latest movement <= T"), and it is stable: a future restock never restates a
// past period. B562: `effectiveAt` (the accounting date), not `createdAt` (the
// write-once insertion time) — a backdated receipt sits at its own date. FIFO/LIFO/LAST_COST cannot be honored retroactively — this is an
// AVCO-style estimate regardless of the product's costing method.

/** productId → ascending `[{ t: epochMs, cost, … }]` built from avgCostAfter snapshots at `effectiveAt`. */
export type CostIndex = Map<string, ({ t: number } & StoredCost)[]>;

const COST_ROW_SELECT = {
  productId: true,
  effectiveAt: true,
  createdAt: true,
  avgCostAfter: true,
  notes: true,
} as const;

/** Pure: group + sort snapshot rows (rows with null avgCostAfter are skipped). */
export function buildCostIndex(
  rows: {
    productId: string;
    effectiveAt: Date;
    createdAt: Date;
    avgCostAfter: unknown;
    notes?: string | null;
  }[],
): CostIndex {
  const index: CostIndex = new Map();
  for (const r of rows) {
    if (r.avgCostAfter == null) continue;
    const arr = index.get(r.productId) ?? [];
    arr.push({
      t: r.effectiveAt.getTime(),
      cost: Number(r.avgCostAfter),
      writtenAt: r.createdAt,
      byAnswer: PACK_ANSWER_COST_NOTE.test(r.notes ?? ""),
    });
    index.set(r.productId, arr);
  }
  for (const arr of index.values()) arr.sort((a, b) => a.t - b.t);
  return index;
}

/** Pure: binary search — latest snapshot with `t <= at` (inclusive); null when none. */
function costRowAt(index: CostIndex, productId: string, at: Date): StoredCost | null {
  const arr = index.get(productId);
  if (!arr || arr.length === 0) return null;
  const t = at.getTime();
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].t <= t) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans >= 0 ? arr[ans] : null;
}

/** The cost of `costRowAt`, as stored. */
export const costAt = (index: CostIndex, productId: string, at: Date): number | null =>
  costRowAt(index, productId, at)?.cost ?? null;

export interface ProductCostFacts {
  costingMethod: CostingMethod;
  standardCost: unknown;
  averageCost: unknown;
}

/**
 * Fallback ladder for a line's estimated unit cost at `at`:
 *   1. point-in-time snapshot (`costAt`)
 *   2. the one effective unit cost (`effectiveUnitCost`, B1610): STANDARD → standardCost, else current averageCost
 *   3. 0 (no cost basis at all — contributes nothing to COGS)
 */
export function resolveUnitCost(
  index: CostIndex,
  productId: string,
  at: Date,
  facts: ProductCostFacts | undefined,
): number {
  const snapshot = costAt(index, productId, at);
  if (snapshot != null) return snapshot;
  if (!facts) return 0;
  return effectiveUnitCost(facts) ?? 0;
}

/** What goods usually cost of what they sell for: 80 %, the middle of a margin from 0 to 40 %. */
const USUAL_COST_SHARE = 0.8;

/**
 * W-1999: what one sold line cost, at the cost in force on its sale day (`soldLineCost`); with no cost from that day, at
 * today's. Both profit reports and `returnedCost` price a line here. A bare line of a product nobody answered for may be
 * loose pieces sold before its pack was set, so it stays at its qty: nothing on record says it was boxes.
 */
export function lineCost(
  line: { productId: string; issueDate: Date; sold: SoldUnits },
  index: CostIndex,
  facts: Map<string, ProductCostFacts>,
  intros: Map<string, PackIntroRow[]>,
): number {
  const { productId, issueDate, sold } = line;
  const row = costRowAt(index, productId, issueDate);
  const unit = resolveUnitCost(index, productId, issueDate, facts.get(productId));
  const costSince = (since: Date) => {
    const answers = answersForCost(sold, intros.get(productId) ?? [], since);
    const pieces = salePieces(sold, answers, answers.length > 0 ? undefined : null);
    return row ? soldLineCost(pieces, row, costAnswersIn(answers)) : pieces * unit;
  };
  const cost = costSince(sold.createdAt);
  const sale = Number(sold.subtotal);
  if (sold.boxes == null && sold.pieces == null && !sold.unitLabel?.trim()) {
    // Nothing on a bare line says what its stored cost counts: of the two readings, the one nearer to a usual cost.
    const asStored = Number(sold.qty) * unit;
    const off = (c: number) => Math.abs(c - USUAL_COST_SHARE * sale);
    return off(cost) < off(asStored) ? cost : asStored;
  }
  // Any other line at over twice what it sold for got its pack in a later edit: the answers up to that edit count too.
  const later = costSince(sold.updatedAt);
  return cost > 2 * sale && later <= sale && 2 * later > sale ? later : cost;
}

/**
 * Pure: Σ `lineCost` over lines, each costed at its own issueDate. `intros` are the products' pack answers
 * (`packIntrosByProduct`). Ad-hoc lines (productId = null) contribute $0. Caller wraps in roundMoney.
 */
export function estimateCogs(
  lines: Pick<InvoicedSaleLine, "productId" | "sold" | "issueDate" | "isTobacco">[],
  index: CostIndex,
  facts: Map<string, ProductCostFacts>,
  intros: Map<string, PackIntroRow[]>,
  opts?: { excludeTobacco?: boolean },
): number {
  let total = 0;
  for (const line of lines) {
    const { productId, issueDate, sold } = line;
    if (!productId) continue;
    if (opts?.excludeTobacco && line.isTobacco) continue;
    total += lineCost({ productId, issueDate, sold }, index, facts, intros);
  }
  return total;
}

/**
 * One bounded snapshot query for exactly the sold products. Snapshot volume grows
 * with order stock events since B562 PR-2 (SALE rows carry `avgCostAfter`), not only restocks;
 * if a tenant ever makes it heavy, the escape hatch is a raw
 * `DISTINCT ON (productId)` lateral query — not built until needed.
 */
export async function fetchCostIndex(
  db: InvoicedSalesDb,
  productIds: string[],
  until: Date,
): Promise<CostIndex> {
  if (productIds.length === 0) return new Map();
  const rows = await db.stockMovement.findMany({
    where: {
      productId: { in: productIds },
      avgCostAfter: { not: null },
      effectiveAt: { lte: until },
    },
    select: COST_ROW_SELECT,
    // Ties on effectiveAt keep insertion order (buildCostIndex's sort is stable).
    orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  return buildCostIndex(rows);
}

/**
 * W-1498: the cost index for ONE product, bounded to the days it will be asked about: the last
 * snapshot strictly before `from` (the one still in force on `from`) plus every snapshot from
 * `from` to `until`. `costAt` on any day in [from, until] answers exactly as
 * `fetchCostIndex(…, until)` would (same order, same ties), without reading the whole history,
 * which grows by one row per sale.
 */
export async function fetchCostIndexBetween(
  db: {
    stockMovement: { findMany(args: any): Promise<any[]>; findFirst(args: any): Promise<any> };
  },
  productId: string,
  from: Date,
  until: Date,
): Promise<CostIndex> {
  const select = COST_ROW_SELECT;
  const [opening, span] = await Promise.all([
    db.stockMovement.findFirst({
      where: { productId, avgCostAfter: { not: null }, effectiveAt: { lt: from } },
      select,
      orderBy: [{ effectiveAt: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    }),
    db.stockMovement.findMany({
      where: { productId, avgCostAfter: { not: null }, effectiveAt: { gte: from, lte: until } },
      select,
      orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    }),
  ]);
  return buildCostIndex([...(opening ? [opening] : []), ...span]);
}

/** Cost-fallback facts for the sold products, keyed by product id. */
export async function fetchProductCostFacts(
  db: InvoicedSalesDb,
  productIds: string[],
): Promise<Map<string, ProductCostFacts>> {
  if (productIds.length === 0) return new Map();
  const products = await db.product.findMany({
    where: { id: { in: productIds } },
    select: { id: true, costingMethod: true, standardCost: true, averageCost: true },
  });
  return new Map(
    products.map((p) => [
      p.id,
      { costingMethod: p.costingMethod, standardCost: p.standardCost, averageCost: p.averageCost },
    ]),
  );
}

/**
 * W-1498: the piece cost KNOWN at `at`: the point-in-time snapshot, else STANDARD `standardCost`
 * (`standardUnitCost`, the STANDARD half of the one cost rule, B1610), else null. Unlike `resolveUnitCost` there is no current-average fallback and no 0: a margin
 * built on today's average, or on a free product, would be a guess. A value <= 0 or non-finite is
 * unknown.
 */
export function knownPieceCostAt(
  index: CostIndex,
  productId: string,
  at: Date,
  facts: ProductCostFacts | undefined,
): number | null {
  const snapshot = costAt(index, productId, at);
  const value = snapshot != null ? snapshot : facts ? standardUnitCost(facts) : null;
  return value != null && Number.isFinite(value) && value > 0 ? value : null;
}
