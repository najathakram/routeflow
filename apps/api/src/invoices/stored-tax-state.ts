import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import {
  inferredGoodsFlatRate,
  roundMoney,
  type DiscountTaxBase,
  type MoneyLike,
  type SummedInvoiceTotals,
  type SumInvoiceTotalsOptions,
} from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { sumInvoiceTotalsStrict } from "../common/money-invariants.util";
import { discountModeOf, type DiscountModeDoc } from "../common/discount-tax-mode";
import { configuredTaxRateFraction } from "../common/tax-rate";
import { isNsfLine } from "./nsf-line";

/**
 * SA-814 R5-2: ONE guard for "can this invoice's stored lines reproduce its stored tax?". Every path that
 * re-derives an invoice's tax from rows already in the database (price adjustment, the DRAFT items edit and
 * the header-only discount / shipping PATCH) asks here first. A row whose rates cannot reproduce the stored
 * tax must never be re-taxed silently: the recompute (`Σ subtotal × taxRate`) would write the regular tax as
 * $0 (a legacy invoice stored at rate 0 with a real header tax) or move it by the rounding the Decimal(5,4)
 * rate column leaves behind (B296). Either the inferred flat rate (B294) is VERIFIED and is stamped first, or
 * the path refuses with 409 INVOICE_TAX_STATE_STALE and writes nothing.
 *
 * This file is the only place in `invoices/**` that runs `sumInvoiceTotals*` over STORED rows (the structural
 * pin is stored-tax-state.spec.ts); callers use the verdict's `totals`.
 */

/** The stored line facts the verdict reads (a Prisma row, or a test double). */
export type StoredTaxLine = {
  orderItemId?: string | null;
  subtotal?: MoneyLike | null;
  taxRate?: MoneyLike | null;
  categoryTaxAmount?: MoneyLike | null;
  systemKind?: string | null;
  description?: string | null;
};

/**
 * Which kind of invoice refused, echoed as `path` in the 409 body so a client picks its copy (SA-814g): an
 * order-linked DRAFT, a manual DRAFT, or an ISSUED invoice (whatever recompute asked). The values and the copy
 * mirror `INVOICE_TAX_STATE_STALE_*` in @routeflow/types (web and mobile read those).
 */
export type TaxStateStalePath = "DRAFT_ORDER" | "DRAFT_MANUAL" | "ISSUED";

/** The copy for each path: the 409's `message` (mobile shows it as sent); web's table carries the same sentences. */
export const TAX_STATE_STALE_COPY: Record<TaxStateStalePath, string> = {
  DRAFT_ORDER:
    "This draft's tax was saved by an older version and can't be recalculated safely. Create it again from the order, or contact support.",
  DRAFT_MANUAL:
    "This draft's tax was saved by an older version and can't be recalculated safely. Create the draft again, or contact support.",
  ISSUED:
    "This invoice's stored tax can't be recalculated safely. Issue a credit memo or contact support.",
};

/**
 * B1659 PR-K (quick-1430): a KEPT hand-added fee row's own totals: its stored subtotal, rate and levy, summed by the
 * strict builder the invoice editor's save calls. The order's tax is never re-derived here (rows in `feeRows` only).
 */
export const keptFeeTotals = (
  feeRows: ReadonlyArray<StoredTaxLine>,
  isTaxExempt: boolean,
  discountBase: DiscountTaxBase,
): SummedInvoiceTotals =>
  sumInvoiceTotalsStrict(feeRows, { discount: 0, shipping: 0, isTaxExempt, discountBase });

/** The copy key of an invoice: DRAFT is order-linked (orderId set) or manual; anything else is issued. */
export function stalePathOf(inv: { status?: unknown; orderId?: unknown }): TaxStateStalePath {
  if (inv.status !== InvoiceStatus.DRAFT) return "ISSUED";
  return inv.orderId ? "DRAFT_ORDER" : "DRAFT_MANUAL";
}

/** The 409 every recompute path throws for a stale tax state (one body shape: code, message, path). */
export function staleTaxStateError(path: TaxStateStalePath): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.INVOICE_TAX_STATE_STALE,
    message: TAX_STATE_STALE_COPY[path],
    path,
  });
}

