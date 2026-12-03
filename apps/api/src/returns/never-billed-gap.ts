/**
 * F8 (SA plan-w1475 Lens ruling 12-02, owner R3 = A): the ONE read of an order's never-billed gap. The STANDARD truck receive
 * (`ReturnsService.freezeNeverBilledSplit`) and the INLINE capture (the quote engine, under the capture's locks) both read it here
 * and both take from the one pool rule (`neverBilledPools`: the STANDARD receive through `freezeNeverBilled` in line units, the
 * INLINE take in pieces), so the two doors can never count one gap twice or by two rules.
 *
 * The gap of an order, per line, is `lineNeverBilled` (what left the shelf past what was charged, SA-1420 / IF-1S Amendment 1)
 * plus the product's shelf gap (B1531), less the never-billed pieces live returns already froze on it:
 *   - STANDARD returns ON the order (`Return.orderId`), whose `neverBilledQty` is in the line's own unit;
 *   - INLINE return items SOURCED to the order (`ReturnItem.sourceOrderId`), whose `neverBilledQty` is in pieces (an INLINE
 *     row's axis), converted here to the line's unit with the order's pack basis.
 * Keyed on order lines, never on invoice item ids: an order-door edit rebuilds invoice lines under new ids (B1594).
 *
 * Read it under the order's row lock when the caller takes from it (the receive holds it; the capture takes it per source order).
 */
import { normalizeBoxesPieces } from "@routeflow/pricing";
import { deliveredBasisByLine, type DeliveredBasis } from "../invoices/delivered-basis-by-line";
import { CREDIT_SOURCE_EXCLUDED } from "../invoices/invoice-status-sets";
import { piecesPerQtyOf } from "../credit-notes/line-credit-headroom";
import {
  PACK_LINE_SELECT,
  bookedOutByProduct,
  shelfGapByProduct,
  standardPackBases,
} from "./returns-pieces.util";
import type { ProductPackBasis } from "./returns-restock-pieces";
import {
  neverBilledPools,
  type FreezeLine,
  type FrozenElsewhere,
  type InvoicedQty,
} from "./never-billed-split";

const EPS = 1e-6;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
/**
 * Pieces are whole. A piece count that came back through the line's unit (a box of 12 holds 0.083 of a box per piece, so 1 piece
 * reads 0.996) snaps to the whole piece; anything else keeps three places.
 */
export const snapPieces = (n: number): number =>
  Math.abs(n - Math.round(n)) < 0.01 ? Math.round(n) : r3(n);
/** The statuses whose frozen split no longer holds a gap (the receive's filter, unchanged). */
const DEAD = ["CANCELLED", "REJECTED"];

export interface NeverBilledGap {
  lines: FreezeLine[];
  basis: DeliveredBasis;
  /** Splits live returns already froze on this order, in the line's own unit (INLINE pieces converted, never rounded). */
  others: FrozenElsewhere[];
  invoiced: InvoicedQty;
  offLine: Map<string, number>;
  packBases: Map<string, ProductPackBasis>;
  /** B1531: the pack of a product's shelf gap, for a product with no live line on the order (its pack basis has no entry). */
  shelfFactor: Map<string, number>;
  /** The STANDARD splits (line units) and the INLINE splits (PIECES, as stored), kept apart so the billed supply never
   *  round-trips pieces through the line's unit. */
  standardFrozen: FrozenElsewhere[];
  inlinePieces: Map<string, number>;
}

/** Pieces per line unit for a product on this order; null when the pack is not known (unknown or mixed). */
export function gapFactorOf(
  gap: Pick<NeverBilledGap, "packBases"> & Partial<Pick<NeverBilledGap, "shelfFactor">>,
  productId: string,
): number | null {
  const b = gap.packBases.get(productId);
  if (b && "factor" in b && b.factor > 0) return b.factor;
  if (b) return null; // known to the order but unknown or mixed: never guess
  const s = gap.shelfFactor?.get(productId);
  return s && s > 0 ? s : null;
}

