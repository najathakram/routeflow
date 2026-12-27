/**
 * F8 (SA plan-w1475 Lens ruling 12-02, owner R3 = A): the ONE read of an order's never-billed gap. The STANDARD truck receive
 * (`ReturnsService.freezeNeverBilledSplit`) and the INLINE capture (the quote engine, under the capture's locks) both read it here
 * and both take from the one pool rule (`neverBilledPools`, in PIECES: the STANDARD receive through `freezeFromGap`, the
 * INLINE take through `takeNeverBilledPieces`), so the two doors can never count one gap twice or by two rules.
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
import { ReturnStatus } from "@prisma/client";
import { billedAtSoldSize } from "../products/billed-at-sold-size";
import { mergedProducts, packHistoryOf } from "../products/pack-history";
import { deliveredBasisByLine, type DeliveredBasis } from "../invoices/delivered-basis-by-line";
import { CREDIT_SOURCE_EXCLUDED } from "../invoices/invoice-status-sets";
import { piecesPerQtyOf } from "../credit-notes/line-credit-headroom";
import {
  PACK_LINE_SELECT,
  bookedOutByProduct,
  returnedPiecesByProduct,
  billedPiecesReturned,
  type ReturnedCount,
  shelfGapByProduct,
  shippedQtyOf,
  standardPackBases,
} from "./returns-pieces.util";
import { chargedByProductOf } from "./returns-returnable";
import {
  basisKeyOf,
  isLive,
  lineBasisKey,
  noLiveLineProducts,
  packCleared,
  packEmptied,
  packGone,
  type ProductPackBasis,
} from "./returns-restock-pieces";
import {
  freezeNeverBilled,
  frozenPiecesOf,
  neverBilledPools,
  neverLeftPieces,
  overDeliveryLeft,
  unbilledFirst,
  type FreezeItem,
  type FreezeLine,
  type FrozenElsewhere,
  type InvoicedQty,
} from "./never-billed-split";

const EPS = 1e-6;
/** REG-F8R3: `Math.round(r3(j / f) * f) === j` holds for every pack up to 1000; a bigger pack takes no INLINE gap. */
const MAX_PIECE_PACK = 1000;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
/** The statuses whose frozen split no longer holds a gap (the receive's filter, unchanged). */
const DEAD = ["CANCELLED", "REJECTED"];

export interface NeverBilledGap {
  lines: FreezeLine[];
  basis: DeliveredBasis;
  /** Splits live returns already froze on this order, each with its `pieces` (REG-F8R3: the pools subtract pieces). */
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
  /** B1531b: the products with no live line on the order (`noLiveLineProducts`, the one predicate). */
  gone: Set<string>;
  /** W-3008, in PIECES: what an INLINE return may still take of a product whose pack was cleared since the sale. */
  clearedLeft: Map<string, number>;
  /** W-3068, in PIECES: how far past the sale a changed pack's goods come back at 0.00 with no question. */
  pastSale: Map<string, number>;
  /** R-920 MINOR 1, in PIECES: what other live returns (STANDARD `qty x pack`, INLINE as stored) named on each order line. */
  priorOnLine: Map<string, number>;
  /** W-3157, in PIECES: of `offLine`, what a line taken off and added again booked out twice (one delivery). */
  twice?: Map<string, number>;
  lent?: Map<string, number>; // W-3157: what a truck return froze first and master left in the pool
  /** The other live returns' items on this order, both kinds, named line or not. */
  earlier: any[];
  /** The creditable invoices' rows, as `billedPiecesReturned` reads them; empty on an order with no live invoice. */
  billedRows: BilledRow[];
  /** order line -> what any invoice, dead ones too, billed on it, in the line's own unit */
  everBilled: ReadonlyMap<string, number>;
}

interface BilledRow {
  productId: string | null;
  lineId: string | null;
  boxes: number | null;
  qty: number;
  piecesQty: number;
}

const toBilledRows = (items: any[]): BilledRow[] =>
  items.map((it) => ({
    productId: it.productId,
    lineId: it.orderItemId,
    boxes: it.boxes,
    qty: Number(it.qty),
    piecesQty: Number(it.qty) * piecesPerQtyOf(it),
  }));

