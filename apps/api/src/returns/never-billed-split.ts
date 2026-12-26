/**
 * B1458 (W-1447 PR-A): never-billed pieces on a STANDARD return.
 *
 * A line ordered 12 and delivered (billed) 10 has 2 pieces that were never billed. When those 2 come back on the truck, the stock
 * really moves (+2) but nothing was billed for them, so nothing may be refunded and nothing reversed in the tax ledger. The
 * split is FROZEN once, at receive, on `ReturnItem.neverBilledQty` (SA-1536 #4): a later invoice edit or delivered correction
 * never moves it. Null on a row means "all billed" (every row from before the column, and every INLINE row from before F8: an INLINE capture now freezes its split in PIECES).
 *
 * Who decides the order (SA-1328 / SA-1531 / SA-1533, widened to INLINE by F8): a STANDARD or INLINE return whose CREATING role
 * was DRIVER (stored on `Return.capturedRole` at create) takes the never-billed pieces first. Every other return is billed first, which is master:
 * office, buyer and null-role rows freeze nothing here (PR-B adds the office "never delivered" mark).
 *
 * Pure: no DB, no Nest. The receive reads the rows under its Order lock and hands them in.
 */
import { billableQtyFromBasis, type DeliveredBasis } from "../invoices/delivered-basis-by-line";
import { shippedQtyOf } from "./returns-pieces.util";
import { isLive } from "./returns-restock-pieces";

const EPS = 1e-6;
const r3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * The one origin rule (SA-1328, widened to INLINE by F8): the STORED creating role, never the receiver's and never the
 * creator's current role. A driver's return, through either door, takes never-billed pieces first (owner 12-02 "Never-billed
 * first"); every other role is billed first.
 */
export function takesNeverBilledFirst(ret: {
  kind?: string | null;
  capturedRole?: string | null;
}): boolean {
  return (ret.kind === "STANDARD" || ret.kind === "INLINE") && ret.capturedRole === "DRIVER";
}

/**
 * W-2146 O1: for every product with a live line, the pieces handed over ABOVE the ordered qty (`deliveredQty - qty`, PIECES),
 * less what live returns already froze on the product. A non-driver's return takes these first, at no credit; a short-billed
 * gap (an invoice edited below what was delivered) is not in here, so it stays billed first. Drivers do not use it.
 * A product with no pack (`factorOf` null) is absent: it has no over-delivery pool.
 */
export function overDeliveryLeft(
  lines: readonly FreezeLine[],
  frozenElsewhere: readonly FrozenElsewhere[],
  factorOf: PoolFactorOf,
  basis: DeliveredBasis,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const li of lines.filter((l) => isLive(l) && l.productId)) {
    const f = factorOf(li.productId!);
    if (f == null) continue;
    // O1e: only a COUNTED figure (a driver scan or an office delivery count) is over-delivery; a stamped column is not
    const counted = basis.byLineId.get(li.id);
    const over =
      counted === undefined
        ? 0
        : Math.max(0, Math.min(counted, shippedQtyOf(li)) - Number(li.qty ?? 0)) * f;
    out.set(li.productId!, (out.get(li.productId!) ?? 0) + over);
  }
  for (const row of frozenElsewhere) {
    const f = factorOf(row.productId);
    if (f == null || !out.has(row.productId)) continue;
    out.set(row.productId, out.get(row.productId)! - (row.pieces ?? frozenPiecesOf(row, f)));
  }
  for (const [productId, q] of out) out.set(productId, Math.max(0, r3(q)));
  return out;
}

/**
 * W-3157 (owner 12-26): more pieces back than are still billed means at least the excess was never billed, so for an office
 * return the unbilled ones come back first, at no credit. No more than that and paid pieces come first, as before.
 */
export function unbilledFirst(back: number, billedLeft: number): boolean {
  return back > billedLeft + EPS;
}

/** The pieces a delivery count says never left, billed ones aside (those are not in the unbilled pool). Counted lines only. */
export function neverLeftPieces(
  lines: readonly FreezeLine[],
  basis: DeliveredBasis,
  productId: string,
  f: number,
  invoicedByLine: ReadonlyMap<string, number>,
): number {
  let out = 0;
  for (const li of lines) {
    const counted = basis.byLineId.get(li.id);
    if (counted !== undefined && li.productId === productId && isLive(li))
      out +=
        Math.max(0, Number(li.qty ?? 0) - Math.max(counted, invoicedByLine.get(li.id) ?? 0)) * f;
  }
  return r3(out);
}

