/**
 * Shared "how much of this product has already been returned" accounting for
 * returns.service.ts — split out of `create()` so the same numbers are used by
 * both the STANDARD post-delivery flow and the (PR-1c/1d) INLINE capture flow.
 *
 * CORRECTED (live production regression, B661/B671 fix round 2): `OrderItem.qty` is stored in
 * the LINE's OWN unit — boxes for a box-unaware boxed line, not pieces; `regulatedUnitBasis`
 * (`packages/pricing`) is what expands it to pieces, at write time, for the regulated ledger
 * only. `ReturnItem.qty` for a STANDARD return mirrors `OrderItem.qty` (same unit; `standardReturnPieces`
 * below converts a typed qty to pieces only for the CAP, never on disk), so it is ALSO the line's own unit, not
 * pieces — the prior version of this comment claimed the opposite, and
 * `RegulatedLedgerService.reverseReturnEntries` trusted it, comparing a box count against a
 * piece-denominated remaining balance and reversing ~8% of a fully-returned box-unaware sale.
 * `reverseReturnEntries`'s own `returnedUnit: "LINE_UNIT"` (the standard caller) vs `"PIECES"`
 * (the INLINE caller, whose `ReturnItem.qty` genuinely IS pieces — see
 * `inline-returns.service.ts`'s `capture()`) is the fix; this file's own comparisons
 * (over-return refusal, prior-returned sums) never needed pieces and are unaffected — this is a
 * documentation correction only, no logic in this file changes.
 *
 * SA-158 (B650/B754/B671): the over-return CAP and the prior-returned sum are computed in PIECES.
 * `standardReturnPieces` converts a typed qty (line unit) with the product's pack factor, resolved by
 * the same `resolvePackFactors` the restock resolver uses (`productPackBasis`); an unknown pack, or a
 * product on lines with different factors, is REFUSED with a 409 — never booked as factor 1.
 * `ReturnItem.qty` on disk, and every money figure, stay in the line's own unit.
 *
 * STOCK (B665, this branch): the restock path converts through `common/line-pack-factors.ts` (`legacyLinePieces`) and never assumes this axis is pieces; an
 * unknown pack books no movement and PARKS. The regulated ledger's own axis is handled by
 * `reverseReturnEntries`'s `returnedUnit` above, not here.
 */

import { billedAtSoldSize } from "../products/billed-at-sold-size";
import { regulatedUnitBasis } from "@routeflow/pricing";
import { ConflictException } from "@nestjs/common";
import {
  needsPackResolution,
  resolvePackFactors,
  type PackLine,
} from "../common/line-pack-factors";
import { piecesPerQtyOf } from "../credit-notes/line-credit-headroom";
import { DEAD_RETURN_STATUSES } from "./return-statuses";
import { orderStockReference } from "../orders/order-stock";
import {
  addLineBases,
  basisKeyOf,
  lineBasisKey,
  liveInvoiceItemsByLine,
  orderPackBasis,
  packCleared,
  packLinesOf,
  type ProductPackBasis,
} from "./returns-restock-pieces";

/** The order-line columns `resolvePackFactors` reads — shared by every loader of this order's lines. */
export const PACK_LINE_SELECT = {
  id: true,
  productId: true,
  qty: true,
  deliveredQty: true, // IF-1S PR 2 amendment: the return cap reads what left (`shippedQtyOf`)
  status: true,
  position: true,
  boxes: true,
  pieces: true,
  unitsPerBox: true,
  unitLabel: true,
  createdAt: true, // W-3008: sizes a plain line sold before its product's pack changed
  product: { select: { unitsPerBox: true } },
} as const;

export interface OrderLineForPieces {
  /** Feeds `resolvePackFactors`; absent on a fixture line that carries no pack evidence. */
  id?: string;
  productId: string | null;
  qty: unknown;
  /** What was delivered, in the line's own unit (absent on a fixture line: read as 0). */
  deliveredQty?: unknown;
  status?: string | null;
  position?: number | null;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
  unitLabel?: string | null;
  product?: { unitsPerBox?: number | null } | null;
}