/** The shelf gap less what was handed over on a cancelled line beyond what the line added after it took over. */
function bookedTwice(gap: NeverBilledGap): Map<string, number> {
  const out = new Map<string, number>();
  for (const [productId, off] of gap.offLine) {
    const mine: any[] = gap.lines.filter((l) => l.productId === productId);
    const gone = mine.filter((l) => !isLive(l));
    const first = Math.min(...gone.map((l) => +l.createdAt));
    const later = mine.filter((l) => isLive(l) && +l.createdAt > first);
    const again = later.reduce((n, l) => n + shippedQtyOf(l), 0);
    if (!again) continue;
    const beyond = Math.max(0, Math.max(...gone.map(shippedQtyOf)) - again);
    out.set(productId, Math.max(0, off - beyond * (gapFactorOf(gap, productId) ?? 1)));
  }
  return out;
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
  const chargedByProduct = chargedByProductOf(invoices); // B1531b C1, in pieces (factor 1)
  const factorOf = (productId: string | null | undefined) => {
    const b = productId ? packBases.get(productId) : undefined;
    return b && "factor" in b && b.factor > 0 ? b.factor : 1;
  };
  for (const inv of invoices) {
    if ((CREDIT_SOURCE_EXCLUDED as readonly string[]).includes(inv.status)) continue;
    for (const it of inv.items ?? []) {
      const own = it.orderItemId && packBases.get(lineBasisKey(it.productId, it.orderItemId));
      // W-3068: a plain row of a line sold before its pack changed already counts in that line's own unit
      const ownUnit = it.boxes == null && own && "unknown" in own && own.size != null;
      const units = ownUnit
        ? Number(it.qty)
        : (Number(it.qty ?? 0) * piecesPerQtyOf(it)) / factorOf(it.productId);
      if (!(units > 0)) continue;
      if (it.orderItemId) byLine.set(it.orderItemId, (byLine.get(it.orderItemId) ?? 0) + units);
      else if (it.productId)
        unattributed.set(it.productId, (unattributed.get(it.productId) ?? 0) + units);
    }
  }
  return { byLine, unattributed, chargedByProduct };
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
          id: true,
          orderItemId: true,
          productId: true,
          qty: true,
          boxes: true,
          unitsPerBox: true,
          pieces: true,
          updatedAt: true,
          categoryTaxType: true,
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
  opts: { excludeReturnId?: string; lines?: any[] } = {},
): Promise<NeverBilledGap> {
  const notOwn = opts.excludeReturnId ? { returnId: { not: opts.excludeReturnId } } : {};
  const [lines, basis, frozen, order, bookedOut, named] = await Promise.all([
    opts.lines ?? tx.orderItem.findMany({ where: { orderId }, select: PACK_LINE_SELECT }),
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
    // R-920 MINOR 1: what other live returns already took, line by line (both doors); W-3157 reads the unnamed ones too
    tx.returnItem.findMany({
      where: {
        ...notOwn,
        OR: [
          { return: { orderId, kind: "STANDARD", status: { notIn: DEAD } } },
          { sourceOrderId: orderId, return: { kind: "INLINE", status: { notIn: DEAD } } },
        ],
      },
      select: {
        productId: true,
        qty: true,
        sourceOrderItemId: true,
        neverBilledQty: true,
        return: { select: { kind: true, status: true } },
      },
    }),
  ]);
  const packBases = await standardPackBases(tx, orderId, lines);
  const invoices: any[] = (order as any)?.invoices ?? [];
  const creditable = invoices.filter(
    (inv) => !(CREDIT_SOURCE_EXCLUDED as readonly string[]).includes(inv.status),
  );
  // W-3008: a voided or written-off invoice billed its goods too, unless its line is all billed again: never "never billed".
  // A void one only beside a live bill of the product: with none, the goods go by what was delivered, as they always did.
  const live = creditable.flatMap((inv) => (inv.items ?? []) as any[]);
  const left = new Map<string, number>(((lines as any[]) ?? []).map((l) => [l.id, Number(l.qty)]));
  for (const it of live) left.set(it.orderItemId, left.get(it.orderItemId)! - Number(it.qty));
  const open = (it: any, inv: any) =>
    !(left.get(it.orderItemId)! <= 0) &&
    (inv.status === "WRITTEN_OFF" || live.some((l) => l.productId === it.productId));
  const others = invoices.filter((inv) => !creditable.includes(inv));
  const dead = others.flatMap((inv) => ((inv.items ?? []) as any[]).filter((it) => open(it, inv)));
  for (const it of dead) {
    const own = packBases.get(basisKeyOf(packBases, it.productId, it.orderItemId));
    if (own && "size" in own) it.unitsPerBox = own.size;
  }
  const billedRows = [...live, ...dead];
  // a taxed row stores its line's own size: master wrote the pack of that day there
  const resized = live.filter((it) => {
    const own = packBases.get(basisKeyOf(packBases, it.productId, it.orderItemId));
    const taxed = it.unitsPerBox === 1 || (it.unitsPerBox != null && it.categoryTaxType != null);
    return taxed && own != null && "size" in own;
  });
  const history = await packHistoryOf(
    tx,
    resized.map((it) => it.productId),
  );
  // two sizes on one order, the pack gone: master kept them as one line of the pack, so each unit is a whole pack there
  const foldedPack = (id: string) => {
    const own = [...packBases].filter(([k]) => k.startsWith(lineBasisKey(id, "")));
    const sizes = own.map(([, o]) => ("size" in o && o.size) || ("factor" in o && o.factor) || 1);
    return packGone(packBases, id) && new Set(sizes).size > 1 ? Math.max(...sizes) : null;
  };
  const packThen = (it: any) => {
    const changes = resized.includes(it) ? (history.get(it.productId) ?? []) : [];
    const last = changes.filter((c) => c.at <= it.updatedAt).pop();
    return Math.max(it.unitsPerBox ?? 1, last?.to ?? 1, foldedPack(it.productId) ?? 1);
  };
  const stored = live.map((it) =>
    it.unitsPerBox == null && !foldedPack(it.productId)
      ? null
      : piecesOfRow({ ...it, unitsPerBox: packThen(it) }),
  );
  await billedAtSoldSize(tx, billedRows);
  const gap: NeverBilledGap = {
    lines,
    basis,
    others: [],
    invoiced:
      creditable.length === 0
        ? { byLine: new Map(), unattributed: new Map(), chargedByProduct: new Map() }
        : invoicedQtyFromInvoices(creditable, await refundPackBases(tx, order)),
    offLine: new Map(),
    packBases,
    shelfFactor: new Map(),
    standardFrozen: [],
    inlinePieces: new Map(),
    gone: noLiveLineProducts((lines as any[]) ?? []),
    priorOnLine: new Map(),
    clearedLeft: new Map(),
    earlier: (named as any[]) ?? [],
    billedRows: toBilledRows(creditable.flatMap((inv) => (inv.items ?? []) as any[])),
    everBilled: invoicedQtyFromInvoices(
      invoices.map((inv) => ({ items: inv.items, status: "SENT" })),
      await refundPackBases(tx, order),
    ).byLine,
    pastSale: new Map(),
  };
  // B1531: each product's shelf gap, in PIECES (REG-F8R3: never divided into the line's unit and rounded); an unresolved
  // product adds nothing (a truck return of it is refused)
  for (const [productId, g] of shelfGapByProduct(lines, bookedOut, packBases))
    if ("pieces" in g && g.pieces > 0) {
      gap.offLine.set(productId, g.pieces);
      gap.shelfFactor.set(productId, g.factor);
    }
  gap.twice = bookedTwice(gap);
  gap.lent = new Map();
  for (const o of gap.earlier.filter((r) => r.return?.kind === "STANDARD")) {
    const once = gap.offLine.get(o.productId)! - (gap.twice.get(o.productId) ?? Infinity);
    const n =
      (gap.lent.get(o.productId) ?? 0) + frozenPiecesOf(o, gapFactorOf(gap, o.productId) ?? 1);
    if (once > 0) gap.lent.set(o.productId, Math.min(once, n));
  }
  // a row of two sizes bills its packs too: what its count doesn't say is no unbilled piece to take first
  for (const id of await mergedProducts(tx, lines as any[]))
    gap.twice.set(id as string, gap.offLine.get(id as string) ?? 0);
  for (const o of gap.earlier) {
    if (!o.sourceOrderItemId) continue;
    const f = o.return?.kind === "INLINE" ? 1 : (gapFactorOf(gap, o.productId) ?? 1);
    const pieces =
      o.return?.kind === "INLINE" ? Number(o.qty ?? 0) : Math.round(Number(o.qty ?? 0) * f);
    gap.priorOnLine.set(
      o.sourceOrderItemId,
      (gap.priorOnLine.get(o.sourceOrderItemId) ?? 0) + pieces,
    );
  }
  for (const row of frozen as any[]) {
    if (row.return?.kind !== "INLINE") {
      // a STANDARD split is stored three places in the line's unit: its pieces read back whole (`frozenPiecesOf`)
      const standard = {
        ...row,
        pieces: frozenPiecesOf(row, gapFactorOf(gap, row.productId) ?? 1),
      };
      gap.others.push(standard);
      gap.standardFrozen.push(standard);
      continue;
    }
    // an INLINE split is in pieces; a pack this order cannot resolve counts it 1:1 (the capture froze it only with a known pack)
    const pieces = Number(row.neverBilledQty ?? 0);
    recordInlineSplit(gap, row.productId, pieces, row.sourceOrderItemId ?? null);
  }
  // W-3068: before each line kept its own size, a bill row counted at its stored pack and an emptied pack's goods as singles.
  // What that let past the sale without a question still comes back, at 0.00.
  const past = (id: string, n: number) => gap.pastSale.set(id, (gap.pastSale.get(id) ?? 0) + n);
  live.forEach((it, i) => past(it.productId, (stored[i] ?? piecesOfRow(it)) - piecesOfRow(it)));
  // with the pack emptied, a dead invoice's goods beside a live one credit nothing, as on master
  const emptied = (id: string) =>
    packEmptied(packBases, id) && live.some((it) => it.productId === id);
  // W-3008: its lines count in their own size, but an invoice row written after the change reads as pieces: what left, less
  // what came back and what is billed and still to come
  const cleared = [...bookedOut].filter(([id]) => packCleared(packBases, id));
  const counts: ReturnedCount[] = [];
  if (cleared.length) await returnedPiecesByProduct(tx, orderId, packBases, counts);
  for (const [id, booked] of cleared) {
    const mine = counts.filter((c) => c.productId === id);
    if (mine.some((c) => c.pieces == null)) continue;
    const rows = billedRows
      .filter((it) => it.productId === id && !(emptied(id) && dead.includes(it)))
      .map((it) => ({
        lineId: it.orderItemId,
        boxes: it.boxes,
        qty: Number(it.qty),
        piecesQty: Number(it.qty) * piecesPerQtyOf(it),
        units: it.boxes == null ? Number(it.qty) : it.boxes + Number(it.pieces ?? 0),
      }));
    const billedBack = mine.reduce(
      (n, c) =>
        n +
        billedPiecesReturned(
          c,
          rows.filter((r) => !c.lineId || r.lineId === c.lineId),
        ),
      0,
    );
    const back = mine.reduce((n, c) => n + c.pieces!, 0);
    const billed = rows.reduce((n, r) => n + Math.max(0, r.piecesQty), 0);
    const frozen = gap.others.reduce((n, o) => n + (o.productId === id ? (o.pieces ?? 0) : 0), 0);
    const toCome = Math.max(0, billed - Math.max(0, billedBack - frozen));
    gap.clearedLeft.set(id, Math.max(0, booked - back - toCome));
    // singles beside a line of boxes too
    if (packGone(packBases, id) && live.some((it) => it.productId === id))
      past(id, booked - rows.reduce((n, r) => n + r.units, 0));
  }
  return gap;
}