/**
 * SA-814g: an ORDER-LINKED invoice's tax is the order's tax ALLOCATED across the n non-VOID invoices cut from
 * it, while its lines are re-taxed at the rate stored on them (4 places). A correct order-derived invoice
 * can therefore sit this far from `Σ subtotal x rate`. The SA's derivation: a non-largest share is
 * `round(T x g / S)` and drifts from the lines' figure by < 1.5 cents, so by at most 1 cent after rounding to
 * cents; the largest share also takes the allocation remainder, at most floor((n + 1) / 2) cents; a lone
 * `regularTaxShare` cut is at most 1 cent. The maximum is ceil(n / 2) cents. The ONE bound; a manual invoice
 * (no order) keeps half a cent.
 */
export const orderAllocationToleranceCents = (siblings: number): number =>
  Math.ceil(Math.max(1, siblings) / 2);

const toCents = (v: unknown): number => Math.round(roundMoney(Number(v ?? 0)) * 100);

/** True when two money figures differ by more than `toleranceCents` plus half a cent (both cents-rounded first, L-170). */
export const differsBeyond = (a: unknown, b: unknown, toleranceCents: number): boolean =>
  Math.abs(toCents(a) - toCents(b)) > toleranceCents + 0.5;

/**
 * How many non-VOID invoices share this invoice's order allocation (>= 1, itself included), or null for an
 * invoice with no order (manual-only: its tax is its own lines', no allocation). `orderInvoiceCount` is read by
 * the caller under the same lock / read that loaded the invoice.
 */
export function orderSiblingCountOf(inv: {
  orderId?: unknown;
  orderInvoiceCount?: unknown;
}): number | null {
  return inv.orderId ? Math.max(1, Number(inv.orderInvoiceCount) || 1) : null;
}

/** Non-VOID invoice count of one order, tenant-scoped by the caller's client or transaction. */
export async function countOrderInvoices(
  db: { invoice: { count(args: any): PromiseLike<number> } },
  orderId: string,
): Promise<number> {
  return db.invoice.count({ where: { orderId, status: { not: InvoiceStatus.VOID } } });
}

/** The same count for several orders at once (the bulk pre-flight), keyed by order id; no query without an order. */
export async function countOrdersInvoices(
  db: { invoice: { groupBy(args: any): PromiseLike<any[]> } },
  orderIds: ReadonlyArray<string | null | undefined>,
): Promise<ReadonlyMap<string, number>> {
  const ids = [...new Set(orderIds.filter((id): id is string => !!id))];
  if (ids.length === 0) return new Map();
  const rows = await db.invoice.groupBy({
    by: ["orderId"],
    where: { orderId: { in: ids }, status: { not: InvoiceStatus.VOID } },
    _count: { _all: true },
  });
  return new Map((rows ?? []).map((r) => [String(r.orderId), Number(r?._count?._all ?? 0)]));
}

export interface TaxStateVerdict {
  /** The stored lines run through the ONE totals formula (never mutated). */
  totals: SummedInvoiceTotals;
  /** The stored lines do NOT reproduce the stored tax (beyond half a cent). */
  stale: boolean;
  /**
   * B294: when `stale` and the caller can stamp it, the VERIFIED flat rate (goods only, #2656) that
   * reproduces the stored tax to the cent. The caller writes it onto the rate-0 non-NSF lines BEFORE totalling.
   */
  restampRate: number | null;
}

export interface TaxStateArgs {
  /** The invoice row's stored header (subtotal and taxAmount are read). */
  invoice: {
    subtotal?: unknown;
    taxAmount?: unknown;
    discount?: unknown;
    status?: unknown;
    orderId?: unknown;
  } & DiscountModeDoc;
  /** Its stored lines, read under the caller's lock. */
  storedLines: ReadonlyArray<StoredTaxLine>;
  /** True when the caller can write the inferred rate onto the lines (price adjustment, the items edit). */
  canRestamp: boolean;
  /** The customer's exemption, ONLY where the caller's recompute honours it (items edit, header-only). */
  isTaxExempt?: boolean;
  /**
   * An EXEMPT customer's invoice that still carries a levy snapshot is stale even when the stored tax is 0
   * (header-only and price adjustment: they cannot clean it). The items edit zeroes it, so it passes false.
   */
  refuseExemptLevy?: boolean;
  /** SA-814e: the invoices sharing this invoice's order (`orderSiblingCountOf`); null / absent = no order. */
  orderSiblingCount?: number | null;
  discount?: number;
  shipping?: number;
  /** The tenant's configured rate (a fraction): it wins the inference when it reproduces the stored tax. */
  preferredRate?: number | null;
}