/** An item's frozen never-billed count, 0 for a null (all billed) or a non-number, never above its qty. */
export function neverBilledOf(it: { qty: unknown; neverBilledQty?: unknown }): number {
  const nb = Number(it.neverBilledQty ?? 0);
  if (!Number.isFinite(nb) || nb <= EPS) return 0;
  return Math.min(nb, Number(it.qty ?? 0));
}

/**
 * The BILLED part of a return item: `qty - neverBilledQty`, with the split cleared on the copy, so a second pass is the
 * identity. Every money reader (price, itemise, refund gates, the tax reversal, the credit headroom replay) reads this.
 */
export function billedPart<T extends { qty: unknown; neverBilledQty?: unknown }>(it: T): T {
  const nb = neverBilledOf(it);
  if (nb === 0) return it;
  return { ...it, qty: r3(Number(it.qty ?? 0) - nb), neverBilledQty: null };
}

export interface SplitItems<T> {
  /** The billed part of each item that has one (an item that was wholly never billed is left out). */
  billed: T[];
  /** The never-billed part of each item that has one. */
  neverBilled: T[];
}

/** Splits a return's items into what was billed (priced) and what was never billed (named, never priced). */
export function splitReturnItems<T extends { qty: unknown; neverBilledQty?: unknown }>(
  items: readonly T[],
): SplitItems<T> {
  const billed: T[] = [];
  const neverBilled: T[] = [];
  for (const it of items) {
    const nb = neverBilledOf(it);
    const part = billedPart(it);
    if (Number(part.qty ?? 0) > EPS) billed.push(part);
    if (nb > 0) neverBilled.push({ ...it, qty: nb });
  }
  return { billed, neverBilled };
}

export interface FreezeLine {
  id: string;
  productId: string | null;
  qty: unknown;
  deliveredQty?: unknown;
  status?: string | null;
}
export interface FreezeItem {
  id: string;
  productId: string;
  qty: unknown;
  sourceOrderItemId?: string | null;
}
/** A split already frozen on the SAME order by another live return (its items). */
export interface FrozenElsewhere {
  productId: string;
  /** as stored: a STANDARD row in its line's unit (three places), an INLINE row in pieces */
  neverBilledQty: unknown;
  sourceOrderItemId?: string | null;
  /** REG-F8R3: the split in PIECES, set by the reader that knows the row's kind and pack; the pools subtract this */
  pieces?: number;
}

/**
 * REG-F8R3: a STANDARD split in pieces. It is stored three places in the line's unit, so a pack above 1 reads back as
 * `Math.round(neverBilledQty x f)`, exact for whole pieces up to a pack of 1000. A pack of 1 (kg) is as stored.
 */
export function frozenPiecesOf(row: { neverBilledQty: unknown }, f: number): number {
  const nb = Number(row.neverBilledQty ?? 0);
  return f > 1 ? Math.round(nb * f) : nb;
}

/** A product's pieces per line unit for the pools; null = no single pack (that product has no pool). */
export type PoolFactorOf = (productId: string) => number | null;

/**
 * SA-1420 (SA-C, SA-B co-sign): what the creditable invoices CHARGED, in each order line's own unit. `byLine` keys an invoice
 * item on its `orderItemId`; `unattributed` holds, per product, the invoiced qty of items that name no line (legacy rows).
 * Built by the caller from the SAME creditable-invoice set the refund prices from (`billedBasisFor`), never a second query.
 */
export interface InvoicedQty {
  byLine: ReadonlyMap<string, number>;
  unattributed: ReadonlyMap<string, number>;
  /**
   * B1531b C1: per product, what EVERY item of the creditable invoices charges, whatever line it names (`chargedByProductOf`),
   * in PIECES (the pools subtract it at factor 1). A product with no live line takes it off its pool in place of `unattributed`,
   * which it holds, so nothing comes off twice.
   */
  chargedByProduct?: ReadonlyMap<string, number>;
}

/**
 * SA-1420: a line's never-billed pieces are the ones the customer was never CHARGED for:
 * `max(0, qty - max(evidence-billable, invoiced))`. A piece on a creditable invoice is billed whatever the delivery evidence
 * says (an invoice SENT before a short delivery charged all 12); a piece neither delivered nor invoiced was never billed.
 */
export function lineNeverBilled(
  li: { id: string; qty: unknown; deliveredQty?: unknown },
  basis: DeliveredBasis,
  invoicedOnLine = 0,
): number {
  // IF-1S PR 2 amendment: the gap is out of what LEFT (`shippedQtyOf`), never only the billed qty: a shipped line billed
  // down to 0 has all its delivered pieces never billed. `billableQtyFromBasis` stays capped at the billed qty.
  return Math.max(0, shippedQtyOf(li) - Math.max(billableQtyFromBasis(li, basis), invoicedOnLine));
}