const piecesOfRow = (it: any) => Number(it.qty) * piecesPerQtyOf(it);

/** An INLINE split joins the frozen list in PIECES, as stored (no division), and the pieces tally. */
function recordInlineSplit(
  gap: NeverBilledGap,
  productId: string,
  pieces: number,
  sourceOrderItemId: string | null,
): void {
  if (!(pieces > EPS)) return;
  gap.others.push({ productId, neverBilledQty: pieces, pieces, sourceOrderItemId });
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
  overDeliveryOnly = false,
  // W-2663: leave the pieces a delivery count says were never handed over (ordered minus counted, counted lines only)
  handedOverOnly = false,
  beforeBilled = false,
  pastSale = false,
): number {
  if (!(pieces > EPS)) return 0;
  if (pastSale) {
    const left =
      (gap.pastSale.get(productId) ?? 0) - (frozenPiecesByProduct(gap).get(productId) ?? 0);
    const taken = Math.min(pieces, Math.max(0, left));
    recordInlineSplit(gap, productId, taken, null);
    return taken;
  }
  const cleared = gap.clearedLeft.get(productId);
  const factorOf = (p: string) => (p === productId && cleared != null ? 1 : gapFactorOf(gap, p));
  const f = factorOf(productId);
  if (f == null) return 0;
  // #4943 R-1357, REG-F8R3: pieces end to end. Every pool input is pieces (`neverBilledPools` with the order's packs), so
  // r3 here is float hygiene on a pieces value, and a boxed product's pieces are whole (floor: never past what the pool
  // holds). A pack above 1000 takes nothing (priced as before) until B1621.
  if (f > MAX_PIECE_PACK) return 0;
  const { productPool } = neverBilledPools(
    gap.lines,
    gap.basis,
    gap.others,
    gap.invoiced,
    gap.offLine,
    factorOf,
    gap.priorOnLine,
  );
  let avail = cleared ?? r3(productPool.get(productId) ?? 0);
  // W-2146 O1: a non-driver first takes only the units handed over above the ordered qty, from this order alone
  if (overDeliveryOnly)
    avail = Math.min(
      avail,
      overDeliveryLeft(gap.lines, gap.others, factorOf, gap.basis).get(productId) ?? 0,
    );
  if (handedOverOnly)
    avail = r3(avail - neverLeftPieces(gap.lines, gap.basis, productId, f, gap.invoiced.byLine));
  // nothing is lent to the over-delivery step: it runs before the billed lines
  const lent = overDeliveryOnly ? 0 : (gap.lent?.get(productId) ?? 0);
  avail = r3(avail + (beforeBilled ? -(gap.twice?.get(productId) ?? 0) : lent));
  if (!(avail > EPS)) return 0;
  const taken = Math.min(pieces, f > 1 ? Math.floor(avail) : avail);
  if (!(taken > EPS)) return 0;
  recordInlineSplit(gap, productId, taken, null);
  if (cleared != null) gap.clearedLeft.set(productId, r3(cleared - taken));
  return taken;
}