/**
 * The tenant's configured rate as the inference's `preferredRate` (null when none / unreadable). One read, made by the
 * callers that can re-stamp (the items edit, the price adjustment); defensive about a client without `systemConfig`.
 */
export async function tenantPreferredRate(db: any): Promise<number | null> {
  if (!db?.systemConfig?.findFirst) return null;
  const fraction = await configuredTaxRateFraction({ forTenant: () => db });
  return fraction > 0 ? fraction : null;
}

/**
 * The ONE sum the stale check judges a stored invoice by: every stored row through the strict totals formula, PRE_TAX under
 * the STORED discount (the tax was levied under it), LEGACY as is. A writer that rewrites an invoice's tax (the restate)
 * takes its figure from this same call, so the check and the write can never disagree (W-989).
 */
export function judgedTotalsOf(
  storedLines: ReadonlyArray<StoredTaxLine>,
  opts: SumInvoiceTotalsOptions,
  storedDiscount: unknown,
): SummedInvoiceTotals {
  return opts.discountBase === "PRE_TAX"
    ? sumInvoiceTotalsStrict(storedLines, { ...opts, discount: Number(storedDiscount ?? 0) })
    : sumInvoiceTotalsStrict(storedLines, opts);
}

const linkedGoods = (lines: ReadonlyArray<StoredTaxLine>): number =>
  lines.reduce((sum, l) => sum + (l.orderItemId ? Number(l.subtotal ?? 0) : 0), 0);

/** The verdict, without throwing: callers that must weigh the user's own rate change use this. */
export function taxStateOf(args: TaxStateArgs): TaxStateVerdict {
  const {
    invoice,
    storedLines,
    canRestamp,
    isTaxExempt,
    refuseExemptLevy,
    orderSiblingCount,
    discount,
    shipping,
    preferredRate,
  } = args;
  // SA-1141 R6: the verdict reads the ROW's own mode (its source's `createdAt`), never the clock: a legacy row's verdict is
  // master's, a new row is never falsely STALE.
  const discountBase = discountModeOf(invoice);
  const opts: SumInvoiceTotalsOptions = { discount, shipping, isTaxExempt, discountBase };
  const totals = sumInvoiceTotalsStrict(storedLines, opts);
  // PRE_TAX: the stored tax was levied under the STORED discount, so "does it reproduce" judges with that one (a header edit
  // that moves the discount moves the tax: `totals` carries the NEW figure, the staleness test the stored one). LEGACY: the
  // discount never enters the tax, so the same sum.
  const judged =
    discountBase === "PRE_TAX" ? judgedTotalsOf(storedLines, opts, invoice.discount) : totals;
  const exemptWithLevy =
    !!refuseExemptLevy &&
    !!isTaxExempt &&
    storedLines.some((l) => toCents(l.categoryTaxAmount) !== 0);
  const toleranceCents =
    orderSiblingCount == null ? 0 : orderAllocationToleranceCents(orderSiblingCount);
  // W-3086: a part stored at a discount of 0.00 has the order's tax for its goods, levied after the order's discount
  const { discountAmount, subtotal } = invoice.order ?? {};
  const share = (Number(discountAmount ?? 0) * linkedGoods(storedLines)) / (Number(subtotal) || 1);
  const reproduces = (tax: number) => !differsBeyond(tax, invoice.taxAmount, toleranceCents);
  const stale =
    exemptWithLevy ||
    !(
      reproduces(judged.tax) ||
      (discountBase === "PRE_TAX" &&
        toCents(invoice.discount) === 0 &&
        share > 0 &&
        reproduces(judgedTotalsOf(storedLines, opts, roundMoney(share)).tax))
    );
  if (!stale || !canRestamp || isTaxExempt) return { totals, stale, restampRate: null };
  const inferred = inferredGoodsFlatRate(
    {
      subtotal: invoice.subtotal,
      taxAmount: invoice.taxAmount,
      discount: invoice.discount,
      lines: storedLines,
    },
    { preferredRate, discountBase },
  ); // #2656: goods only
  return { totals, stale, restampRate: inferred?.verified ? inferred.rate : null };
}

