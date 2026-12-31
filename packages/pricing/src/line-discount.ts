import { computeInvoiceLineTotal } from "./invoice-totals";
import {
  computeLineSubtotal,
  lineAmbiguityDetail,
  prorateLineSubtotal,
  roundMoney,
} from "./pricing";
import { showOriginalPrice } from "./show-original-price";

/** The stored line facts a discount is read from (an invoice line as captured). */
export interface LineDiscountInput {
  /** The stored line subtotal: what was actually charged (after free units and manual discount). */
  storedSubtotal: number;
  /** Price per selling unit as charged (a BOX price on a boxed line). */
  unitPrice: number;
  /** The list price before a promotion or override; null when the line was not re-priced. */
  originalPrice: number | null;
  priceType?: string | null;
  /** The stored manual line discount amount (already taken off the stored subtotal). */
  discount: number | null;
  qty: number;
  boxes: number | null;
  pieces: number | null;
  unitsPerBox: number | null;
  /** BUY_N_GET_M free selling units on the line; null/0 for every other line. */
  freeUnits: number | null;
}

/**
 * W-1498: the money the buyer did not pay on one line, read back from its stored facts: the line at
 * its shown base price (the list price when the documents show it, else the charged unit price)
 * minus what was actually charged. One rule for every reader (L-427); the list-shown predicate is
 * `showOriginalPrice`, the same one the invoice PDF and receipts use.
 *
 * - Ambiguous legacy shapes: component formula, every subtotal on the SAME stored shape.
 * - A stored line that agrees with the formula (within a telescoped cent): base minus formula, and
 *   0 for a full-price line (no cent noise).
 * - A stored line that disagrees (a capped partial bill of a BOGO line): base minus stored, falling
 *   back to the component formula if that would be negative.
 */
export function lineDiscountOf(input: LineDiscountInput): number {
  const shape = {
    qty: Number(input.qty),
    boxes: input.boxes,
    pieces: input.pieces,
    unitsPerBox: input.unitsPerBox,
  };
  const unitPrice = Number(input.unitPrice) || 0;
  const manual = Math.max(0, Number(input.discount ?? 0) || 0);
  const freeUnits = Math.max(0, Number(input.freeUnits ?? 0) || 0);
  const listShown = showOriginalPrice(
    { unitPrice, originalPrice: input.originalPrice, priceType: input.priceType },
    false,
  );
  const listPrice = listShown ? Number(input.originalPrice) : unitPrice;
  const cls = (price: number, free = 0) =>
    computeLineSubtotal({ ...shape, unitPrice: price, freeUnits: free });

  const components = () =>
    manual +
    (listShown ? Math.max(0, cls(listPrice) - cls(unitPrice)) : 0) +
    (cls(unitPrice) - cls(unitPrice, freeUnits));

  if (lineAmbiguityDetail(shape) != null) return roundMoney(Math.max(0, components()));

  const recomputed = computeInvoiceLineTotal({ ...shape, unitPrice, freeUnits, discount: manual });
  const baseAmount = cls(listPrice);
  const stored = Number(input.storedSubtotal) || 0;

  if (Math.abs(roundMoney(stored - recomputed)) <= 0.01) {
    if (!listShown && manual <= 0 && freeUnits <= 0) return 0;
    return roundMoney(Math.max(0, baseAmount - recomputed));
  }
  const residual = baseAmount - stored;
  if (residual >= 0) return roundMoney(residual);
  return roundMoney(Math.max(0, components()));
}

/** A stored order or invoice line, as the database hands it over. */
export interface HeldLineMoney {
  qty?: unknown;
  boxes?: unknown;
  pieces?: unknown;
  unitsPerBox?: unknown;
  unitPrice?: unknown;
  promoFreeUnits?: unknown;
  subtotal?: unknown;
  product?: { unitsPerBox?: unknown } | null;
}

/**
 * W-3647: the discount a stored line holds: its own figures (price, quantity, packs, free units) less its stored amount.
 * An old line may count pieces beside a box price, so it is read both ways: the gap nearest to `recorded` wins (what the
 * column or the invoice rows say it gives), or the smallest one where nothing is recorded.
 */
export function heldLineDiscount(line: HeldLineMoney, recorded = 0): number {
  if (line.subtotal == null) return 0;
  const n = (v: unknown) => (v == null ? null : Number(v));
  const [qty, unitPrice] = [Number(line.qty), Number(line.unitPrice)];
  const shape = {
    qty,
    boxes: n(line.boxes),
    pieces: n(line.pieces),
    unitsPerBox: n(line.unitsPerBox),
  };
  const unclear = lineAmbiguityDetail(shape);
  if (unclear && unclear.reason !== "BOXED_NO_SPLIT") return 0;
  const pack = shape.unitsPerBox || Number(line.product?.unitsPerBox ?? 0);
  const inPieces = { boxes: Math.floor(qty / pack), pieces: qty % pack, unitsPerBox: pack };
  const gaps = [shape, ...(pack > 1 ? [{ ...shape, ...inPieces }] : [])]
    .map((s) =>
      computeLineSubtotal({ ...s, unitPrice, freeUnits: Number(line.promoFreeUnits ?? 0) }),
    )
    .map((own) => roundMoney(own - Number(line.subtotal)))
    .filter((gap) => gap >= 0);
  const [gap = 0] = gaps.sort((a, b) => Math.abs(a - recorded) - Math.abs(b - recorded) || a - b);
  return gap > 0.01 ? gap : 0;
}