/**
 * Never-billed pieces already frozen on the order, per product, in pieces (both kinds): the billed supply leaves them out.
 * Each split carries its pieces from the reader (INLINE as stored; STANDARD through `frozenPiecesOf`, whole on a pack).
 */
export function frozenPiecesByProduct(gap: NeverBilledGap): Map<string, number> {
  const out = new Map<string, number>();
  for (const row of gap.others) {
    const n = row.pieces ?? frozenPiecesOf(row, gapFactorOf(gap, row.productId) ?? 1);
    if (n > EPS) out.set(row.productId, r3((out.get(row.productId) ?? 0) + n));
  }
  return out;
}

/**
 * The STANDARD receive's freeze over a read gap: `freezeNeverBilled` with the order's packs, so its pools and take are in
 * pieces (REG-F8R3). Returns each item's never-billed qty in its line's unit, as stored.
 */
export function freezeFromGap(
  gap: NeverBilledGap,
  items: readonly FreezeItem[],
  overDeliveryOnly = false,
  unbilledFirstIds?: ReadonlySet<string>,
): Map<string, number> {
  return freezeNeverBilled(
    items,
    gap.lines,
    gap.basis,
    gap.others,
    gap.invoiced,
    gap.offLine,
    gap.priorOnLine,
    (p) => gapFactorOf(gap, p) ?? (isSingleUnitUnknown(gap, p) ? 1 : null),
    overDeliveryOnly,
    unbilledFirstIds,
    gap.twice,
  );
}

