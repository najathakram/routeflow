import {
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import {
  computeLineSubtotal,
  giveWay,
  hasNullTrio,
  keptDiscounts,
  packFromOwnSplit,
  recomputeCategoryTax,
  regulatedUnitBasis,
  roundMoney,
  type DiscountTaxBase,
} from "@routeflow/pricing";
import type { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  DISCOUNT_SOURCE_SELECT,
  discountModeOf,
  type DiscountModeDoc,
} from "../common/discount-tax-mode";
import {
  assertInvoiceTotalsSane,
  assertNoNegativeLineSubtotal,
  finiteStoredLevy,
  finiteStoredMoney,
  storedInvoiceTotals,
  sumInvoiceTotalsStrict,
} from "../common/money-invariants.util";
import type { PriceAdjustmentCannotChange, PriceAdjustmentOverpaidInvoice } from "@routeflow/types";
import { isNsfLine } from "./nsf-line";
import { assertSalesNotLockedForEdit } from "../regulated/filing-lock";
import { preflightOrderSiblings } from "./order-backsync-preflight";
import {
  assertTaxStateRecomputable,
  countOrderInvoices,
  orderSiblingCountOf,
  tenantPreferredRate,
  type TaxStateVerdict,
} from "./stored-tax-state";
import { sumConfirmed, type ConfirmablePaymentRow } from "./payment-predicates";
import { creditModeOf, type CreditCheck } from "../orders/credit-sites";
import { assertIssuedRaiseCredit, judgeInvoiceRaise } from "./invoice-credit-gate";
import { paidByDiscounts } from "./order-edit-revert-set";
import { AfterCommit } from "../common/after-commit";
import { RECONCILE_PARTIALS } from "./invoice-partition";
import type { InvoicesService } from "./invoices.service";
import { repriced } from "../orders/priced-at";

const logger = new Logger("PriceAdjustment");

/** The `code` a Nest exception body carries (a plain-string exception has none). */
function codeOf(e: BadRequestException | ConflictException): string | undefined {
  const body = e.getResponse();
  return typeof body === "object" ? (body as { code?: string }).code : undefined;
}

/**
 * B1058 (SA-651/SA-683): the guards below throw plain-string 400s (shared with create()/update()). Tag the
 * ones THIS flow owns with MONEY_INVARIANT at the source, same message, so a bulk run can tell a re-judge
 * refusal from an unknown fault by its code instead of guessing from "is it a 400".
 */
function tagMoneyInvariant<T>(guard: () => T): T {
  try {
    return guard();
  } catch (e) {
    if (e instanceof BadRequestException && !codeOf(e))
      throw new BadRequestException({ code: API_ERROR_CODES.MONEY_INVARIANT, message: e.message });
    throw e;
  }
}

/**
 * B662: keep the regulated ledger equal to a re-priced invoice, inside the SAME transaction as the invoice
 * write. ONE mechanism per document state (Senior Architect ruling 2026-09-21):
 *   - DRAFT: the very re-sync `update()` uses (`resyncInvoiceLedger`: reverse the net the ledger holds for
 *     each line, then write fresh SALE rows). A correction row hung on a SALE that a draft re-sync later
 *     reverses would be an orphan that double counts, so a draft never gets one.
 *   - ISSUED: an append-only CORRECTION row per re-priced regulated line, booked in the current period and
 *     pointing at the SALE it corrects (`correctSaleForPriceChange`). A filed period is never reopened; an
 *     invoice that later returns to draft re-syncs over the SALE AND its corrections.
 * Ordinary (non-regulated) lines have no ledger row and are skipped either way.
 */
export async function syncLedgerAfterPriceChange(
  deps: {
    ledger: Pick<RegulatedLedgerService, "correctSaleForPriceChange">;
    resync: (invoiceId: string, orderId: string | null, items: any[], db: any) => Promise<void>;
  },
  inv: { id: string; status: string; orderId?: string | null },
  items: any[],
  adjustedItemIds: Set<string>,
  tx: any,
): Promise<void> {
  if (inv.status === InvoiceStatus.DRAFT) {
    if (items.some((li) => li.trackedCategoryId)) {
      await deps.resync(inv.id, inv.orderId ?? null, items, tx);
    }
    return;
  }
  const lines = items
    .filter((li) => li.trackedCategoryId && adjustedItemIds.has(li.id))
    .map((li) => ({
      invoiceItemId: li.id as string,
      // SA-816c: the stored qty and subtotal are refused too when non-finite.
      qty: finiteStoredMoney(li.qty, `Invoice line ${li.id} qty`),
      netSales: finiteStoredMoney(li.subtotal, `Invoice line ${li.id} subtotal`),
      // SA-816: a stored non-finite levy is refused (400), never booked into a correction row as NaN.
      categoryTax: finiteStoredLevy(li, `Invoice line ${li.id} category tax`),
      boxes: li.boxes ?? null,
      unitsPerBox: li.unitsPerBox ?? null,
      promoFreeUnits: li.promoFreeUnits ?? null,
    }));
  if (lines.length > 0) {
    await deps.ledger.correctSaleForPriceChange({ invoiceId: inv.id, lines, db: tx });
  }
}

/**
 * B1120: a re-priced line's total (after its stored line discount) AT `newPrice`, a whole-cent price already
 * rounded by the caller. The line is priced from its OWN numbers through `computeLineSubtotal`, the same
 * helper every other line writer uses (a box + loose pieces split at the BOX price, free units taken off
 * first, a loose line at `price x qty`), never from a multiplier recovered out of the stored subtotal: that
 * subtotal is already rounded, so `subtotal / oldPrice` is not the quantity (50.13 / 8.36 = 5.9964 for six),
 * and a fractional multiplier drifted a few cents on every repeat adjust.
 *
 * The pack comes from the line's own snapshot, else from its OWN boxes/pieces/qty (`packFromOwnSplit`), never
 * from the live product (which may have been repacked since). A line that HAS a box split but whose pack
 * neither source yields (a legacy `boxes: 0, pieces: N` line with no snapshot) cannot be priced from its
 * fields, and reading the split as loose pieces would bill the BOX price per piece. That one shape keeps the
 * proportional recovery `newPrice x (gross / oldPrice) - discount`, where gross = stored subtotal + discount.
 * It is only sound while that ratio exists: a stored price of 0, or a stored gross that rounded to 0, carries
 * NO memory of the quantity, and falling back to `qty` bills the pieces at the case price (a 12x overcharge)
 * while a ratio of 0 prices the line at $0.00 for good. So a re-price to a price above 0 from such a row is
 * REFUSED (400 MONEY_INVARIANT, naming the line), and so is a positive price whose NEW gross rounds to $0.00
 * (a 0.01 typo would strand the line the same way); a new price of 0 is allowed. SA-698a, SA-698b N2. The
 * remedy in the copy depends on the invoice: a DRAFT can be edited, an issued one needs a credit note or a
 * void and reissue (SA-698b N1).
 *
 * The recovery divides an ALREADY-ROUNDED stored subtotal, so it re-bases the total a little on each CHANGED
 * price: a round trip A -> B -> A can land up to (1/2 cent) x A / B + 1/2 cent away from where it began, which
 * is at most 1 cent whenever B is at least half of A (pinned by an executed sweep and a real-rows case in the
 * B1120 specs). Re-applying the SAME price never reaches this function at all (see
 * `buildPriceAdjustmentUpdates`). Only a legacy row can carry this shape; every other line prices from its own
 * fields (a derivable-pack line restores exactly from $0).
 */
/** N1: the remedy named in a refusal. An issued invoice cannot be edited line by line, so it never says "re-enter". */
const refusalRemedy = (status: string | undefined): string =>
  status === InvoiceStatus.DRAFT
    ? "Re-enter this line's quantity and price."
    : "Issue a credit memo, or void and reissue the invoice.";

function repricedLineTotal(
  line: any,
  newPrice: number,
  discount: number,
  invoiceStatus?: string,
): number {
  const qty = Number(line.qty);
  const hasSplit = line.boxes != null || line.pieces != null;
  const snapshot = Number(line.unitsPerBox ?? 0);
  const pack =
    snapshot > 1 ? snapshot : packFromOwnSplit({ qty, boxes: line.boxes, pieces: line.pieces });
  if (hasSplit && pack == null) {
    const oldUnitPrice = Number(line.unitPrice);
    const gross = Number(line.subtotal) + discount;
    if (!(newPrice > 0)) return roundMoney(-discount); // a price of 0 zeroes the gross whatever the quantity was
    const label = `Line item "${line.description ?? "item"}"`;
    if (!(oldUnitPrice > 0) || !(gross > 0)) {
      throw new BadRequestException({
        code: API_ERROR_CODES.MONEY_INVARIANT,
        message:
          `${label} can't be re-priced: its stored price or total is $0, so its quantity can't be ` +
          `recovered from them. ${refusalRemedy(invoiceStatus)}`,
      });
    }
    const newGross = newPrice * (gross / oldUnitPrice);
    if (!(roundMoney(newGross) > 0)) {
      throw new BadRequestException({
        code: API_ERROR_CODES.MONEY_INVARIANT,
        message:
          `${label} can't be re-priced to $${roundMoney(newPrice).toFixed(2)}: its total would round to $0.00 and its ` +
          `quantity could not be recovered afterwards. Enter a higher price.`,
      });
    }
    return roundMoney(newGross - discount);
  }
  const beforeDiscount = computeLineSubtotal({
    unitPrice: newPrice,
    qty,
    boxes: line.boxes,
    pieces: line.pieces,
    unitsPerBox: pack,
    freeUnits: line.promoFreeUnits,
  });
  return roundMoney(beforeDiscount - discount);
}

/**
 * The per-line writes of `applyPriceAdjustment` (moved here so `invoices.service.ts` holds flat, B662): the
 * new unit price and subtotal, and, for a REGULATED line, the category tax re-derived from the NEW subtotal
 * (F03/R3/T-B57). An exempt customer owes $0 of category tax just as they owe $0 of the regular tax
 * (foldCategoryTax's contract), so re-deriving it would bill excise the creation path correctly zeroed.
 * B1120: the price is rounded to whole cents HERE, before it is written or priced from (every unit price
 * column is numeric(10,2); the DTO already refuses a 3rd decimal, this is the write-site guarantee for every
 * caller, the bulk map included), so the stored price and the stored line total can never disagree.
 * Pure: it only reads its arguments.
 */
export function buildPriceAdjustmentUpdates(args: {
  items: any[];
  localPriceMap: Map<string, number>;
  categoriesById: Map<string, any>;
  unitsPerBoxByProduct: Map<string, number>;
  isTaxExempt: boolean;
  /** The invoice's status: it picks the remedy in a refusal's copy (a DRAFT can be edited, an issued one cannot). */
  invoiceStatus?: string;
  /** W-3647: the invoice's own discount; its lines give way beside it as they do on the order page. */
  off?: unknown;
  /** Where the B297 "stamped a NULL snapshot" warn goes, naming the line. Left out by the pre-flight projection (it writes nothing). */
  warn?: (message: string) => void;
  /** W-3195: the label a moved price gets (`adjustedLabel`). */
  label?: (item: any, price: number) => object;
}): Array<{ id: string; data: Record<string, any> }> {
  const {
    items,
    localPriceMap,
    categoriesById,
    unitsPerBoxByProduct,
    isTaxExempt,
    invoiceStatus,
    warn,
  } = args;
  // B679: mirrors orders.service.recomputeLineCategoryTaxes — a box-split line stores qty already in
  // pieces; a boxed selling-unit line expands by its snapshotted unitsPerBox, falling back to the
  // product's. Unused by PERCENT_OF_SALE (unitBasisQty is ignored there) but correct for an
  // EXCISE_PER_UNIT / PER_VOLUME / DEPOSIT_PER_CONTAINER line. Delegates to regulatedUnitBasis
  // (@routeflow/pricing) — the ONE place this conversion happens — instead of an independent copy of
  // its box-unaware fallback branch.
  const linePieceQty = (li: any): number =>
    regulatedUnitBasis(
      { qty: Number(li.qty) || 0, boxes: li.boxes, pieces: li.pieces, unitLabel: li.unitLabel },
      li.unitsPerBox ?? (li.productId ? unitsPerBoxByProduct.get(li.productId) : null) ?? 0,
    ).unitBasisQty;
  const updates: Array<{ id: string; data: Record<string, any> }> = [];
  const lines = items.map((item) => {
    const held = Number(item.subtotal);
    const price = roundMoney(Number(item.unitPrice));
    // B1120: whole cents, the price the line is priced AT and stored as
    const newPrice = roundMoney(localPriceMap.get(item.id) ?? price);
    const recorded = Number(item.discount ?? 0);
    const moved = newPrice !== price;
    const was = moved ? repricedLineTotal(item, newPrice, recorded, invoiceStatus) : held;
    const own = roundMoney(was + recorded);
    // W-3647: a line of an order keeps its whole discount, as far as it is worth that much
    const full = Math.max(recorded, Number(item.lineDiscount ?? 0));
    const now = moved ? roundMoney(own - (item.orderItemId ? Math.min(full, own) : full)) : held;
    return {
      item,
      newPrice,
      held,
      moved,
      worth: own,
      full,
      was: now,
      own: item.lineDiscount == null ? now : own,
    };
  });
  const off = Number(args.off ?? 0);
  const again = off > 0 && roundMoney(lines.reduce((n, l) => n + l.held, 0)) <= off;
  const to = giveWay(
    lines.map((l) => (l.item.lineDiscount == null ? { ...l, full: 0 } : l)),
    off,
    again,
  );
  for (const [i, { item, newPrice, held, moved, worth, full }] of lines.entries()) {
    // SA-640 / SA-698b: a line whose price is UNCHANGED is left alone, BEFORE anything is re-derived or refused:
    // no new subtotal, no category tax, no negative-line judgement. A request can still carry a line at its stored
    // price (SINGLE scope, a retyped price, a bulk repeat), and re-deriving it is what once moved untouched lines
    // (and refused a whole save over a line the operator never touched). Untouched lines are never re-derived,
    // never refused and never moved.
    if (!moved && to[i] === held) continue;
    const newSubtotal = to[i];
    const discount = roundMoney(worth - newSubtotal);
    const price = { unitPrice: newPrice, ...repriced(item, { unitPrice: newPrice }) };
    const data: Record<string, any> = { ...price, subtotal: newSubtotal };
    if (moved) Object.assign(data, args.label?.(item, newPrice));
    if (discount !== Number(item.discount ?? 0)) data.discount = discount;
    // recorded from the move that can't take all of it, so it comes back with the price
    if (moved && (item.lineDiscount != null || discount < full)) data.lineDiscount = full;
    if (item.trackedCategoryId && isTaxExempt) {
      data.categoryTaxAmount = 0; // A4: the price-adjust path zeroes for an exempt customer (the order path does not)
    } else if (item.trackedCategoryId) {
      // B297 PR3: priced at the line's OWN rate snapshot, never the live category. A NULL-trio line prices at the
      // live category once and stamps the trio it used (a present trio is never overwritten). Only such a line's
      // category was loaded (loadPriceAdjustmentReference), so an unresolved category keeps the stored amount.
      const r = recomputeCategoryTax(
        {
          trackedCategoryId: item.trackedCategoryId,
          categoryTaxType: item.categoryTaxType,
          categoryTaxRate: item.categoryTaxRate,
          categoryPriceIncludesTax: item.categoryPriceIncludesTax,
          storedAmount: item.categoryTaxAmount,
          unitBasisQty: linePieceQty(item),
          lineSubtotal: newSubtotal,
        },
        categoriesById.get(item.trackedCategoryId),
      );
      if (r.warn) warn?.(`applyPriceAdjustment: invoice line ${item.id}: ${r.warn}`);
      if (r.reason !== "kept-unpriceable") data.categoryTaxAmount = r.amount;
      if (r.stamp) Object.assign(data, r.stamp);
    }
    updates.push({ id: item.id, data });
  }
  // B1031: the SAME guard create() and update() run, over the lines THIS re-price writes (a stored line it
  // leaves alone is not re-judged, SA-640): `newPrice * multiplier - lineDiscount` below zero stored a
  // negative line subtotal and lowered the invoice total. Pure, so it also covers the in-transaction call.
  tagMoneyInvariant(() =>
    assertNoNegativeLineSubtotal(
      updates.map((u) => ({
        description: items.find((i) => i.id === u.id)?.description ?? "item",
        subtotal: u.data.subtotal,
      })),
    ),
  );
  return updates;
}

/**
 * SA-814 R5-2 / SA-814c: the stored-tax guard for a price adjustment (`stored-tax-state.ts`), shared by the tx and
 * the bulk pre-flight. The recompute below is the ONE totals builder over the stored rates, so lines whose
 * rates cannot reproduce the stored tax would be silently re-taxed. A VERIFIED B294 flat rate comes back as
 * `restampRate` (the tx stamps it on the rate-0 goods lines before totalling); an unverifiable one is 409
 * INVOICE_TAX_STATE_STALE, nothing written. It judges with the SAME exemption the recompute applies: an exempt
 * customer's expected regular tax is 0 (rated lines or not), and an exempt invoice that still carries a levy
 * snapshot stays stale (the header-only rule).
 */
export function priceAdjustmentTaxState(
  inv: {
    subtotal?: unknown;
    taxAmount?: unknown;
    items: any[];
    status?: unknown;
    orderId?: unknown;
    discount?: unknown;
    /** SA-814e: non-VOID invoices sharing the order (read under the same lock / in the pre-flight). */
    orderInvoiceCount?: unknown;
  } & DiscountModeDoc,
  isTaxExempt: boolean,
  /** The tenant's configured rate (`tenantPreferredRate`): wins the inference when it reproduces the stored tax. */
  preferredRate?: number | null,
): TaxStateVerdict {
  return assertTaxStateRecomputable({
    invoice: inv,
    storedLines: inv.items,
    canRestamp: true,
    isTaxExempt,
    refuseExemptLevy: true,
    orderSiblingCount: orderSiblingCountOf(inv),
    preferredRate,
  });
}

type InvoiceTotalsFacts = DiscountModeDoc & {
  items: any[];
  discount?: unknown;
  shippingFee?: unknown;
  subtotal?: unknown;
  total?: unknown;
};

/**
 * THE totals of a re-priced invoice: the ONE invoice totals builder (`sumInvoiceTotalsStrict`, B1043) over the
 * lines, with the customer's exemption (SA-814c: an exempt customer owes $0 regular tax and $0 levy, as at
 * creation). The pre-flight projection (`projectedTotals`) and the tx write (`commitPriceAdjustment`) BOTH call
 * it, so the figure judged before a write is the figure the write stores (B1058; the projected == written db
 * case pins it).
 */
export function totalsFromLines(
  lines: ReadonlyArray<any>,
  invoice: { discount?: unknown; shippingFee?: unknown },
  isTaxExempt: boolean,
  // SA-1141 R6: the invoice's own mode (`discountModeOf(invoice)`), REQUIRED.
  discountBase: DiscountTaxBase,
): { subtotal: number; taxAmount: number; total: number; discount: number; kept: number } {
  const discount = Number(invoice.discount ?? 0);
  const t = sumInvoiceTotalsStrict(lines as any[], {
    discount,
    shipping: Number(invoice.shippingFee ?? 0),
    isTaxExempt,
    discountBase,
  });
  const kept = keptDiscounts(
    lines.filter((l) => l.orderItemId),
    { isTaxExempt },
  ); // W-3647
  return { subtotal: t.subtotal, taxAmount: t.tax, total: t.total, discount, kept };
}

/**
 * The invoice's totals AS THEY WOULD BE after this re-price: the re-priced lines take their new subtotal and
 * levy, every other line keeps its stored one, then `totalsFromLines`. `flatRate` is B294's inferred rate,
 * which the tx stamps on every non-NSF line still at taxRate 0 BEFORE it totals; pass it only where the
 * projection must equal the stored total (the overpay judgment).
 */
function projectedTotals(
  inv: InvoiceTotalsFacts,
  updates: ReadonlyArray<{ id: string; data: Record<string, any> }>,
  isTaxExempt: boolean,
  flatRate?: number,
): { discount: number; subtotal: number; total: number; kept: number } {
  const byId = new Map(updates.map((u) => [u.id, u.data]));
  const lines = inv.items.map((li) => {
    const line = byId.has(li.id) ? { ...li, ...byId.get(li.id) } : li;
    return flatRate != null && Number(line.taxRate ?? 0) === 0 && !isNsfLine(line)
      ? { ...line, taxRate: flatRate }
      : line;
  });
  return totalsFromLines(lines, inv, isTaxExempt, discountModeOf(inv));
}

/**
 * B1031 (SA ruling): the same invoice-level totals guard `create()` and `update()` run (discount above the
 * subtotal, negative total), judged on the invoice AS IT WOULD BE after this re-price (`projectedTotals`).
 * A lower price against a stored invoice discount can leave discount > subtotal on a SENT invoice, and one
 * bulk action can do it to many. Pure, so it runs before any write, in the same pass as the line guard.
 */
export function assertAdjustedTotalsSane(
  inv: InvoiceTotalsFacts,
  updates: ReadonlyArray<{ id: string; data: Record<string, any> }>,
  isTaxExempt: boolean,
): void {
  const after = projectedTotals(inv, updates, isTaxExempt);
  // SA-651 NOT-WORSE: judged against the invoice's STORED totals, so a legacy invoice that is already
  // insane still takes a re-price that does not make it worse (a price raise), never refusing every one.
  tagMoneyInvariant(() => assertInvoiceTotalsSane(after, storedInvoiceTotals(inv)));
}

/**
 * The two reads the category-tax reference needs: a tenant client (the pre-flight) or a transaction (the write).
 * Structural, so a Prisma client, a tenant-extended client and a test double all fit.
 */
export type PriceReferenceDb = {
  trackedCategory: { findMany(args: any): PromiseLike<any[]> };
  product: { findMany(args: any): PromiseLike<any[]> };
};

/** A bulk refusal: the re-judge's own 400 (a bad line, totals or an overpayment) or 409 (the invoice moved under its lock). */
type BulkRefusal = BadRequestException | ConflictException;
const isBulkRefusal = (e: unknown): e is BulkRefusal =>
  e instanceof BadRequestException || e instanceof ConflictException;

type BulkTarget = { id: string; invoiceNumber?: string | null };
const invoiceLabel = (inv: BulkTarget): string => inv.invoiceNumber || inv.id;
const money = (n: number): string => `$${roundMoney(n).toFixed(2)}`;

/**
 * SA-683: the refusal codes this flow OWNS. Each guard tags its own 400/409 at the source (MONEY_INVARIANT for
 * a line or the totals, PRICE_ADJUSTMENT_OVERPAYS for the payment guard, INVOICE_CHANGED_CONCURRENTLY for the
 * lock's 409s), so the bulk report echoes exactly these. Anything else (an untagged or foreign refusal) is the
 * generic PRICE_ADJUSTMENT_REFUSED: a code the client was never told about is not guessed into a money label.
 */
const KNOWN_REFUSAL_CODES: ReadonlySet<string> = new Set([
  API_ERROR_CODES.MONEY_INVARIANT,
  API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS,
  API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY,
  API_ERROR_CODES.FILED_PERIOD_LOCKED, // B297 PR5: the lock's own refusal, echoed as such
  API_ERROR_CODES.LEDGER_PERIOD_LOCKED,
  API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED, // C-2b: the in-tx credit backstop (a race past the pre-flight sum)
  API_ERROR_CODES.CREDIT_LIMIT_REFUSED, // the same backstop told to a reader who may not see the figures
]);
const reportedCode = (e: BulkRefusal): string => {
  const code = codeOf(e);
  return code && KNOWN_REFUSAL_CODES.has(code) ? code : API_ERROR_CODES.PRICE_ADJUSTMENT_REFUSED;
};

/**
 * SA-651 MED-1 (a): the refusal of one invoice inside a bulk run, same status and same body (code and any
 * structured fields), its message prefixed "Invoice X:" so the operator can see WHICH of the batch it was.
 */
function refusalNamingInvoice(inv: BulkTarget, e: BulkRefusal): BulkRefusal {
  const message = `Invoice ${invoiceLabel(inv)}: ${e.message}`;
  const code = codeOf(e);
  // A coded body keeps its structured fields (B1058: the overpay refusal's `overpaid` list), only the message is prefixed.
  const response = code ? { ...(e.getResponse() as object), message } : message;
  return e instanceof ConflictException
    ? new ConflictException(response)
    : new BadRequestException(response);
}

const creditCanRefuse = (check: CreditCheck) => ["unset", "block"].includes(creditModeOf(check));

/** W-3095: the refusal thrown before any write, unchanged, plus which targets it and the others stand in the way of. */
function withCannotChange(
  e: BulkRefusal,
  cannotChange: PriceAdjustmentCannotChange[],
  targets: number,
): BulkRefusal {
  const body = {
    ...(e.getResponse() as object),
    cannotChange,
    canChange: targets - cannotChange.length,
  };
  return e instanceof ConflictException
    ? new ConflictException(body)
    : new BadRequestException(body);
}

/** What one plain issued target adds to the customer's balance; a draft, an order's invoice or a lower price adds nothing. */
function creditRaiseOf(
  inv: { orderId?: string | null; status?: string | null; total?: unknown },
  newTotal: number | undefined,
): number {
  if (inv.orderId || inv.status === InvoiceStatus.DRAFT || newTotal === undefined) return 0;
  return Math.max(0, roundMoney(newTotal - Number(inv.total)));
}

/**
 * B1058 (SA-683): ONE 400 for every invoice a bulk re-price would leave overpaid, each with its number and the
 * overage in cents (`roundMoney`), so the operator fixes the whole batch at once instead of one refusal per
 * run. Nothing was written when this is thrown.
 */
function collectedOverpayRefusal(rows: PriceAdjustmentOverpaidInvoice[]): BadRequestException {
  const list = rows.map((r) => `${r.invoiceNumber || r.invoiceId} by ${money(r.overpaidBy)}`);
  const noun = rows.length === 1 ? "invoice" : "invoices";
  return new BadRequestException({
    code: API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS,
    message:
      `This price change would leave ${rows.length} ${noun} overpaid: ${list.join(", ")}. ` +
      `Nothing was changed. Issue a credit memo on each of them instead.`,
    overpaid: rows,
  });
}

/**
 * B1031: the bulk scope (ALL_CUSTOMER_SINCE) re-prices several invoices, each in its OWN transaction, so a
 * refusal found on invoice N would leave invoices 1..N-1 already re-priced. Judge every target first, from
 * the lines as read, writing nothing; a refusal names the invoice.
 *
 * Two kinds of refusal, both before ANY write. A bad line or insane totals (B1031/B1030) stops at the FIRST
 * offender, named. An OVERPAYMENT (B1051, collected here under B1058) is gathered across the WHOLE batch and
 * thrown once, listing every offender. The new total it judges is `projectedTotals` with the same regular
 * tax, category tax (re-derived from the new subtotals, so the reference data is read through `db`) and B294
 * flat rate the tx will write; the paid side is CONFIRMED payments only (DRAFT / PENDING money is ignored,
 * exactly as the tx and the status recompute do).
 *
 * W-3095: every target that can't change is found before throwing, and the refusal thrown (same status, code and
 * message as when the run stopped at the first) also lists them (`cannotChange`, `canChange`). The targets in
 * `leaveOut` are judged too, only to stay on that list; they are never written.
 *
 * ALL-OR-NOTHING IS JUDGED HERE, AT PRE-FLIGHT; THE TX RE-JUDGES PER INVOICE (SA-651 MED-1). The pre-flight
 * holds no lock (a lock across a whole batch is not worth its footprint), so each invoice's tx re-judges the
 * lines and payments it re-reads under that invoice's own Invoice lock: every invoice stays sane and never
 * overpaid, a race can still refuse, never store a negative line or an overpayment. What a race can leave is
 * a PARTIAL batch (1..N-1 committed, N refused), which `applyBulkPriceAdjustment` reports as a structured
 * result, never as a bare error.
 *
 * Returns each target to WRITE (not left out) with its PROJECTED new total (invoice id -> cents), the figure the overpay judgment used; the
 * db spec compares it to the total the real run then writes, to the cent.
 */
export async function preflightBulkPriceAdjustment(
  plans: ReadonlyArray<{
    inv: BulkTarget & {
      items: any[];
      discount?: unknown;
      shippingFee?: unknown;
      subtotal?: unknown;
      taxAmount?: unknown;
      total?: unknown;
      orderId?: string | null;
      status?: string | null;
      payments?: ReadonlyArray<Pick<ConfirmablePaymentRow, "amount" | "status">> | null;
    };
    localMap: Map<string, number>;
  }>,
  isTaxExempt: boolean,
  db: PriceReferenceDb,
  /** Explicit: `db` here is not necessarily a tenant-scoped client, so the lock probe cannot lean on it. */
  tenantId: string,
  /** SA-814e: non-VOID invoices per order (`countOrdersInvoices`), the guard's allocation tolerance. */
  orderInvoiceCounts?: ReadonlyMap<string, number>,
  /** C-2b: the credit check, resolved once off-tx by the caller (`assertBulkRaiseCredit`). */
  creditCheck?: CreditCheck,
  /** W-3095: the targets staff chose to leave unchanged. */
  leaveOut: ReadonlySet<string> = new Set(),
): Promise<ReadonlyMap<string, number>> {
  // SA-816d: each target commits in its own transaction, so a stored non-finite amount on a LATER target's order
  // would refuse after the earlier ones had committed. Judge every target's order (each target invoice as stored,
  // deduped by order) before any write; only a race can now reach the post-commit refusal.
  const orderIds = new Set(plans.map((p) => p.inv.orderId).filter((id): id is string => !!id));
  const brokenOrders = new Map<string, BulkRefusal>();
  for (const orderId of orderIds) {
    try {
      await preflightOrderSiblings(db, orderId, null);
    } catch (e) {
      if (!isBulkRefusal(e)) throw e;
      brokenOrders.set(orderId, e);
    }
  }
  const overpaid: PriceAdjustmentOverpaidInvoice[] = [];
  const projected = new Map<string, number>();
  const cannot = new Map<string, PriceAdjustmentCannotChange>();
  const cannotAdd = (inv: BulkTarget, code: string, overpaidBy?: number) =>
    cannot.set(inv.id, {
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber ?? null,
      code,
      ...(overpaidBy === undefined ? {} : { overpaidBy }),
    });
  // tax state has its own code, which the bulk PARTIAL report never echoes (reportedCode)
  const listedCode = (e: BulkRefusal) =>
    codeOf(e) === API_ERROR_CODES.INVOICE_TAX_STATE_STALE ? codeOf(e)! : reportedCode(e);
  // what is thrown: an order's refusal comes before any invoice's, and keeps its own words
  let refused = plans
    .filter((p) => !leaveOut.has(p.inv.id))
    .map((p) => brokenOrders.get(p.inv.orderId ?? ""))
    .find(Boolean);
  for (const { inv, localMap } of plans) {
    const broken = brokenOrders.get(inv.orderId ?? "");
    if (broken) {
      cannotAdd(inv, listedCode(broken));
      continue;
    }
    try {
      // B297 PR5 (D4a): judged here, with every other refusal, BEFORE any invoice is written: a locked-period
      // invoice in a bulk run must not stop it partway through.
      await assertSalesNotLockedForEdit(db as any, {
        tenantId,
        invoiceId: inv.id,
        lineIds: { invoiceItemIds: [...localMap.keys()] },
      });
      const reference = await loadPriceAdjustmentReference(db, inv.items, localMap);
      const updates = buildPriceAdjustmentUpdates({
        items: inv.items as any[],
        localPriceMap: localMap,
        isTaxExempt,
        invoiceStatus: inv.status ?? undefined,
        off: inv.discount,
        ...reference,
      });
      assertAdjustedTotalsSane(inv, updates, isTaxExempt);
      // SA-814 R5-2: refuses before any write
      const { restampRate } = priceAdjustmentTaxState(
        {
          ...inv,
          orderInvoiceCount: inv.orderId ? orderInvoiceCounts?.get(inv.orderId) : undefined,
        },
        isTaxExempt,
        await tenantPreferredRate(db),
      );
      const after = projectedTotals(inv, updates, isTaxExempt, restampRate ?? undefined);
      projected.set(inv.id, after.total);
      const entry = overpaidEntry(inv, sumConfirmed(inv.payments), after.total, after.kept);
      if (entry) {
        cannotAdd(inv, API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS, entry.overpaidBy);
        if (!leaveOut.has(inv.id)) overpaid.push(entry);
      }
    } catch (e) {
      if (!isBulkRefusal(e)) throw e;
      cannotAdd(inv, listedCode(e));
      if (!leaveOut.has(inv.id)) refused ??= refusalNamingInvoice(inv, e);
    }
  }
  if (overpaid.length > 0) refused ??= collectedOverpayRefusal(overpaid);
  const standing = plans.filter((p) => !leaveOut.has(p.inv.id) && !cannot.has(p.inv.id));
  // credit is judged on what still stands; after another refusal it is a read-only look (nothing logged)
  const credit = await judgeBulkCredit(db, standing, projected, creditCheck, !!refused);
  for (const inv of credit?.leftOut ?? []) cannotAdd(inv, API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED);
  const thrown = refused ?? credit?.refusal;
  if (thrown) {
    // a reader who may not see figures gets today's refusal and nothing more
    if (codeOf(thrown) === API_ERROR_CODES.CREDIT_LIMIT_REFUSED) throw thrown;
    for (const { inv } of plans) {
      if (!leaveOut.has(inv.id) || cannot.has(inv.id)) continue;
      cannotAdd(
        inv,
        creditCanRefuse(creditCheck) && creditRaiseOf(inv, projected.get(inv.id)) > 0
          ? API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED
          : API_ERROR_CODES.PRICE_ADJUSTMENT_REFUSED,
      );
    }
    const list = plans.flatMap((p) => cannot.get(p.inv.id) ?? []);
    throw withCannotChange(thrown, list, plans.length);
  }
  for (const id of leaveOut) projected.delete(id);
  return projected;
}

type BulkCreditPlan = Parameters<typeof assertBulkRaiseCredit>[1][number] & { inv: BulkTarget };

/**
 * W-3095: `assertBulkRaiseCredit` over the targets, and when it refuses with figures, the fewest raising plain
 * invoices to leave out so the rest fits: oldest first, in the order given (the panel's own invoice is last). The
 * guard itself judges each try (a binary search: leaving one more out never makes the sum bigger). The refusal
 * returned is the one for all of them, as before.
 */
async function judgeBulkCredit(
  db: unknown,
  plans: ReadonlyArray<BulkCreditPlan>,
  projected: ReadonlyMap<string, number>,
  creditCheck: CreditCheck,
  preview: boolean,
): Promise<{ refusal: BulkRefusal; leftOut: BulkTarget[] } | undefined> {
  const raisers = plans.filter((p) => creditRaiseOf(p.inv, projected.get(p.inv.id)) > 0);
  const refusalWithout = async (
    out: ReadonlyArray<BulkCreditPlan>,
  ): Promise<BulkRefusal | undefined> => {
    const dropped = new Set(out);
    const rest = plans.filter((p) => !dropped.has(p));
    try {
      await assertBulkRaiseCredit(db, rest, projected, creditCheck, preview);
      return undefined;
    } catch (e) {
      if (!isBulkRefusal(e)) throw e;
      return e;
    }
  };
  const refusal = await refusalWithout([]);
  if (!refusal) return undefined;
  if (codeOf(refusal) !== API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED) return { refusal, leftOut: [] };
  const fewest = async (order: BulkCreditPlan[]) => {
    let low = 1;
    let high = order.length; // all of them left out raises nothing, so it fits
    while (low < high) {
      const mid = (low + high) >> 1;
      if (await refusalWithout(order.slice(0, mid))) low = mid + 1;
      else high = mid;
    }
    return order.slice(0, low);
  };
  let leftOut = await fewest(raisers);
  // Not even the last fits on its own (the panel's invoice, say): it goes whatever else does, so it goes
  // first and doesn't take the others with it.
  if (leftOut.length === raisers.length && raisers.length > 1)
    leftOut = await fewest([raisers[raisers.length - 1]!, ...raisers.slice(0, -1)]);
  return { refusal, leftOut: leftOut.map((p) => p.inv) };
}

/**
 * C-2b (Lens ruling 12-02, owner box 1 = A): the bulk re-price judges the SUM of its plain issued targets' raises
 * against the customer's credit limit ONCE, at pre-flight, before any write, so a credit refusal is never a partial
 * batch. Each issued invoice is already counted at its stored balance, so the raise alone is what it adds; a DRAFT
 * adds nothing until its send (C-2 judges that), an order-linked target is judged by its order (#4789 Lens fix 2), and
 * a lowered price adds nothing. A bulk run is one customer's, so one guard call covers it. Each target's tx re-judges
 * its own raise under its lock (`commitPriceAdjustment`'s `creditCheck`), the race backstop.
 */
export async function assertBulkRaiseCredit(
  db: unknown,
  plans: ReadonlyArray<{
    inv: {
      id: string;
      customerId?: string;
      orderId?: string | null;
      status?: string | null;
      total?: unknown;
    };
  }>,
  projected: ReadonlyMap<string, number>,
  creditCheck: CreditCheck,
  /** W-3095: a read-only look (nothing logged, nothing recorded). */
  preview = false,
): Promise<void> {
  if (!creditCheck) return;
  let raise = 0;
  let customerId: string | undefined;
  for (const { inv } of plans) {
    const own = creditRaiseOf(inv, projected.get(inv.id));
    raise += own;
    if (own > 0) customerId ??= inv.customerId;
  }
  raise = roundMoney(raise);
  if (raise > 0 && customerId) await judgeInvoiceRaise(db, creditCheck, customerId, raise, preview);
}

/**
 * W-3095: the order to write in. An order's invoice is not judged, but its raise is owed once written. Only when the
 * limit can't hold those raises too are the plain invoices written first, so none is refused halfway; else the
 * caller's order stands (the source last, so a repeat can finish a stopped run).
 */
export async function bulkWriteOrder<T extends Parameters<typeof assertBulkRaiseCredit>[1][number]>(
  db: unknown,
  plans: T[],
  projected: ReadonlyMap<string, number>,
  creditCheck: CreditCheck,
): Promise<T[]> {
  if (!plans.some((p) => p.inv.orderId)) return plans;
  // a draft of an order can be owed as well; counted when it is not, it only changes the order
  const allCounted = plans.map((p) =>
    p.inv.orderId ? { inv: { ...p.inv, orderId: null, status: null } } : p,
  );
  try {
    await assertBulkRaiseCredit(db, allCounted, projected, creditCheck, true);
    return plans;
  } catch (e) {
    if (!isBulkRefusal(e)) throw e;
    return [...plans.filter((p) => !p.inv.orderId), ...plans.filter((p) => p.inv.orderId)];
  }
}

/** SA-683: what a bulk run that stopped after >= 1 commit leaves in the log (ids only, no money, no names). */
function logPartial(what: string, applied: string[], failingId: string, error: unknown): void {
  logger.warn(
    `bulk price adjustment ${what}: applied [${applied.join(", ")}], failing ${failingId}: ` +
      `${error instanceof Error ? error.message : String(error)}`,
  );
}

/** W-3647: the invoices a bulk change reads: every open one, and a paid one whose lines hold a discount (`leavePaid`). */
export const BULK_TARGETS = [
  { status: { notIn: [InvoiceStatus.PAID, InvoiceStatus.VOID, InvoiceStatus.WRITTEN_OFF] } },
  { status: InvoiceStatus.PAID, items: { some: { discount: { gt: 0 } } } },
];

/**
 * W-3647: an invoice only its line discounts brought to 0.00, with no money on it, is not paid: bulk changes it. One with
 * money on it stays closed, and the reply names it when the new price would have changed it.
 */
export function leavePaid<P extends { inv: any; localMap: Map<string, number> }>(
  plans: P[],
  sourceId: string,
): { plans: P[]; notice?: string } {
  const isPaid = ({ inv }: P) =>
    inv.id !== sourceId &&
    inv.status === InvoiceStatus.PAID &&
    !(paidByDiscounts(inv) && sumConfirmed(inv.payments) === 0);
  const moves = ({ inv, localMap }: P) =>
    inv.items.some(
      (i: any) => localMap.has(i.id) && roundMoney(localMap.get(i.id)!) !== Number(i.unitPrice),
    );
  const names = plans.filter((p) => isPaid(p) && moves(p)).map((p) => invoiceLabel(p.inv));
  const [are, their, one] =
    names.length > 1 ? ["are", "their prices", "one"] : ["is", "its price", "it"];
  return {
    plans: plans.filter((p) => !isPaid(p)),
    ...(names.length && {
      notice: `${names.join(", ")} ${are} paid, so ${their} stayed the same. Open ${one} to change it.`,
    }),
  };
}

/**
 * W-2012: a bulk price change copies only the lines staff CHANGED (whole cents vs the stored price).
 * `byLine` prices the source invoice by line id (a second line of the same product keeps its price);
 * `byProduct` is what other invoices get. Refuses before any write: nothing changed, or one product
 * given two different new prices.
 */
export function bulkChangedPrices(
  items: ReadonlyArray<{
    id: string;
    productId: string | null;
    unitPrice: unknown;
    description?: string | null;
  }>,
  requested: ReadonlyMap<string, number>,
): { byLine: Map<string, number>; byProduct: Map<string, number> } {
  const byLine = new Map<string, number>();
  const byProduct = new Map<string, number>();
  for (const li of items) {
    const asked = requested.get(li.id);
    if (asked === undefined || roundMoney(asked) === roundMoney(Number(li.unitPrice))) continue;
    byLine.set(li.id, asked);
    if (!li.productId) continue;
    const had = byProduct.get(li.productId);
    if (had !== undefined && roundMoney(had) !== roundMoney(asked)) {
      throw new BadRequestException(
        `${li.description || "A product"} has two different new prices on this invoice. Use one price per product, then try again.`,
      );
    }
    byProduct.set(li.productId, asked);
  }
  if (byLine.size === 0) {
    throw new BadRequestException("No price was changed. Change a price first, then apply it.");
  }
  return { byLine, byProduct };
}

/**
 * SA-651 MED-1 (b): the bulk run itself, one invoice at a time after the pre-flight passed. `apply` re-prices
 * ONE invoice, its order with it (W-3195), and calls `onCommitted` the moment its transaction has committed (before the
 * post-commit commission sync), so only a refusal from the tx re-judge or the Invoice lock is treated as one.
 *
 * Semantics: STOP at the first failure. A refusal here means the invoices changed since the pre-flight read
 * them, so the premise of the rest of the batch is gone; nothing further is written. Re-running the same bulk
 * request later finishes the skipped invoices: an invoice already at the new price is a no-op (W-2012: no second
 * audit row, no ledger row), and the SOURCE invoice (`sourceId`, ordered last by the caller, except in `bulkWriteOrder`'s
 * one case) still holds its old price until then, so the repeat still sees a change. A source that was REFUSED
 * rolled back, so it is still at its old price and a repeat can write it. Only when the source COMMITTED before the
 * stop is nothing left to repeat: that body says `canRepeat: false` and the copy does not
 * promise a repeat.
 *   - nothing committed yet: the refusal is rethrown as is, named "Invoice X:" (the batch is still
 *     all-or-nothing);
 *   - 1..N-1 committed: a 409 `PRICE_ADJUSTMENT_PARTIAL` whose body lists `applied` (invoice ids),
 *     `refused` ({invoiceId, invoiceNumber, code, message}; the code is echoed only when it is a KNOWN
 *     refusal code, else PRICE_ADJUSTMENT_REFUSED) and `skipped` (ids never attempted), with fixed copy. A busy
 *     503 (the invoice or its order, after the retries) counts as a refusal here;
 *   - B1058: invoice N COMMITTED and a post-commit sync then threw (the follow-up sync: commissions): the same 409
 *     with `applied` INCLUDING N and `syncFailed` ({invoiceId, invoiceNumber}) in place of `refused`. Never a
 *     bare error: the invoice is priced, so the operator must be told which one to look at. The raw error
 *     goes to the log, not the body. (Chosen over swallowing the throw; the run is
 *     idempotent. The linked order's totals are in the save itself: if they fail, this invoice rolls back too.)
 * A fault that is not a refusal and not post-commit (the database failing inside the tx) propagates unchanged,
 * after a warn naming what had committed and which invoice failed (SA-683: a 500 hides that).
 */
export async function applyBulkPriceAdjustment<T extends BulkTarget>(
  plans: ReadonlyArray<{ inv: T; localMap: Map<string, number> }>,
  apply: (inv: T, localMap: Map<string, number>, onCommitted: () => void) => Promise<void>,
  sourceId?: string,
): Promise<void> {
  const applied: string[] = [];
  for (const [index, { inv, localMap }] of plans.entries()) {
    let committed = false;
    const base = {
      code: API_ERROR_CODES.PRICE_ADJUSTMENT_PARTIAL,
      applied,
      skipped: plans.slice(index + 1).map((p) => p.inv.id),
      canRepeat: !sourceId || !applied.includes(sourceId), // once the source committed, a repeat changes nothing
    };
    const invoiceNumber = inv.invoiceNumber ?? null;
    try {
      await apply(inv, localMap, () => {
        committed = true;
        applied.push(inv.id);
      });
    } catch (e) {
      if (committed) {
        logPartial("post-commit sync failed", applied, inv.id, e);
        const repeatable = !sourceId || !applied.includes(sourceId);
        throw new ConflictException({
          ...base,
          canRepeat: repeatable,
          message: `${applied.length} of ${plans.length} invoices were updated; invoice ${invoiceLabel(inv)} was updated, but its follow-up sync (commissions) did not finish. ${repeatable ? "Review it, then run the change again." : "Check its commissions; running the change again will not repeat the sync."}`,
          syncFailed: { invoiceId: inv.id, invoiceNumber },
        });
      }
      // A busy 503 says "Nothing was saved": true for this invoice, not for the run once another one is saved.
      const why =
        applied.length > 0 && e instanceof ServiceUnavailableException
          ? new ConflictException({
              code: API_ERROR_CODES.PRICE_ADJUSTMENT_REFUSED,
              message: "Another change was in progress, so this invoice was not updated.",
            })
          : e;
      if (!isBulkRefusal(why)) {
        if (applied.length > 0) logPartial("fault", applied, inv.id, e);
        throw e;
      }
      const refusal = refusalNamingInvoice(inv, why);
      if (applied.length === 0) throw refusal;
      logPartial("refused", applied, inv.id, e);
      throw new ConflictException({
        ...base,
        message: `${applied.length} of ${plans.length} invoices were updated; invoice ${invoiceLabel(inv)} changed while saving — review it`,
        refused: {
          invoiceId: inv.id,
          invoiceNumber,
          code: reportedCode(why),
          message: refusal.message,
        },
      });
    }
  }
}

/**
 * The tax reference data for the lines being re-priced, read on the adjustment's own tx from the lines
 * re-read UNDER the Invoice lock (so a line whose category or product changed under the same id is
 * priced against ITS current category and pack, not the pre-lock one).
 *
 * F03/R3/T-B57: the tracked-category tax config for every REGULATED line being re-priced, so a
 * PERCENT_OF_SALE (or other category-taxed) line's categoryTaxAmount is re-derived from its NEW
 * subtotal. Each such line's PRODUCT unitsPerBox too, so linePieceQty can expand a boxed line ordered
 * in SELLING UNITS: create only snapshots unitsPerBox on box-split lines while it computed the ORIGINAL
 * levy from the product's box size, so without this fallback a per-unit levy collapses by a factor of
 * unitsPerBox on the first re-price (the same fetch orders.service.recomputeLineCategoryTaxes carries).
 */
export async function loadPriceAdjustmentReference(
  tx: PriceReferenceDb,
  items: any[],
  localPriceMap: Map<string, number>,
): Promise<{
  categoriesById: Map<string, any>;
  unitsPerBoxByProduct: Map<string, number>;
}> {
  const regulated = items.filter((i) => localPriceMap.get(i.id) != null && i.trackedCategoryId);
  // B297 PR3 (A3): the live category only prices a NULL-trio line (once, then stamps it); a line with its own
  // snapshot is priced at THAT, so its category is not read.
  const catIds = [
    ...new Set(regulated.filter((i) => hasNullTrio(i)).map((i) => i.trackedCategoryId as string)),
  ];
  const productIds = [...new Set(regulated.map((i) => i.productId).filter(Boolean))] as string[];
  const cats = catIds.length
    ? await tx.trackedCategory.findMany({ where: { id: { in: catIds } } })
    : [];
  const products = productIds.length
    ? await tx.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, unitsPerBox: true },
      })
    : [];
  return {
    categoriesById: new Map<string, any>(cats.map((c: any) => [c.id, c])),
    unitsPerBoxByProduct: new Map<string, number>(
      products.map((pr: any) => [pr.id, Number(pr.unitsPerBox ?? 0)]),
    ),
  };
}