/** A line with the discount it gives, and what its tax and levy are worked out from. */
export interface KeptDiscountLine {
  discount?: unknown;
  subtotal?: unknown;
  taxRate?: unknown;
  categoryTaxAmount?: unknown;
  categoryTaxType?: string | null;
  categoryTaxRate?: unknown;
  categoryPriceIncludesTax?: boolean | null;
}

/**
 * W-3647: what the lines' discounts take off an invoice, with the tax and the levy by value on them. Every check that
 * compares money with a total adds this one figure (`mayHold`, and "is it below what is paid").
 */
export function keptDiscounts(
  lines: ReadonlyArray<KeptDiscountLine>,
  { isTaxExempt = false }: { isTaxExempt?: boolean | null } = {},
): number {
  const perDollar = (l: KeptDiscountLine) => {
    if (isTaxExempt) return 1;
    const rate = Number(l.categoryTaxRate ?? 0);
    const levy =
      l.categoryTaxType == null || l.categoryTaxRate == null
        ? Number(l.categoryTaxAmount ?? 0) / (Number(l.subtotal) || 1) // an old line has no rate of its own
        : l.categoryTaxType !== "PERCENT_OF_SALE"
          ? 0 // by unit or volume: a discount doesn't change it
          : l.categoryPriceIncludesTax
            ? rate / (1 + rate)
            : rate;
    return 1 + Number(l.taxRate ?? 0) + levy;
  };
  return roundMoney(lines.reduce((n, l) => n + Number(l.discount ?? 0) * perDollar(l), 0));
}

/** What an order line's other bills left of it, at the line's own price. With `billedQty` alone they were made in order. */
export interface LineLeft {
  /** The whole line's goods, before its discount. */
  goods: number;
  billedQty: number;
  freeGiven?: number;
  goodsLeft?: number;
  discountLeft: number;
  /** What of its discount the line gave way to the order's own discount, and no bill has yet. */
  gaveWayLeft?: number;
  /** No facts to share by: `goods` is the line's amount, billed in order and in proportion. */
  plain?: boolean;
}

/**
 * W-3647: one bill of an order line, for the invoice builder and the Split window. Its goods are what it is paid for; it
 * takes that part of the discount left. The bill that completes the line takes all that is left, so the bills come to the
 * line's amount. `freeSize`: what one free unit counts in `qty`; `own`: the discount the bill has already.
 */
export function lineShare(
  line: { qty: number; freeUnits: number; freeSize: number },
  billQty: number,
  left: LineLeft,
  own?: number,
) {
  const { goods, billedQty, gaveWayLeft = 0 } = left;
  if (left.plain) {
    const free = (q: number) =>
      line.qty > 0 ? Math.min(line.freeUnits, Math.floor((line.freeUnits * q) / line.qty)) : 0;
    return {
      freeUnits: line.qty > 0 ? free(billedQty + billQty) - free(billedQty) : line.freeUnits,
      ...{ discount: 0, lineDiscount: 0 },
      subtotal: prorateLineSubtotal(
        ...([goods, billQty, line.qty, line.freeUnits, line.freeSize, billedQty] as const),
      ),
    };
  }
  const paidOf = (qty: number, free: number) => Math.max(0, qty - free * line.freeSize);
  const basis = paidOf(line.qty, line.freeUnits) || line.qty;
  const worthOf = (paid: number) => roundMoney((goods * Math.min(paid, basis)) / (basis || 1));
  const freeThrough = (qty: number) =>
    Math.min(line.freeUnits, Math.floor((line.freeUnits * qty) / (line.qty || 1) + 1e-9));
  const given = left.freeGiven ?? freeThrough(billedQty);
  const before = paidOf(billedQty, given);
  const goodsLeft = left.goodsLeft ?? roundMoney(goods - worthOf(before));
  const last = billedQty + billQty >= line.qty - 0.0005;
  const due = Math.max(0, freeThrough(billedQty + billQty) - given);
  const freeUnits = last
    ? Math.max(0, line.freeUnits - given)
    : Math.min(due, Math.floor(billQty / line.freeSize));
  const paid = paidOf(billQty, freeUnits);
  // cents: while the others hold just their share, this one ends where the line's running total does
  const inStep = Math.abs(goods - goodsLeft - worthOf(before)) < 0.005;
  const next = inStep ? roundMoney(worthOf(before + paid) - worthOf(before)) : worthOf(paid);
  const worth = last ? goodsLeft : Math.min(goodsLeft, next);
  const part = last || worth === goodsLeft ? 1 : worth / goodsLeft;
  const lineDiscount = own ?? roundMoney(left.discountLeft * part);
  const taken = Math.min(lineDiscount, worth) - roundMoney(gaveWayLeft * part);
  const discount = Math.max(0, roundMoney(taken));
  return { freeUnits, subtotal: roundMoney(worth - discount), discount, lineDiscount };
}