/** A truck return has taken nothing until its goods arrived; its split is frozen then. */
const ARRIVED: string[] = [ReturnStatus.RECEIVED, ReturnStatus.REFUNDED, ReturnStatus.PROCESSED];

/**
 * W-3157: the items of an office truck return that take unbilled pieces first (`unbilledFirst`), judged on the item's own order
 * line (when the product has several), else on the product. Still billed = what live invoices charged less the billed pieces
 * earlier returns took. No live invoice, a dropped product, or a pack that is cleared or unknown: none, as before.
 */
export function unbilledFirstItems(gap: NeverBilledGap, items: FreezeItem[]): Set<string> {
  const factors = new Map<string, number>();
  for (const { productId } of items) {
    const f = gapFactorOf(gap, productId);
    if (f != null && !gap.gone.has(productId) && !packCleared(gap.packBases, productId))
      factors.set(productId, f);
  }
  if (factors.size === 0 || gap.billedRows.length === 0) return new Set();
  const earlier = gap.earlier.filter(
    (o) => o.return?.kind === "INLINE" || ARRIVED.includes(o.return?.status),
  );
  /** The order line an item is judged on; null = the whole product. */
  const lineOf = (productId: string, lineId?: string | null) =>
    lineId &&
    !gap.invoiced.unattributed.has(productId) &&
    gap.lines.filter((l) => l.productId === productId && isLive(l)).length > 1
      ? lineId
      : null;
  const out = new Set<string>();
  for (const it of items) {
    const f = factors.get(it.productId);
    if (f == null) continue;
    const line = lineOf(it.productId, it.sourceOrderItemId);
    const same = (o: { productId: string; sourceOrderItemId?: string | null }) =>
      o.productId === it.productId && (!line || o.sourceOrderItemId === line);
    const back = items.filter(same).reduce((n, o) => n + Number(o.qty ?? 0) * f, 0);
    const charged = line
      ? (gap.invoiced.byLine.get(line) ?? 0) * f
      : (gap.invoiced.chargedByProduct?.get(it.productId) ?? 0);
    const taken = earlier.filter(same).reduce((n, o) => {
      const inline = o.return?.kind === "INLINE";
      const qty = Number(o.qty ?? 0);
      const count = {
        productId: o.productId,
        lineId: o.sourceOrderItemId,
        inline,
        qty,
        pieces: inline ? qty : Math.round(qty * f),
      };
      const rows = gap.billedRows.filter(
        (r) => r.productId === o.productId && (!count.lineId || r.lineId === count.lineId),
      );
      const unbilled = inline ? Number(o.neverBilledQty ?? 0) : frozenPiecesOf(o, f);
      return n + Math.max(0, billedPiecesReturned(count, rows) - unbilled);
    }, 0);
    if (unbilledFirst(back, Math.max(0, charged - taken))) out.add(it.id);
  }
  return out;
}