/**
 * The duplicate's inference (`retakeDuplicateTaxRates`): the ONE other API door to `inferredGoodsFlatRate`, kept in this
 * guard's file so SA-816 (d)2 still holds - a stored non-finite levy on the source lines is refused (400
 * MONEY_INVARIANT) by `sumInvoiceTotalsStrict` BEFORE any rate is inferred from them.
 */
export function inferredGoodsRateForCopy(
  invoice: {
    subtotal: unknown;
    taxAmount: unknown;
    discount?: unknown;
    lines: ReadonlyArray<any>;
  },
  // SA-1141 R5: the SOURCE invoice's mode (`discountModeOf(source)`), REQUIRED: its stored tax was levied on that base.
  opts: { preferredRate?: number | null; discountBase: DiscountTaxBase },
) {
  sumInvoiceTotalsStrict(
    invoice.lines.map((l) => ({ ...l, subtotal: l.subtotal ?? 0 })),
    { discountBase: opts.discountBase },
  );

  return inferredGoodsFlatRate(invoice, opts);
}

/**
 * The guard: throws 409 INVOICE_TAX_STATE_STALE when the stored lines cannot reproduce the stored tax and no
 * verified re-stamp is possible; otherwise returns the verdict (a verified `restampRate` is the caller's
 * to stamp, then it proceeds).
 */
export function assertTaxStateRecomputable(args: TaxStateArgs): TaxStateVerdict {
  const verdict = taxStateOf(args);
  if (verdict.stale && verdict.restampRate == null) {
    throw staleTaxStateError(stalePathOf(args.invoice));
  }
  return verdict;
}

const sameRate = (a: unknown, b: unknown): boolean =>
  Math.abs(Number(a ?? 0) - Number(b ?? 0)) < 1e-9;

/**
 * The DRAFT items edit (`update()` with `items`): the edit re-taxes every line, so a stored state that cannot
 * reproduce its tax is a silent drop UNLESS the user deliberately changed a kept line's tax rate. The web
 * re-sends `Number(it.taxRate)` (0 for a legacy row), which is the stored rate, so "every kept line re-sends
 * its stored rate" is the silent case. Then:
 *   - a verified inferred rate is stamped on the kept rate-0 goods lines (in `editLines`, before they are
 *     totalled; `inPlacePatch` writes it);
 *   - otherwise 409 INVOICE_TAX_STATE_STALE, nothing written.
 * Not a silent drop (proceeds, nothing stamped): an exempt customer, a consistent stored state, no stored line kept (a full
 * rewrite), or a kept line whose payload rate differs from the stored one (the user set it).
 */
export function guardItemsEditTaxState(args: {
  locked: {
    invoice: any;
    storedRows: any[];
    isTaxExempt: boolean;
    orderInvoiceCount?: number | null;
    /** The tenant's configured rate (`tenantPreferredRate`): wins the inference when it reproduces the stored tax. */
    preferredRate?: number | null;
  };
  items: ReadonlyArray<{ taxRate?: number | null }>;
  matches: ReadonlyArray<{ row: Record<string, any> | null }>;
  editLines: ReadonlyArray<{ rowId: string | null; data: Record<string, any> }>;
}): void {
  const { locked, items, matches, editLines } = args;
  // An exempt customer: the edit's recompute is deterministic ($0 regular tax, levy snapshots zeroed by the
  // caller), the same as master, so a draft whose customer became exempt re-saves and sheds its tax.
  if (locked.isTaxExempt) return;
  const verdict = taxStateOf({
    invoice: locked.invoice,
    storedLines: locked.storedRows,
    canRestamp: true,
    isTaxExempt: locked.isTaxExempt,
    orderSiblingCount: orderSiblingCountOf({
      orderId: locked.invoice?.orderId,
      orderInvoiceCount: locked.orderInvoiceCount,
    }),
    preferredRate: locked.preferredRate,
  });
  if (!verdict.stale) return;
  if (!matches.some((m) => m.row)) return; // every stored line is gone: nothing is being re-taxed
  if (matches.some((m, i) => m.row && !sameRate(items[i]?.taxRate, m.row.taxRate))) return; // user set a rate
  if (verdict.restampRate == null) throw staleTaxStateError(stalePathOf(locked.invoice));
  for (const l of editLines) {
    const row = l.rowId ? locked.storedRows.find((r) => r.id === l.rowId) : undefined;
    const storedZero = row && Number(row.taxRate ?? 0) === 0;
    if (storedZero && Number(l.data.taxRate ?? 0) === 0 && !isNsfLine(row)) {
      l.data.taxRate = verdict.restampRate;
    }
  }
}