export interface OrderForPieces {
  lineItems: OrderLineForPieces[];
}

/**
 * Sold qty for (order, product) = the SUM of the product's non-CANCELLED lines on that
 * order, in EACH line's own unit (boxes for a box-unaware line — see the corrected file
 * header; the function/param names here predate that correction and are kept as-is to avoid
 * an unrelated rename). Fixes the B4/m-6 undercount: the pre-fix code picked a single
 * `.find()`-matched line, so a product split across two lines on the same
 * order (a re-added line, a post-edit split) undercounted what was actually
 * sold.
 */
export function soldQtyForProduct(order: OrderForPieces, productId: string): number {
  return (order.lineItems ?? [])
    .filter((li) => li.productId === productId && li.status !== "CANCELLED")
    .reduce((sum, li) => sum + shippedQtyOf(li), 0);
}

/**
 * IF-1S PR 2 amendment (lead 12-01): what left on a line, in its own unit: `max(qty, deliveredQty)`, the same figure the
 * order's SALE rows book. A line billed down below what was delivered ("kept" on an invoice-led sale, billed 0) still has
 * its delivered pieces out with the customer, so a return of them is taken (and `lineNeverBilled` says nobody paid for
 * them). On every line whose qty is at least its delivered figure this is `qty`, master's cap.
 */
export function shippedQtyOf(li: { qty: unknown; deliveredQty?: unknown }): number {
  return Math.max(Number(li.qty ?? 0), Number(li.deliveredQty ?? 0));
}

/**
 * The product's first non-CANCELLED line in `position` order (nulls last) —
 * the same line `create()`'s original `lineItems.find` selected, kept so a caller
 * can still name "the line this return is against" the same way `create()` always
 * has. Not used by the pack conversion, which resolves per PRODUCT (`productPackBasis`).
 */
export function firstNonCancelledLine(
  order: OrderForPieces,
  productId: string,
): OrderLineForPieces | undefined {
  const candidates = (order.lineItems ?? []).filter(
    (li) => li.productId === productId && li.status !== "CANCELLED",
  );
  return [...candidates].sort((a, b) => {
    const ap = a.position ?? Number.MAX_SAFE_INTEGER;
    const bp = b.position ?? Number.MAX_SAFE_INTEGER;
    return ap - bp;
  })[0];
}

/**
 * The pack basis of every product on the order's non-cancelled lines: a line's factor comes from
 * `resolvePackFactors` (own split, unit-aware label, else its one linked live InvoiceItem), and a
 * product's factor from `productPackBasis` (all lines must agree). Only the ambiguous lines touch the
 * DB (`tx.invoiceItem`), so a split or unit-aware order costs no extra query. B1531: a product with no live line reads a proven
 * pack from its cancelled lines (`orderPackBasis`).
 */
export async function standardPackBases(
  tx: any,
  orderId: string,
  lines: OrderLineForPieces[],
  loadInvoiceItems: (lineIds: string[]) => Promise<Map<string, any[]>> = liveInvoiceItemsByLine(tx),
): Promise<Map<string, ProductPackBasis>> {
  const scoped = packLinesOf(lines ?? []);
  const packs = await resolvePackFactors({
    orderId,
    lines: scoped as PackLine[],
    loadInvoiceItems,
  });
  const out = new Map<string, ProductPackBasis>();
  for (const li of scoped) {
    if (!out.has(li.productId as string))
      out.set(li.productId as string, orderPackBasis(scoped, packs, li.productId as string));
  }
  await addLineBases(tx, scoped, packs, out);
  return out;
}

/**
 * The pack basis of every product on each of SEVERAL orders (the returns list prices a page of rows), keyed by order id, with ONE
 * invoice-item read for the whole page instead of one per row: only the ambiguous lines (a pack with no split) need the
 * evidence, so a page with none costs no query at all.
 */