/**
 * W-3157 over W-3008: a line that counts by itself is paid from the product's other lines when it has no live bill, so what
 * no invoice EVER billed on it is frozen here (a bill written off or voided did bill it). Office rows: only past what is still billed.
 */
export function neverBilledOwnLines(
  gap: NeverBilledGap,
  items: FreezeItem[],
  driver: boolean,
): Map<string, number> {
  const out = new Map<string, number>();
  const sum = (rows: any[], lineId: string) =>
    rows.reduce((n, r) => n + (r.sourceOrderItemId === lineId ? Number(r.qty ?? 0) : 0), 0);
  for (const it of items) {
    const line = gap.lines.find((l) => l.id === it.sourceOrderItemId);
    if (!line || !isSingleUnitUnknown(gap, it.productId)) continue;
    // nothing of the product on a live bill: no other line to pay it from, so as before
    const billed = gap.billedRows.some((r) => r.productId === it.productId && r.piecesQty > 0);
    if (!billed || gap.invoiced.unattributed.has(it.productId)) continue;
    const frozen = (rows: any[]) =>
      rows.reduce(
        (n, r) => n + (r.sourceOrderItemId === line.id ? Number(r.neverBilledQty ?? 0) : 0),
        0,
      );
    const earlier = gap.earlier.filter((o) => ARRIVED.includes(o.return?.status));
    const billedLeft =
      (gap.invoiced.byLine.get(line.id) ?? 0) - sum(earlier, line.id) + frozen(earlier);
    if (!driver && !unbilledFirst(sum(items, line.id), Math.max(0, billedLeft))) continue;
    const taken = sum(
      items.filter((o) => out.has(o.id)).map((o) => ({ ...o, qty: out.get(o.id) })),
      line.id,
    );
    const never =
      shippedQtyOf(line) - (gap.everBilled.get(line.id) ?? 0) - frozen(gap.others) - taken;
    const take = r3(Math.min(Number(it.qty), never));
    if (take > EPS) out.set(it.id, take);
  }
  return out;
}

/**
 * REG-F8R3 9 (SA amendment 04:55Z): every live line of the product is unresolvable, so create admits it in line-unit mode
 * (`capBasis`) and the refund door lets it through. The STANDARD freeze counts that product in line units (factor 1), as
 * the cap does; the INLINE door keeps `gapFactorOf` and takes nothing.
 */
function isSingleUnitUnknown(gap: Pick<NeverBilledGap, "packBases">, productId: string): boolean {
  const b = gap.packBases.get(productId);
  return !!b && "unknown" in b && b.singleUnit === true;
}