/**
 * SA-1420: what the order's CREDITABLE invoices charged, in each order line's own unit (moved here from `ReturnsService` so both
 * doors read one rule). Each item is counted in pieces (`piecesPerQtyOf`) and back into its line's unit through the order's pack
 * bases. An item that names no line counts against its product.
 */
export function invoicedQtyFromInvoices(
  invoices: ReadonlyArray<{ status: string; items?: any[] | null }>,
  packBases: Map<string, ProductPackBasis>,
): InvoicedQty {
  const byLine = new Map<string, number>();
  const unattributed = new Map<string, number>();
  const factorOf = (productId: string | null | undefined) => {
    const b = productId ? packBases.get(productId) : undefined;
    return b && "factor" in b && b.factor > 0 ? b.factor : 1;
  };
  for (const inv of invoices) {
    if ((CREDIT_SOURCE_EXCLUDED as readonly string[]).includes(inv.status)) continue;
    for (const it of inv.items ?? []) {
      const units = (Number(it.qty ?? 0) * piecesPerQtyOf(it)) / factorOf(it.productId);
      if (!(units > 0)) continue;
      if (it.orderItemId) byLine.set(it.orderItemId, (byLine.get(it.orderItemId) ?? 0) + units);
      else if (it.productId)
        unattributed.set(it.productId, (unattributed.get(it.productId) ?? 0) + units);
    }
  }
  return { byLine, unattributed };
}

/**
 * SA-1420: the gap's order view is the refund's own (`REFUND_RETURN_INCLUDE.order` in `ReturnsService`), narrowed to the columns
 * the gap reads: EVERY invoice of the order (creditable ones are picked IN CODE, never by a status filter here) with the pack
 * evidence of its items, and the order's lines for the pack basis the refund converts with (`packBasesOf`).
 */
const GAP_ORDER_SELECT = {
  id: true,
  invoices: {
    select: {
      status: true,
      items: {
        select: {
          orderItemId: true,
          productId: true,
          qty: true,
          boxes: true,
          unitsPerBox: true,
          pieces: true,
          product: { select: { unitsPerBox: true } },
        },
      },
    },
  },
  lineItems: { select: PACK_LINE_SELECT },
} as const;

/** The refund's `packBasesOf`: the order's own lines, or nothing (every factor then reads 1). */
async function refundPackBases(tx: any, order: any): Promise<Map<string, ProductPackBasis>> {
  return order?.id && (order.lineItems?.length ?? 0) > 0
    ? standardPackBases(tx, order.id, order.lineItems)
    : new Map<string, ProductPackBasis>();
}

/**
 * Reads one order's gap. `excludeReturnId` leaves the caller's own return out of the frozen splits (the receive re-reads its
 * own items). Through the caller's client: under its transaction and locks when it takes from the gap.
 */
export async function readNeverBilledGap(
  tx: any,
  orderId: string,
  opts: { excludeReturnId?: string } = {},
): Promise<NeverBilledGap> {
  const notOwn = opts.excludeReturnId ? { returnId: { not: opts.excludeReturnId } } : {};
  const [lines, basis, frozen, order, bookedOut] = await Promise.all([
    tx.orderItem.findMany({ where: { orderId }, select: PACK_LINE_SELECT }),
    deliveredBasisByLine(tx, orderId),
    tx.returnItem.findMany({
      where: {
        ...notOwn,
        neverBilledQty: { not: null },
        OR: [
          { return: { orderId, kind: "STANDARD", status: { notIn: DEAD } } },
          { sourceOrderId: orderId, return: { kind: "INLINE", status: { notIn: DEAD } } },
        ],
      },
      select: {
        productId: true,
        neverBilledQty: true,
        sourceOrderItemId: true,
        return: { select: { kind: true } },
      },
    }),
    tx.order.findUnique({ where: { id: orderId }, select: GAP_ORDER_SELECT }),
    bookedOutByProduct(tx, orderId),
  ]);
  const packBases = await standardPackBases(tx, orderId, lines);
  const invoices: any[] = (order as any)?.invoices ?? [];
  const creditable = invoices.filter(
    (inv) => !(CREDIT_SOURCE_EXCLUDED as readonly string[]).includes(inv.status),
  );
  const gap: NeverBilledGap = {
    lines,
    basis,
    others: [],
    invoiced:
      creditable.length === 0
        ? { byLine: new Map(), unattributed: new Map() }
        : invoicedQtyFromInvoices(creditable, await refundPackBases(tx, order)),
    offLine: new Map(),
    packBases,
    shelfFactor: new Map(),
    standardFrozen: [],
    inlinePieces: new Map(),
  };
  // B1531: each product's shelf gap, in the line's unit; an unresolved product adds nothing (a truck return of it is refused)
  for (const [productId, g] of shelfGapByProduct(lines, bookedOut, packBases))
    if ("pieces" in g && g.pieces > 0) {
      gap.offLine.set(productId, r3(g.pieces / g.factor));
      gap.shelfFactor.set(productId, g.factor);
    }
  for (const row of frozen as any[]) {
    if (row.return?.kind !== "INLINE") {
      gap.others.push(row);
      gap.standardFrozen.push(row);
      continue;
    }
    // an INLINE split is in pieces; a pack this order cannot resolve counts it 1:1 (the capture froze it only with a known pack)
    const pieces = Number(row.neverBilledQty ?? 0);
    recordInlineSplit(gap, row.productId, pieces, row.sourceOrderItemId ?? null);
  }
  return gap;
}