export async function standardPackBasesForOrders(
  tx: any,
  orders: Array<{ id?: string | null; lineItems?: OrderLineForPieces[] | null }>,
): Promise<Map<string, Map<string, ProductPackBasis>>> {
  const out = new Map<string, Map<string, ProductPackBasis>>();
  const withLines = orders.filter((o) => o?.id && (o.lineItems?.length ?? 0) > 0);
  const ambiguousIds = new Set<string>();
  for (const o of withLines)
    for (const li of packLinesOf(o.lineItems as OrderLineForPieces[]))
      if (li.id && needsPackResolution(li as PackLine)) ambiguousIds.add(li.id);
  const evidence =
    ambiguousIds.size > 0
      ? await liveInvoiceItemsByLine(tx)([...ambiguousIds])
      : new Map<string, any[]>();
  const fromCache = async (ids: string[]) =>
    new Map(ids.filter((id) => evidence.has(id)).map((id) => [id, evidence.get(id) as any[]]));
  for (const o of withLines) {
    const id = o.id as string;
    if (out.has(id)) continue;
    out.set(id, await standardPackBases(tx, id, o.lineItems as OrderLineForPieces[], fromCache));
  }
  return out;
}

/** A product's factor, or the reason it has none. Never factor 1 for unknown (the B650 bug). */
export function packFactorOrReason(
  bases: Map<string, ProductPackBasis>,
  productId: string,
): { factor: number } | { unknown: true; reason: string } {
  const basis = bases.get(productId);
  if (!basis || "noLines" in basis)
    return {
      unknown: true,
      reason: `Quantity basis unknown for product ${productId}: no live order line`,
    };
  if ("unknown" in basis)
    return {
      unknown: true,
      reason: `Quantity basis unknown for product ${productId}: ${basis.reason}`,
    };
  if ("mixed" in basis)
    return {
      unknown: true,
      reason: `Product ${productId} is on order lines with different pack sizes (${basis.factors.join(" and ")} pieces per unit), so a returned quantity cannot be attributed to one; return it inline, per line.`,
    };
  return { factor: basis.factor };
}

/**
 * The factor (pieces per line unit) for a product, or a 409. Mixed factors cannot attribute a
 * product-level typed qty to a line: the operator returns it inline, per line. The messages carry a
 * product id and factors only.
 */
export function requirePackFactor(bases: Map<string, ProductPackBasis>, productId: string): number {
  const res = packFactorOrReason(bases, productId);
  if ("unknown" in res) throw new ConflictException(res.reason);
  return res.factor;
}

/**
 * SA-161: how a STANDARD return's cap runs for a product. `pieces` when the factor is known;
 * `lineUnit` when EVERY live line is unresolvable (the legacy box-unaware shape): typed and sold share
 * the line's own unit, so the cap is exact with no pack (master's arithmetic) — no pack is guessed or
 * written. Anything else that cannot be classified (mixed factors, no line, an unresolvable line beside a
 * resolvable one) is a 409.
 */
export function capBasis(
  bases: Map<string, ProductPackBasis>,
  productId: string,
): { mode: "pieces"; factor: number } | { mode: "lineUnit"; size?: number } {
  const basis = bases.get(productId);
  if (basis && "unknown" in basis && basis.singleUnit)
    return { mode: "lineUnit", size: basis.size };
  return { mode: "pieces", factor: requirePackFactor(bases, productId) };
}

/**
 * B1531: the pieces each product's order SALE rows booked OUT of stock for this order (`orderStockReference`, CREATE and
 * EDIT alike: a rise is negative, a credit positive), never below 0. Pooled per product, because a SALE row names no line.
 * A product with no SALE row on the order has no key (an untracked product, an old reference): there is no stock truth.
 */