/**
 * The never-billed pools `freezeNeverBilled` and the INLINE take draw from, in PIECES and unrounded (#4943 R-1357, REG-F8R3).
 * This is master's pool arithmetic (SA-1420 gap, B1531 `offLine`, R-920 MINOR 1 sole line / `room` / `priorOnLine`, B1531b
 * `chargedByProduct`) with every input in pieces before it joins a pool, so nothing is rounded in the line's unit on the way:
 * - the line gap and an invoiced qty that names no line: line unit x `factorOf`;
 * - `offLine` (B1531 shelf gap) and `chargedByProduct`: already pieces;
 * - `room`: the line's shipped figure x `factorOf`, less `priorOnLine` (PIECES: what other live returns named on the line);
 * - a split another live return froze: its `pieces` (the reader sets it), else `frozenPiecesOf(row, f)`.
 * A product whose factor is null has no pool. `factorOf` defaults to 1 (a caller whose lines count pieces).
 */
export function neverBilledPools(
  lines: readonly FreezeLine[],
  basis: DeliveredBasis,
  frozenElsewhere: readonly FrozenElsewhere[],
  invoiced: InvoicedQty = { byLine: new Map(), unattributed: new Map() },
  offLine: ReadonlyMap<string, number> = new Map(),
  factorOf: PoolFactorOf = () => 1,
  priorOnLine: ReadonlyMap<string, number> = new Map(),
): {
  productPool: Map<string, number>;
  linePool: Map<string, number>;
  room: Map<string, number>;
  sole: (productId: string) => boolean;
} {
  const productPool = new Map<string, number>();
  const linePool = new Map<string, number>();
  const room = new Map<string, number>(); // what is left of each line's own shipped figure, in pieces
  const live = lines.filter((li) => isLive(li) && li.productId);
  const liveLines = new Map<string, number>();
  for (const li of live) liveLines.set(li.productId!, (liveLines.get(li.productId!) ?? 0) + 1);
  const sole = (productId: string) => (liveLines.get(productId) ?? 0) <= 1;
  for (const li of live) {
    const productId = li.productId!;
    const f = factorOf(productId);
    if (f == null) continue;
    const gap = lineNeverBilled(li, basis, invoiced.byLine.get(li.id) ?? 0) * f;
    linePool.set(li.id, gap + (sole(productId) ? (offLine.get(productId) ?? 0) : 0));
    room.set(li.id, Math.max(0, shippedQtyOf(li) * f - (priorOnLine.get(li.id) ?? 0)));
    productPool.set(productId, (productPool.get(productId) ?? 0) + gap);
  }
  // a product dropped from the draft (no live line) has a pool of its gap alone: all of it never billed
  for (const [productId, q] of offLine)
    if (q > EPS && factorOf(productId) != null)
      productPool.set(productId, (productPool.get(productId) ?? 0) + q);
  const charged = invoiced.chargedByProduct;
  for (const [productId, q] of invoiced.unattributed) {
    const f = factorOf(productId);
    if (f == null) continue;
    if (charged && !liveLines.has(productId)) continue; // B1531b: in `charged` below, taken off once
    if (productPool.has(productId) && q > EPS)
      productPool.set(productId, productPool.get(productId)! - q * f);
  }
  for (const [productId, q] of charged ?? [])
    if (
      !liveLines.has(productId) &&
      productPool.has(productId) &&
      q > EPS &&
      factorOf(productId) != null
    )
      productPool.set(productId, productPool.get(productId)! - q);
  for (const row of frozenElsewhere) {
    const f = factorOf(row.productId);
    if (f == null) continue;
    const nb = row.pieces ?? frozenPiecesOf(row, f);
    if (!(nb > EPS)) continue;
    productPool.set(row.productId, (productPool.get(row.productId) ?? 0) - nb);
    if (row.sourceOrderItemId && linePool.has(row.sourceOrderItemId))
      linePool.set(row.sourceOrderItemId, linePool.get(row.sourceOrderItemId)! - nb);
  }
  return { productPool, linePool, room, sole };
}