/**
 * SA-1508 A3-H1 / A4-STAMP: in an ISSUED money edit, a verified `restampRate` is written onto every KEPT stored line
 * whose stored rate is 0 and whose edit line still reads 0 after matching, never an NSF line. A line sent at any
 * non-zero rate keeps it. Pure and the only stamper besides `guardItemsEditTaxState` (the DRAFT door, unchanged).
 */
export function restampEditLines(
  editLines: ReadonlyArray<{ rowId: string | null; data: Record<string, any> }>,
  storedRows: ReadonlyArray<Record<string, any>>,
  restampRate: number | null | undefined,
): void {
  if (restampRate == null) return;
  for (const l of editLines) {
    const row = l.rowId ? storedRows.find((r) => r.id === l.rowId) : undefined;
    if (
      row &&
      Number(row.taxRate ?? 0) === 0 &&
      Number(l.data.taxRate ?? 0) === 0 &&
      !isNsfLine(row)
    )
      l.data.taxRate = restampRate;
  }
}

/** What an issued invoice's stored lines say about its stored figures (SA-1508 A2-N1 rule 6, A3-M2). */
export type IssuedRecomputeState = "REPRODUCES" | "TAX_STALE" | "TOTAL_NOT_FROM_LINES";

export interface IssuedRecompute {
  state: IssuedRecomputeState;
  /** The VERIFIED flat rate a stale invoice's rate-0 goods lines are stamped with (null: none, or not stale). */
  restampRate: number | null;
}

/**
 * The three-state judge: TAX_STALE when the stored lines cannot reproduce the stored tax (a verified rate may still
 * exist); TOTAL_NOT_FROM_LINES when the tax reproduces but the stored lines, discount and shipping give a total more
 * than one cent from the stored one (an imported file total); else REPRODUCES. Reads the STORED rows only.
 */
export function issuedRecomputeState(args: {
  invoice: TaxStateArgs["invoice"] & { total?: unknown; shippingFee?: unknown };
  storedLines: ReadonlyArray<StoredTaxLine>;
  isTaxExempt: boolean;
  preferredRate?: number | null;
}): IssuedRecompute {
  const { invoice, storedLines, isTaxExempt, preferredRate } = args;
  const v = taxStateOf({
    invoice,
    storedLines,
    canRestamp: true,
    isTaxExempt,
    discount: Number(invoice.discount ?? 0),
    shipping: Number(invoice.shippingFee ?? 0),
    preferredRate,
  });
  if (v.stale) return { state: "TAX_STALE", restampRate: v.restampRate };
  const gap = Math.abs(toCents(v.totals.total) - toCents(invoice.total));
  return { state: gap > 1 ? "TOTAL_NOT_FROM_LINES" : "REPRODUCES", restampRate: null };
}

/**
 * The detail read and the lock both ask here, with the lock's own arguments: a standalone, non-DRAFT invoice's judge
 * (null for a DRAFT, which keeps master's rule, and for an order-linked invoice, which edits on its order).
 */
export async function issuedRecomputeOf(
  db: any,
  invoice: TaxStateArgs["invoice"] & { total?: unknown; shippingFee?: unknown },
  storedLines: ReadonlyArray<StoredTaxLine>,
  isTaxExempt: boolean,
): Promise<IssuedRecompute | null> {
  if (invoice.status === InvoiceStatus.DRAFT || invoice.orderId) return null;
  const preferredRate = await tenantPreferredRate(db);
  return issuedRecomputeState({ invoice, storedLines, isTaxExempt, preferredRate });
}