export async function bookedOutByProduct(
  tx: { stockMovement: { findMany: (args: any) => Promise<any[]> } },
  orderId: string,
): Promise<Map<string, number>> {
  const rows = await tx.stockMovement.findMany({
    where: { reference: orderStockReference(orderId), type: "SALE" },
    select: { productId: true, quantity: true },
  });
  const net = new Map<string, number>();
  for (const r of rows) net.set(r.productId, (net.get(r.productId) ?? 0) - Number(r.quantity));
  return new Map([...net].map(([productId, out]) => [productId, Math.max(0, out)]));
}

/**
 * B1531: what left the shelf for a product beyond what its order lines still say, in PIECES. `pieces` = booked out (the
 * order's SALE rows) minus the product's live lines in pieces (each line's qty times the product's pack factor), never below
 * 0; `factor` turns it back into the line unit. `unresolved` = the order booked the product out but no single pack converts
 * its lines (an unknown or mixed basis), so the gap cannot be known.
 */
export type ShelfGap = { pieces: number; factor: number } | { unresolved: true; reason: string };

/**
 * B1531: the ONE shelf gap the return cap (pooled and per line) and the never-billed freeze all read. A post-delivery draft
 * save lowers order lines to what was billed (`recomputeOrderFromInvoices`) while the order's SALE rows still show every piece
 * that left the shelf, so a reader of the lines alone refused goods that came back on the truck, or priced never-delivered
 * pieces as billed and refunded them. Product level, because a SALE row names no line: it covers a product on several lines
 * of one pack. A product with no SALE row has no entry (no stock truth: today's line basis is the known residual), and nor
 * does one with no line at all. A product DROPPED from the draft (every line cancelled) bills nothing, so all it booked out is
 * the gap, in the pack its cancelled lines prove (`orderPackBasis`); none proven is `unresolved`. IF-1S PR 2 moved "what
 * left" onto the line itself (`deliveredQty`, read through `shippedQtyOf`): the gap is now booked-out less what the live lines
 * say LEFT, so it is 0 on a line that kept its delivered qty and the residual on one lowered before that existed. Pure.
 */
export function shelfGapByProduct(
  lines: readonly OrderLineForPieces[],
  bookedOut: ReadonlyMap<string, number>,
  bases: Map<string, ProductPackBasis>,
): Map<string, ShelfGap> {
  const out = new Map<string, ShelfGap>();
  for (const [productId, booked] of bookedOut) {
    const mine = lines.filter((l) => l.productId === productId);
    if (mine.length === 0) continue;
    const live = mine.filter((l) => l.status !== "CANCELLED");
    const pack = packFactorOrReason(bases, productId);
    // W-3008: a line that counts by itself, in its own size
    const sizes = live.map((l) => {
      const b = bases.get(basisKeyOf(bases, productId, l.id));
      return b && ("factor" in b ? b.factor : "unknown" in b ? b.size : undefined);
    });
    const own = live.some((l) => bases.has(lineBasisKey(productId, l.id ?? "")));
    // IF-1S PR 2: what left on each line (`shippedQtyOf`), the figure the caps and `lineNeverBilled` add this gap to, so
    // a line that keeps its delivered qty leaves no gap and nothing is counted twice.
    const onLines = live.reduce((n, l, i) => n + shippedQtyOf(l) * (sizes[i] ?? NaN), 0);
    if (own && booked - onLines < 0.001) {
      out.set(productId, { pieces: 0, factor: 1 });
      continue;
    }
    // W-3157: every line sold at one known size: the gap is known in it, whatever the pack is today
    const size = new Set(sizes).size === 1 ? sizes[0] : undefined;
    if (own && size) {
      out.set(productId, { pieces: booked - onLines, factor: size });
      continue;
    }
    if ("unknown" in pack || own) {
      const reason = "unknown" in pack ? pack.reason : "its lines were sold at different sizes";
      out.set(productId, { unresolved: true, reason });
      continue;
    }
    out.set(productId, {
      pieces: Math.round(Math.max(0, booked - onLines) * 1000) / 1000,
      factor: pack.factor,
    });
  }
  return out;
}