/** An INLINE split (pieces) joins the take function's frozen list in the line's unit, unrounded, and the pieces tally as is. */
function recordInlineSplit(
  gap: NeverBilledGap,
  productId: string,
  pieces: number,
  sourceOrderItemId: string | null,
): void {
  if (!(pieces > EPS)) return;
  const f = gapFactorOf(gap, productId) ?? 1;
  gap.others.push({ productId, neverBilledQty: pieces / f, sourceOrderItemId });
  gap.inlinePieces.set(productId, (gap.inlinePieces.get(productId) ?? 0) + pieces);
}

/**
 * The INLINE take: up to `pieces` never-billed pieces of `productId` from this order's gap, from the one pool rule
 * (`neverBilledPools`, its product pool: an inline chunk names no order line). Returns the pieces taken and records the take
 * on the gap, so a second item of the same product in the same capture cannot take it again. A pack the order cannot resolve
 * takes nothing: those pieces are priced as before.
 */
export function takeNeverBilledPieces(
  gap: NeverBilledGap,
  productId: string,
  pieces: number,
): number {
  if (!(pieces > EPS)) return 0;
  const f = gapFactorOf(gap, productId);
  if (f == null) return 0;
  // #4943 R-1357: pieces end to end. The product pool (line units, unrounded) converts ONCE into pieces; the request is never
  // divided into a fraction of a box and nothing is snapped. A boxed product's pieces are whole (`normalizeBoxesPieces`, which
  // keeps whole pieces and never rounds up past what the pool holds).
  const { productPool } = neverBilledPools(
    gap.lines,
    gap.basis,
    gap.others,
    gap.invoiced,
    gap.offLine,
  );
  const avail = r3((productPool.get(productId) ?? 0) * f);
  if (!(avail > EPS)) return 0;
  const whole = f > 1 ? normalizeBoxesPieces({ qty: avail, unitsPerBox: f }).qty : avail;
  const taken = Math.min(pieces, whole);
  if (!(taken > EPS)) return 0;
  recordInlineSplit(gap, productId, taken, null);
  return taken;
}

/**
 * Never-billed pieces already frozen on the order, per product, in pieces (both kinds): the billed supply leaves them out. INLINE
 * splits count as stored (pieces); STANDARD splits convert from the line's unit and snap to whole pieces.
 */
export function frozenPiecesByProduct(gap: NeverBilledGap): Map<string, number> {
  const out = new Map<string, number>(gap.inlinePieces);
  for (const f of gap.standardFrozen) {
    const nb = Number(f.neverBilledQty ?? 0);
    if (!(nb > EPS)) continue;
    out.set(f.productId, (out.get(f.productId) ?? 0) + nb * (gapFactorOf(gap, f.productId) ?? 1));
  }
  for (const [productId, n] of out) out.set(productId, snapPieces(n));
  return out;
}