/**
 * The never-billed pieces a TRUCK return takes, per item, capped at what the order still has unclaimed: per product (pooled
 * STANDARD items, the same pooling `soldQtyForProduct` uses for the create cap), and per line for an item that names its line
 * (SA-1042). Splits other live returns already froze come off first, so two receives cannot both take one gap (the caller
 * reads them under the Order lock). Items are taken in order; a cancelled line has no gap. SA-1420: a gap is never-CHARGED
 * (`lineNeverBilled`), and an invoiced qty that names no line comes off its product's pool.
 * B1531: `offLine` is, per product, what left the shelf beyond what its lines still say (`shelfGapByProduct`, in PIECES): a
 * line lowered to the bill after delivery no longer shows those pieces, and none of them was billed. It joins the product's
 * pool, so the product pool bounds the total. R-920 MINOR 1: a SALE row names no line, so a product's only live line holds
 * the whole gap, while with several a named line takes gap pieces only beyond its own shipped figure, less what other live
 * returns already named on it (`priorOnLine`, PIECES): a sibling's gap is never frozen against a billed line.
 * REG-F8R3: the take is in PIECES (an item's pieces are `qty x f`); the returned (stored) value is `r3(pieces / f)` in the
 * line's unit. A product with no pack (`factorOf` null) takes 0.
 * W-2146 O1: `overDeliveryOnly` (a non-driver's return) caps a live-line product's take at its over-delivery (`overDeliveryLeft`).
 */
export function freezeNeverBilled(
  items: readonly FreezeItem[],
  lines: readonly FreezeLine[],
  basis: DeliveredBasis,
  frozenElsewhere: readonly FrozenElsewhere[],
  invoiced: InvoicedQty = { byLine: new Map(), unattributed: new Map() },
  offLine: ReadonlyMap<string, number> = new Map(),
  priorOnLine: ReadonlyMap<string, number> = new Map(),
  factorOf: PoolFactorOf = () => 1,
  overDeliveryOnly = false,
  // W-3157: these items take any handed-over unbilled piece first, not only the over-delivery
  unbilledFirstIds: ReadonlySet<string> = new Set(),
  twice: ReadonlyMap<string, number> = new Map(),
): Map<string, number> {
  const overLeft = overDeliveryOnly
    ? overDeliveryLeft(lines, frozenElsewhere, factorOf, basis)
    : null;
  const { productPool, linePool, room, sole } = neverBilledPools(
    lines,
    basis,
    frozenElsewhere,
    invoiced,
    offLine,
    factorOf,
    priorOnLine,
  );
  const offLeft = new Map(offLine);
  const out = new Map<string, number>();
  for (const it of items) {
    const f = factorOf(it.productId);
    if (f == null) {
      out.set(it.id, 0);
      continue;
    }
    const qty = Number(it.qty ?? 0) * f;
    let take = Math.max(0, Math.min(qty, productPool.get(it.productId) ?? 0));
    // W-2146 O1: a product with a live line takes only its over-delivery (a product with none keeps its whole pool)
    const cap = unbilledFirstIds.has(it.id)
      ? Math.max(
          0,
          (productPool.get(it.productId) ?? 0) -
            neverLeftPieces(lines, basis, it.productId, f, invoiced.byLine) -
            (twice.get(it.productId) ?? 0),
        )
      : overLeft?.get(it.productId);
    if (cap != null) take = Math.min(take, cap);
    let fromLine = take;
    const L = it.sourceOrderItemId;
    if (L) {
      const many = !sole(it.productId);
      const within = many ? Math.min(qty, room.get(L) ?? 0) : qty;
      fromLine = Math.max(0, Math.min(within, linePool.get(L) ?? 0));
      const beyond = many ? Math.max(0, Math.min(qty - within, offLeft.get(it.productId) ?? 0)) : 0;
      take = Math.max(0, Math.min(take, fromLine + beyond));
      fromLine = Math.min(fromLine, take);
      if (room.has(L)) room.set(L, room.get(L)! - within);
      if (many) offLeft.set(it.productId, (offLeft.get(it.productId) ?? 0) - (take - fromLine));
    }
    take = r3(take); // pieces: float hygiene only
    out.set(it.id, r3(take / f));
    if (take <= EPS) continue;
    productPool.set(it.productId, (productPool.get(it.productId) ?? 0) - take);
    const over = overLeft?.get(it.productId);
    if (over != null) overLeft!.set(it.productId, Math.max(0, over - take));
    if (L && linePool.has(L)) linePool.set(L, linePool.get(L)! - fromLine);
  }
  return out;
}

/**
 * SA-C W-1447 §A + A1 (7250502546): the readable line for an item's never-billed pieces. One `qty === 1` choice drives the verb,
 * the pronoun and the unit word together; the stock sentence appears only when this receive actually restocked the item.
 */
export function neverDeliveredMessage(p: {
  qty: number;
  name: string;
  /** the unit word already agreeing with `qty` (`unitWords(...).baseFor(qty)`) */
  unit: string;
  restocked: boolean;
}): string {
  const one = p.qty === 1;
  const head = one
    ? `1 ${p.unit} of ${p.name} was never billed, so there's nothing to refund for it.`
    : `${p.qty} ${p.unit} of ${p.name} were never billed, so there's nothing to refund for them.`;
  if (!p.restocked) return head;
  return `${head} ${one ? "It's" : "They're"} back in stock.`;
}