/** A product's shelf gap in pieces, 0 for none or an unresolved one (the create refuses an unresolved truck return first). */
export const shelfPiecesOf = (gaps: ReadonlyMap<string, ShelfGap>, productId: string): number => {
  const g = gaps.get(productId);
  return g && "pieces" in g ? g.pieces : 0;
};

/**
 * Converts a STANDARD return DTO's typed `qty` (the LINE's own unit) to PIECES with the product's pack
 * factor, and returns a converter back to the line unit for refusal messages. Throws 409 for an unknown
 * or mixed basis (`requirePackFactor`). `create()` and the shared prior-returned reader both call this.
 */
export function standardReturnPieces(
  bases: Map<string, ProductPackBasis>,
  productId: string,
  qty: number,
): { pieces: number; toLineUnit: (pieces: number) => number } {
  const factor = requirePackFactor(bases, productId);
  return {
    pieces: qty * factor,
    toLineUnit: (pieces: number) => Math.round((pieces / factor) * 100) / 100,
  };
}

/**
 * B969 (SA-628p): the ONE axis a STANDARD return is priced on, shared by the refund preview (`priceReturn`), the single-invoice
 * itemiser and the mint, so they can never disagree. `pieces: true` => the returned qty is converted with `standardReturnPieces`
 * (the order line's pack factor) and each BILLED invoice item with `piecesPerQtyOf` (a box-split item's qty is already pieces,
 * a selling-unit item's is boxes x upb): pieces on BOTH sides, never a third axis. `pieces: false` is the legacy shape whose pack
 * no evidence proves (every live line unresolvable, `create()`'s `lineUnit` cap): typed and billed qty share the line's unit, so
 * the price runs in raw qty exactly as before. A mixed basis, an unknown basis beside a resolvable line, or billed items with
 * different factors on a product with no live line has no single axis: `unresolved`. So does the legacy line-unit shape
 * once a billed item carries a split (it counts pieces), the items' factors differ, or the order has 2+ creditable invoices. The mint refuses an
 * unresolved product 409 RETURN_MIXED_UNIT_PRODUCT; the preview reports 0 with a reason.
 */
export type ReturnPricingAxis = { pieces: boolean; returned: number } | { unresolved: true };

export function returnPricingAxis(
  bases: Map<string, ProductPackBasis>,
  productId: string,
  qty: number,
  billedItems: ReadonlyArray<Parameters<typeof piecesPerQtyOf>[0] & { qty?: unknown }>,
  /** 2+ creditable invoices: the order pool counts in pieces and refuses an unknown basis (`poolPieces`), so the price must too. */
  opts: { pooled?: boolean } = {},
): ReturnPricingAxis {
  const basis = bases.get(productId);
  if (basis && "factor" in basis)
    return { pieces: true, returned: standardReturnPieces(bases, productId, qty).pieces };
  if (basis && "unknown" in basis && basis.singleUnit) {
    // The legacy line-unit price needs a billed side that is ALSO in the line's unit. A billed item carrying a boxes/pieces
    // split counts PIECES (provably not the line's boxes), and items with different pieces-per-qty cannot be summed: both
    // are ambiguous (a line billed across several items parks, it is never read from the split), so refused, never priced raw.
    const live = billedItems.filter((it) => Number(it.qty) > 0);
    const splits = live.filter((it) => it.boxes != null || it.pieces != null).length;
    const hasSplit = splits > 0;
    // W-3008: with the line's size known, billed splits are its pieces and plain items its own unit, on any number of invoices
    if (basis.size != null && (!hasSplit || splits === live.length))
      return { pieces: hasSplit, returned: hasSplit ? qty * basis.size : qty };
    if (opts.pooled) return { unresolved: true };
    if (hasSplit || new Set(live.map(piecesPerQtyOf)).size > 1) return { unresolved: true };
    return { pieces: false, returned: qty };
  }
  if (basis && ("unknown" in basis || "mixed" in basis)) return { unresolved: true };
  // No live order line for the product (the pre-line / fixture shape): the billed items' own single factor, as the pool does.
  const factors = new Set(billedItems.filter((it) => Number(it.qty) > 0).map(piecesPerQtyOf));
  if (factors.size > 1) return { unresolved: true };
  return { pieces: true, returned: qty * ([...factors][0] ?? 1) };
}