/**
 * The adjustment tx's FIRST statement (N-3): the Invoice row lock, BEFORE any InvoiceItem row is
 * written. The order-edit path takes the Invoice first and its rows after (orders.service
 * resync), so locking the items first here could deadlock against it. Everything the adjustment
 * decides on is then re-read UNDER the lock (N-1/N-2): the status guard is re-checked (a payment or
 * write-off that landed after the pre-lock read is a 409, never an adjustment of a settled invoice),
 * the payments feed the recomputed status, and the returned `items` are the lines the caller builds
 * its writes from. A line added or removed since the pre-lock read is a 409 too, but not on an order's invoice: an order
 * save makes its lines anew (`pricesNow`).
 */
export async function lockInvoiceForPriceAdjustment(tx: any, inv: any): Promise<any> {
  await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${inv.id} FOR UPDATE`;
  const live = await tx.invoice.findUnique({
    where: { id: inv.id },
    include: { items: true, payments: true, ...DISCOUNT_SOURCE_SELECT }, // SA-1141 R6: the row's own mode
  });
  if (!live) return inv;
  if (
    (live.status === InvoiceStatus.PAID && !paidByDiscounts(live)) ||
    live.status === InvoiceStatus.WRITTEN_OFF ||
    live.status === InvoiceStatus.VOID
  ) {
    throw new ConflictException({
      code: API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY,
      message: `The invoice became ${live.status} while the price was being adjusted. Issue a credit memo instead.`,
    });
  }
  const ids = (rows: any[]) =>
    rows
      .map((r) => r.id)
      .sort()
      .join("|");
  if (!inv.orderId && ids(live.items ?? []) !== ids(inv.items ?? [])) {
    throw new ConflictException({
      code: API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY,
      message: "The invoice's lines changed while the price was being adjusted. Retry.",
    });
  }
  const merged = { ...inv, ...live };
  // SA-814e: the order's other invoices, counted under the same lock (the guard's allocation tolerance)
  if (merged.orderId) merged.orderInvoiceCount = await countOrderInvoices(tx, merged.orderId);
  return merged;
}

/**
 * W-3195: with "Invoice edits move stock" off, an order save brings its open drafts in step only after its own commit, and
 * says so in its revision (`later`). While that still waits, the same step runs here first. A part draft nothing waits for
 * stays one, and an issued invoice is never rebuilt here. Called under the Order lock.
 */
export async function bringDraftInStep(invoices: InvoicesService, tx: any, inv: any) {
  const { id, orderId, updatedAt } = inv;
  // scan-ok: draft-payment-not-void — this is the INVOICES' own status, no payment is read.
  const order = { include: { invoices: { where: { status: { not: "VOID" } } } } };
  const edit = await tx.orderRevision.findFirst({
    where: { orderId, source: "EDIT", createdAt: { gt: updatedAt } },
    orderBy: { revisionNumber: "desc" },
    select: { snapshot: true, createdAt: true, order },
  });
  const later = edit?.snapshot?.later;
  if (!later) return;
  const drafts = edit.order.invoices.filter((i: any) => i.status === InvoiceStatus.DRAFT);
  const done = drafts.some((d: any) => d.updatedAt >= edit.createdAt);
  if (done || !drafts.some((d: any) => d.id === id)) return;
  if (later.delivered && drafts.length < edit.order.invoices.length) return; // it would rebuild the issued one too
  if (later.delivered)
    return invoices.resyncOrderInvoicesForEdit(orderId, undefined, tx, new AfterCommit());
  const split = later.split ? { shortDraftIsPartial: false } : {};
  const opts = { basis: "order", owed: true, ...split, follows: !!later.split, tx } as const;
  const out = await invoices.reconcileOrderDraftInvoice(orderId, opts);
  if (later.split && out === RECONCILE_PARTIALS) await invoices.followPartialPrices(orderId, tx);
}

/**
 * W-3195: the prices, after the order's own change (`step`). Is that refused (its discount is more than the goods), they
 * go on the draft as it stands. Is the change on it already and leaves no room, none is set and the answer says so.
 */
export async function pricedInStep(
  tx: any,
  step: () => Promise<unknown>,
  price: (tx: any) => Promise<void>,
  inv: BulkTarget & { updatedAt: Date },
): Promise<string | void> {
  await tx.$executeRaw`SAVEPOINT order_change`;
  try {
    await step();
    await price(tx);
  } catch (e) {
    if (!isBulkRefusal(e)) throw e;
    await tx.$executeRaw`ROLLBACK TO SAVEPOINT order_change`;
    return price(tx).catch(async (why) => {
      if (!isBulkRefusal(why) || codeOf(why) !== API_ERROR_CODES.MONEY_INVARIANT) throw why;
      const now = await tx.invoice.findUnique({ where: { id: inv.id } }); // discount-source: exempt (reads the time)
      if (!(now?.updatedAt > inv.updatedAt)) throw why;
      return `${invoiceLabel(inv)} was changed at the same moment, so its prices stayed the same. ${why.message}`;
    });
  }
}

/** W-3195: a line an order save made anew takes the price typed for it: found by its link, else as its product's one line. */
export function pricesNow(was: any[], now: any[], prices: Map<string, number>) {
  const next = new Map<string, number>();
  const key = (l: any) => [l.productId ?? l.description, l.unitLabel ?? ""].join("|");
  for (const r of was) {
    const [mine, same] = [was, now].map((rows) => rows.filter((l) => key(l) === key(r)));
    const line =
      now.find((l) => l.id === r.id) ??
      same.find((l) => l.orderItemId && l.orderItemId === r.orderItemId) ??
      (mine.length === 1 && same.length === 1 ? same[0] : undefined);
    if (line && prices.has(r.id)) next.set(line.id, prices.get(r.id)!);
  }
  return next;
}

/**
 * B1051: dollars by which the CONFIRMED payments exceed the invoice's new total (0 when they do not). Both
 * sides are rounded to cents BEFORE the comparison (L-170), so paid == new total is NOT an overpayment.
 * Nothing paid is never an overpayment: an invoice that is ALREADY insane (a negative total, SA-651 NOT-WORSE)
 * may still be re-priced when the edit improves it, and "$0 paid > -$60" must not read as $60 overpaid.
 * The one place the figure is derived: the pre-flight (`preflightBulkPriceAdjustment`) and the in-tx guard
 * below both call it.
 */
export function overpaymentOf(confirmedPaid: number, newTotal: number): number {
  const paid = roundMoney(confirmedPaid);
  return paid > 0 ? Math.max(0, roundMoney(paid - roundMoney(newTotal))) : 0;
}

/**
 * The overpaid-list entry of one invoice (null when the CONFIRMED payments do not exceed its new total): what
 * both the pre-flight's collected 400 and the in-tx guard's 400 carry, so every overpay refusal has the SAME
 * `overpaid` shape (B1058).
 */
function overpaidEntry(
  inv: BulkTarget,
  confirmedPaid: number,
  newTotal: number,
  kept: number, // what only its line discounts bring it below what is paid waits on the invoice (W-3647)
): PriceAdjustmentOverpaidInvoice | null {
  const overpaidBy = overpaymentOf(confirmedPaid, newTotal);
  return overpaymentOf(confirmedPaid, newTotal + kept) > 0
    ? {
        invoiceId: inv.id,
        invoiceNumber: inv.invoiceNumber ?? null,
        paid: roundMoney(confirmedPaid),
        newTotal: roundMoney(newTotal),
        overpaidBy,
      }
    : null;
}

/**
 * B1051: a price adjustment must never take an invoice's total BELOW what the customer has already paid
 * (CONFIRMED payments, the same basis the status recompute uses, read under the Invoice lock). A settled
 * (PAID) invoice is refused up front with "issue a credit note instead"; a re-price that would MAKE the
 * invoice overpaid is the same act and gets the same answer. DRAFT and PENDING payments are not counted.
 * B1058: this is the RACE re-judge for a bulk run (its pre-flight judges every target first); it is the
 * only judge for the SINGLE scope. Tagged PRICE_ADJUSTMENT_OVERPAYS, and the body ALWAYS carries the
 * one-entry `overpaid` list (the client renders from it, never from `message`).
 */
export function assertNotOverpaidByPriceChange(
  confirmedPaid: number,
  newTotal: number,
  inv: BulkTarget,
  kept = 0,
): void {
  const entry = overpaidEntry(inv, confirmedPaid, newTotal, kept);
  if (entry) {
    throw new BadRequestException({
      code: API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS,
      message:
        `This price change would leave the invoice overpaid by ${money(entry.overpaidBy)} ` +
        `(paid ${money(entry.paid)}, new total ${money(entry.newTotal)}). ` +
        `Issue a credit memo instead.`,
      overpaid: [entry],
    });
  }
}

/**
 * The transaction body of `applyPriceAdjustment` (B662), AFTER the line writes (those stay in the service so the
 * order/invoice line-writer coverage scanners still see this writer): recompute the invoice totals from the fresh
 * lines, persist them with the status recomputed from CONFIRMED payments against the NEW total
 * (F03/R4/T-B74: a lowered total a payment already covered must not keep a stale SENT/PARTIAL status), and
 * sync the regulated ledger, all in `tx` so they commit or fail TOGETHER. B1051: a total BELOW the CONFIRMED
 * payments is refused (`assertNotOverpaidByPriceChange`), never written: recomputeStatus would land PAID and
 * balanceDue floors at 0, so the customer's overpayment would show nowhere. The refusal throws before any
 * write of this function, and the caller's line writes roll back with it. Category (excise) tax is persisted per
 * line and is NOT part of taxRate: omitting it would under-bill excise and propagate the shortfall to the
 * linked order. The per-line write honours exemption, so this sum is exemption-correct by construction.
 * paidAt is paired with the status like every sibling status writer, or a PAID invoice keeps paidAt NULL and
 * vanishes from every "status: PAID + paidAt" revenue window.
 */
export async function commitPriceAdjustment(args: {
  inv: any;
  itemUpdates: Array<{ id: string; data: Record<string, any> }>;
  auditLine: string;
  tx: any;
  /** SA-814c: the customer's exemption, applied by the totals exactly as at creation. */
  isTaxExempt: boolean;
  recomputeStatus: (paid: number, total: number, dueDate: Date | null, status: any) => any;
  ledger: Pick<RegulatedLedgerService, "correctSaleForPriceChange">;
  resync: (invoiceId: string, orderId: string | null, items: any[], db: any) => Promise<void>;
  /** C-2b: the credit check, resolved once off-tx; judges this invoice's raise under its lock (not a DRAFT's). */
  creditCheck?: CreditCheck;
}): Promise<void> {
  const { inv, itemUpdates, auditLine, tx, recomputeStatus, isTaxExempt } = args;
  const updatedItems: any[] = await tx.invoiceItem.findMany({ where: { invoiceId: inv.id } });
  const { subtotal, taxAmount, total, kept } = totalsFromLines(
    updatedItems,
    inv,
    isTaxExempt,
    discountModeOf(inv),
  );
  const existingInternal = inv.internalNotes ?? "";
  const confirmedPaid = sumConfirmed(inv.payments);
  assertNotOverpaidByPriceChange(confirmedPaid, total, inv, kept); // B1051: before ANY invoice or ledger write
  // C-2b: the raise of an issued plain invoice, before any invoice or ledger write (the line writes roll back with it).
  if (inv.status !== InvoiceStatus.DRAFT)
    await assertIssuedRaiseCredit(tx, inv, args.creditCheck, total, false, true);
  const newStatus = recomputeStatus(confirmedPaid, total, inv.dueDate ?? null, inv.status);
  await tx.invoice.update({
    where: { id: inv.id },
    data: {
      subtotal,
      taxAmount,
      total,
      status: newStatus,
      paidAt: newStatus === InvoiceStatus.PAID ? new Date() : null,
      internalNotes: existingInternal ? `${existingInternal}\n${auditLine}` : auditLine,
    },
  });
  await syncLedgerAfterPriceChange(
    args,
    inv,
    updatedItems,
    new Set(itemUpdates.map((u) => u.id)),
    tx,
  );
}