/** Prior-returned for one product: pieces, or why it cannot be classified (SA-159/SA-161). */
export type PriorReturned =
  | { pieces: number }
  | {
      unknown: true;
      reason: string;
      /** SA-161: prior STANDARD qty in the line's own unit — the legacy-shape cap nets in these. */
      lineUnits: number;
      /** Prior INLINE qty in pieces: cannot be netted against line units without a factor. */
      inlinePieces: number;
    };

/** W-3008: one live returned count as stored: a STANDARD one in its line's own unit, an INLINE one in its bill row's pieces. */
export interface ReturnedCount {
  productId: string;
  lineId: string | null;
  inline: boolean;
  qty: number;
  /** The pieces that came through the door: a STANDARD one by the order's pack basis, null when that is unknown. */
  pieces: number | null;
  /** W-3157: nothing certain sizes this product's lines (`addLineBases`), so the return counts as it always did. */
  unsized?: boolean;
}

/**
 * W-3008: an earlier return in the pieces of the bill rows it came off. A Create Return counts units of the order line, and a
 * plain row bills those same units at its own pack, which can differ from the line's when the pack changed in between.
 */
export function billedPiecesReturned(
  count: ReturnedCount,
  rows: ReadonlyArray<{ qty: number; boxes: number | null; piecesQty: number }>,
): number {
  if (count.inline) return count.qty;
  if (count.unsized) return count.pieces ?? 0;
  const packs = new Set(rows.map((l) => (l.boxes == null && l.qty ? l.piecesQty / l.qty : null)));
  const [pack] = packs;
  return packs.size === 1 && pack != null
    ? regulatedUnitBasis({ qty: count.qty }, pack).unitBasisQty
    : (count.pieces ?? 0);
}

/**
 * W-3008: how many pieces may still come back on a line (`lineId` null: on all of the product's lines), counted at the door,
 * on a product whose pack was cleared and that a Record return already took from. Such a count is typed in pieces, while the
 * bill may read one unit of the line as one piece, or put pieces of one line on another's row. So here it uses up what left
 * (`bookedOut`), not a line. 0 = nothing to add to the line's own count. What is credited has its own check at the refund.
 */
export function leftAtTheDoor(
  counts: readonly ReturnedCount[],
  bases: ReadonlyMap<string, ProductPackBasis>,
  bookedOut: ReadonlyMap<string, number>,
  productId: string,
  lineId: string | null,
  sold: number,
): number {
  const mine = counts.filter((c) => c.productId === productId);
  if (!packCleared(bases, productId) || !mine.some((c) => c.inline)) return 0;
  const sum = (of: ReturnedCount[]) => of.reduce((n, c) => n + (c.pieces ?? Infinity), 0);
  const onLine = mine.filter((c) => !c.inline && (lineId == null || c.lineId === lineId));
  return Math.max(0, Math.min(sold - sum(onLine), (bookedOut.get(productId) ?? 0) - sum(mine)));
}

/** Minimal shape `returnedPiecesByProduct` needs from a transaction/prisma client. */
export interface ReturnsPiecesTx {
  orderItem?: {
    findMany: (args: any) => Promise<any[]>;
  };
  return: {
    findMany: (args: any) => Promise<any[]>;
  };
  returnItem: {
    findMany: (args: any) => Promise<any[]>;
  };
  invoiceItem?: {
    findMany: (args: any) => Promise<any[]>;
  };
}

/**
 * Prior-returned pieces per product for a SOURCE order — B4's shared reader,
 * keyed (orderId, productId). Sums BOTH:
 *  - STANDARD `Return` rows scoped by `Return.orderId` (today's only kind), and
 *  - INLINE `ReturnItem` rows scoped by `ReturnItem.sourceOrderId` (PR-1c/1d;
 *    always empty until an INLINE return exists — this function is wired to
 *    include them from day one so the over-return guard never has to be
 *    revisited when INLINE capture ships).
 * Excludes REJECTED/CANCELLED on both sides, matching `create()`'s existing
 * STANDARD-only exclusion.
 * W-3008: what named an order line is also kept under that line's own key (`lineBasisKey`). `counts` receives every count
 * as stored, for a caller that takes them off the bill.
 */
export async function returnedPiecesByProduct(
  tx: ReturnsPiecesTx,
  orderId: string,
  bases?: Map<string, ProductPackBasis>,
  counts?: ReturnedCount[],
): Promise<Record<string, PriorReturned>> {
  const [standardReturns, inlineItems] = await Promise.all([
    tx.return.findMany({
      where: { orderId, kind: "STANDARD", status: { notIn: DEAD_RETURN_STATUSES } },
      include: { items: { select: { productId: true, qty: true, sourceOrderItemId: true } } },
    }),
    tx.returnItem.findMany({
      where: {
        sourceOrderId: orderId,
        return: { kind: "INLINE", status: { notIn: DEAD_RETURN_STATUSES } },
      },
      select: { productId: true, qty: true, sourceOrderItemId: true, sourceInvoiceItemId: true },
    }),
  ]);

  // B671: a STANDARD item's qty is in its line's own unit and an INLINE item's is in pieces — put them
  // on ONE axis (pieces) before adding. The pack basis is only loaded when a STANDARD item exists.
  // SA-159: the result is PER PRODUCT and never throws — a product whose STANDARD prior cannot be
  // classified is `unknown` (sticky), so a return or quote of a DIFFERENT product on the same order
  // still proceeds; only the unclassifiable product's own consumer refuses.
  const result: Record<string, PriorReturned> = {};
  const add = (productId: string, pieces: number) => {
    const cur = result[productId];
    if (cur && "unknown" in cur) cur.inlinePieces += pieces;
    else result[productId] = { pieces: (cur?.pieces ?? 0) + pieces };
  };
  const addUnknown = (productId: string, reason: string, lineUnits: number) => {
    const cur = result[productId];
    if (cur && "unknown" in cur) cur.lineUnits += lineUnits;
    else result[productId] = { unknown: true, reason, lineUnits, inlinePieces: cur?.pieces ?? 0 };
  };
  const standardItems = standardReturns.flatMap((ret) => ret.items ?? []);
  let basisMap = bases;
  if (standardItems.length && !basisMap) {
    // B1531b T9: every line, as `create()` reads them: `standardPackBases` keeps the live ones (`packLinesOf`), and a product
    // with none reads its cancelled lines' proven pack, so the answer is the same with or without bases.
    const lines = await tx.orderItem!.findMany({ where: { orderId }, select: PACK_LINE_SELECT });
    basisMap = await standardPackBases(tx, orderId, lines);
  }
  for (const item of standardItems) {
    const qty = Number(item.qty);
    const key = lineBasisKey(item.productId, item.sourceOrderItemId ?? "");
    const own = basisMap!.get(key);
    // W-3008: in pieces where the size is known, on the product and on the line it named
    const sizeOf = (b?: ProductPackBasis) =>
      b && ("factor" in b ? b.factor : "unknown" in b ? b.size : undefined);
    const take = (k: string, b?: ProductPackBasis) => {
      const size = sizeOf(b);
      if (size != null) add(k, qty * size);
      else addUnknown(k, (packFactorOrReason(basisMap!, k) as { reason: string }).reason, qty);
    };
    const line = own ?? basisMap!.get(item.productId);
    take(item.productId, line);
    const size = sizeOf(line);
    counts?.push({
      productId: item.productId,
      lineId: item.sourceOrderItemId ?? null,
      inline: false,
      qty,
      pieces: size == null ? null : qty * size,
      unsized: ![...basisMap!.keys()].some((k) => k.startsWith(lineBasisKey(item.productId, ""))),
    });
    if (item.sourceOrderItemId) take(key, line);
    // a count that named no line was taken when every line was plain: it counts against each plain line, never too much back
    else
      for (const [k, b] of basisMap!)
        if (k.startsWith(lineBasisKey(item.productId, "")) && "unknown" in b) take(k, b);
  }
  const perPiece = await piecesPerBilledPiece(tx, inlineItems, bases);
  for (const item of inlineItems) {
    if (!item.productId) continue;
    const qty = Number(item.qty);
    const pieces = qty * (perPiece.get(item.sourceInvoiceItemId) ?? 1);
    add(item.productId, pieces);
    const lineId = item.sourceOrderItemId ?? null;
    counts?.push({ productId: item.productId, lineId, inline: true, qty, pieces: qty });
    if (lineId) add(lineBasisKey(item.productId, lineId), pieces);
  }
  return result;
}

/**
 * W-3008: an INLINE count is in the pieces of the bill row it came off. A row written after the pack was cleared (or changed)
 * reads each unit of the line at another size, so one of its pieces is `size / row size` of the line's. Only for lines that
 * carry a size of their own.
 */
async function piecesPerBilledPiece(
  tx: ReturnsPiecesTx,
  inlineItems: readonly any[],
  bases: ReadonlyMap<string, ProductPackBasis> | undefined,
): Promise<Map<string, number>> {
  const sizes = new Map<string, number>();
  for (const it of inlineItems) {
    const b = bases?.get(lineBasisKey(it.productId, it.sourceOrderItemId ?? ""));
    if (it.sourceInvoiceItemId && b && "unknown" in b && b.size)
      sizes.set(it.sourceInvoiceItemId, b.size);
  }
  if (sizes.size === 0) return sizes;
  const rows = await tx.invoiceItem!.findMany({
    where: { id: { in: [...sizes.keys()] } },
    select: {
      id: true,
      orderItemId: true,
      qty: true,
      boxes: true,
      pieces: true,
      unitsPerBox: true,
    },
  });
  await billedAtSoldSize(tx, rows);
  return new Map(
    rows
      .filter((r) => r.boxes == null)
      .map((r) => [r.id as string, sizes.get(r.id)! / piecesPerQtyOf(r)]),
  );
}

/**
 * SA-1042 B9b rule 5: prior-returned PIECES per ORDER LINE, in ONE grouped query. STANDARD items that name the line
 * (`sourceOrderItemId`, qty in the line's own unit, so times the product's factor) plus INLINE items sourced from it (already
 * pieces), excluding REJECTED/CANCELLED returns. A pooled STANDARD item carries no line key and is not here: it counts in the
 * product cap only. A product with no classifiable factor adds nothing for its STANDARD items (those never carry a line key
 * unless their line was a legacy single-unit one, which caps in its own unit).
 */
export async function returnedPiecesByLine(
  tx: ReturnsPiecesTx,
  lineIds: string[],
  bases: Map<string, ProductPackBasis>,
): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (lineIds.length === 0) return out;
  const rows = await tx.returnItem.findMany({
    where: {
      sourceOrderItemId: { in: lineIds },
      return: { status: { notIn: DEAD_RETURN_STATUSES } },
    },
    select: {
      sourceOrderItemId: true,
      productId: true,
      qty: true,
      return: { select: { kind: true } },
    },
  });
  for (const row of rows) {
    if (!row.sourceOrderItemId) continue;
    let pieces = Number(row.qty);
    if (row.return?.kind !== "INLINE") {
      const f = packFactorOrReason(bases, basisKeyOf(bases, row.productId, row.sourceOrderItemId));
      if ("unknown" in f) continue;
      pieces = Number(row.qty) * f.factor;
    }
    out.set(row.sourceOrderItemId, (out.get(row.sourceOrderItemId) ?? 0) + pieces);
  }
  return out;
}
