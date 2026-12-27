/**
 * SA-1042 B9b: a standard return item may name its ORDER LINE (`orderItemId`). This module is the one place that
 * (a) finds the line and reads the count (`resolveLineItems`), (b) caps each line on its own pieces (`assertLineCaps`),
 * and words what is left in the line's own unit (`lineLeftText`). A pooled item (no `orderItemId`) is today's shape and
 * is never touched here: the wire names a line, never a unit (SA-158 (a)). Nothing fails open: a line that is not on the
 * order, an unclear count or a mixed payload is a 400, never read as pooled.
 */
import { BadRequestException } from "@nestjs/common";
import { invoiceLineQtyText } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  compareInvoiceFillOrder,
  piecesPerQtyOf,
  type LineCredit,
} from "../credit-notes/line-credit-headroom";
import {
  capBasis,
  returnPricingAxis,
  shelfPiecesOf,
  shippedQtyOf,
  type OrderForPieces,
  type OrderLineForPieces,
  type ShelfGap,
} from "./returns-pieces.util";
import {
  basisKeyOf,
  isLive,
  lineBasisKey,
  packCleared,
  noLiveLineProducts,
  type ProductPackBasis,
} from "./returns-restock-pieces";

export interface LineItemInput {
  productId: string;
  orderItemId?: string | null;
  qty?: number;
  boxes?: number;
  pieces?: number;
}

/** A line item after resolution. `qty` is what a STANDARD `ReturnItem` stores: the line's own unit (pieces / the factor). */
export interface ResolvedLineItem {
  /** Position in the payload's `items`. */
  index: number;
  /**
   * The order line this item is credited on, or null for a legacy single-unit item (SA-161). SA-1042 A-2: that item still
   * validates the line it names (a 400 on a wrong one) but is POOLED: the column keeps one meaning, so every reader (price,
   * cap, replay, billing check, display) pools it. The row's `sourceOrderItemId` comes from here, never from the DTO.
   */
  orderItemId: string | null;
  productId: string;
  /** The count in pieces, or null for a legacy single-unit line (SA-161), which has no pack and caps in its own unit. */
  pieces: number | null;
  qty: number;
  lineUnit: boolean;
  line: OrderLineForPieces;
}

const bad = (code: string, message: string) => new BadRequestException({ code, message });

export const isLineItem = (item: { orderItemId?: string | null } | null | undefined): boolean =>
  item?.orderItemId != null && item.orderItemId !== "";

/** A line the unit writers shaped: a stored split, or a factor-1 unit (label and snapshot 1). Only these take boxes/pieces. */
const takesSplit = (line: OrderLineForPieces): boolean =>
  line.boxes != null ||
  line.pieces != null ||
  ((line.unitLabel ?? "").trim() !== "" && Number(line.unitsPerBox ?? 0) === 1);

/** Pieces per `boxes` of this line: its own unitsPerBox snapshot (1 on a factor-1 unit line). */
const perBox = (line: OrderLineForPieces): number =>
  line.boxes != null || line.pieces != null ? Number(line.unitsPerBox ?? 0) : 1;

const nonNegInt = (v: unknown): boolean => typeof v === "number" && Number.isInteger(v) && v >= 0;

/**
 * Rule 4. Cases in order, the first hit wins, per item: (a) the line, (b) the product's basis (a mixed or unclassifiable
 * product is today's 409, via `capBasis`), (c) the count; then (d) no product may have both line items and pooled items.
 */
export function resolveLineItems(
  order: OrderForPieces,
  items: LineItemInput[],
  packBases: Map<string, ProductPackBasis>,
): ResolvedLineItem[] {
  const out: ResolvedLineItem[] = [];
  items.forEach((item, index) => {
    if (!isLineItem(item)) return;
    const line = (order.lineItems ?? []).find((l) => l.id === item.orderItemId);
    // B1531b ruling 4: the named line was CANCELLED and its product has no live line left (dropped from the draft)
    if (
      line &&
      line.productId === item.productId &&
      !isLive(line) &&
      noLiveLineProducts(order.lineItems ?? []).has(item.productId)
    ) {
      const own = line as { name?: string | null; product?: { name?: string | null } | null };
      throw bad(
        API_ERROR_CODES.RETURN_LINE_REMOVED,
        `${own.product?.name || own.name || "This product"} has no line on this order any more. Return it without naming a line, counted in pieces.`,
      );
    }
    if (!line || line.status === "CANCELLED" || line.productId !== item.productId)
      throw bad(
        API_ERROR_CODES.RETURN_LINE_NOT_ON_ORDER,
        "That order line is not on this order, or is not for this product.",
      );
    const key = basisKeyOf(packBases, item.productId, item.orderItemId);
    const cap = capBasis(packBases, key);
    const hasSplit = item.boxes != null || item.pieces != null;
    const countShape = (message: string) => bad(API_ERROR_CODES.RETURN_LINE_COUNT_SHAPE, message);
    if (item.qty != null && hasSplit)
      throw countShape("Count a line with qty, or with boxes and pieces, not both.");
    if (cap.mode === "lineUnit") {
      // SA-161: a legacy single-unit product has no pack; it caps (and is priced) in the line's own unit, pooled over the
      // product, so it records no line key (A-2). The named line was validated above.
      if (hasSplit || !(Number(item.qty) > 0))
        throw countShape("This line is counted in its own unit: send qty.");
      out.push({
        index,
        orderItemId: key === item.productId ? null : line.id!, // W-3008: a line that counts by itself keeps its key
        productId: item.productId,
        pieces: null,
        qty: Number(item.qty),
        lineUnit: true,
        line,
      });
      return;
    }
    let pieces: number;
    if (hasSplit) {
      if (!takesSplit(line))
        throw countShape("This line is not split into boxes and pieces: send qty in its own unit.");
      const per = perBox(line);
      if (!(per > 0) || !nonNegInt(item.boxes ?? 0) || !nonNegInt(item.pieces ?? 0))
        throw countShape("Boxes and pieces must be whole numbers, zero or more.");
      pieces = (item.boxes ?? 0) * per + (item.pieces ?? 0);
    } else if (item.qty != null && Number.isFinite(Number(item.qty))) {
      pieces = Number(item.qty) * cap.factor;
    } else {
      throw countShape("Name a count: qty, or boxes and pieces.");
    }
    out.push({
      index,
      orderItemId: item.orderItemId as string,
      productId: item.productId,
      pieces,
      qty: pieces / cap.factor,
      lineUnit: false,
      line,
    });
  });
  const lineProducts = new Set(out.map((r) => r.productId));
  if (items.some((i) => !isLineItem(i) && lineProducts.has(i.productId)))
    throw bad(
      API_ERROR_CODES.RETURN_LINE_MIXED_WITH_POOLED,
      "A product is returned by line or all together in one return, not both.",
    );
  return out;
}

/**
 * W-3008: a count that names no line, of a product whose lines each count by themselves: it goes to the oldest line that can
 * still take all of it (`leftOn`, in the line's own unit), else over the lines in whole units, oldest first. The lines on a live
 * invoice (`billed`) come before the others: a voided, written-off or missing one has nothing to refund. The rest stays on
 * the last one, whose cap refuses it. Every other item is untouched, and so is a product with a line of unknown size
 * (SA-158: it is refused until a line is named).
 */
export function nameUnnamedLines<T extends LineItemInput & { unit?: unknown }>(
  items: readonly T[],
  lines: ReadonlyArray<OrderLineForPieces & { createdAt?: Date }>,
  packBases: Map<string, ProductPackBasis>,
  leftOn: (line: OrderLineForPieces) => number,
  billed: ReadonlySet<unknown> = new Set(),
): T[] {
  const used = new Map<string, number>();
  return items.flatMap((item) => {
    const mine = lines
      .filter((l) => l.productId === item.productId && isLive(l))
      .filter((l) => packBases.has(lineBasisKey(item.productId, l.id!)))
      .sort((a, b) => Number(a.createdAt) - Number(b.createdAt))
      .sort((a, b) => +billed.has(b.id) - +billed.has(a.id));
    const named = items.some((i) => i.productId === item.productId && isLineItem(i));
    let rest = Number(item.qty);
    const sizeless = mine.some((l) => {
      const cap = capBasis(packBases, lineBasisKey(item.productId, l.id!));
      return cap.mode === "lineUnit" && cap.size == null;
    });
    // W-3157: packs on one line, boxes counted in pieces on another: a bare count doesn't say which. Master refuses it too.
    const whole = packBases.get(item.productId);
    const twoUnits = !(whole && "factor" in whole) && new Set(mine.map(takesSplit)).size > 1;
    if (mine.length < 2 || sizeless || twoUnits || named || item.unit != null || !(rest > 0))
      return [item];
    const left = (l: OrderLineForPieces) => Math.max(0, leftOn(l) - (used.get(l.id!) ?? 0));
    const holds = mine.find((l) => left(l) >= rest);
    const last = mine[mine.length - 1];
    return (holds ? [holds] : mine).flatMap((l) => {
      const qty = l === holds || l === last ? rest : Math.min(rest, Math.floor(left(l) + 1e-9));
      rest -= qty;
      used.set(l.id!, (used.get(l.id!) ?? 0) + qty);
      return qty > 0 ? [{ ...item, orderItemId: l.id!, qty }] : [];
    });
  });
}

/**
 * What is left on a line, in the text the form shows (SA-1042 A-8), words from the line's snapshot: a split line "100 pcs
 * (10 boxes)", a factor-1 unit line "5 Cases", a legacy line the bare count in its own unit, as the invoice prints it.
 * `factor` turns the pieces back into the line's unit.
 */
export function lineLeftText(line: OrderLineForPieces, pieces: number, factor: number): string {
  if (line.boxes == null && line.pieces == null) {
    const count = parseFloat((pieces / factor).toFixed(3));
    if (!takesSplit(line)) return invoiceLineQtyText({ qty: count, unitLabel: null });
    return Number.isInteger(count)
      ? invoiceLineQtyText({ qty: count, boxes: count, pieces: 0, unitLabel: line.unitLabel })
      : invoiceLineQtyText({ qty: count, unitLabel: line.unitLabel });
  }
  const per = Number(line.unitsPerBox ?? 0);
  if (!(per > 0)) return `${pieces} pcs`;
  const text = invoiceLineQtyText({
    qty: pieces,
    boxes: Math.floor(pieces / per),
    pieces: pieces % per,
    unitLabel: line.unitLabel,
  });
  return text === `${pieces} pcs` ? text : `${pieces} pcs (${text})`;
}

/**
 * Rule 5, the per-LINE cap: the line's pieces, minus prior returns attributed to the line (`priorByLine`, pieces), minus
 * earlier items for the same line in this payload. Over the cap is a 400 naming what is left. The per-PRODUCT pool cap is
 * `create()`'s own and stays. A legacy single-unit item (SA-161) is not capped per line: its lineUnit cap stands.
 * B1531: a line also holds its product's shelf gap (`shelfGapByProduct`, pieces that left the shelf beyond what the lines
 * say). A SALE row names no line, so each of the product's lines may take it; the pool cap bounds the product's total.
 */
export function assertLineCaps(
  resolved: ResolvedLineItem[],
  order: OrderForPieces,
  priorByLine: Map<string, number>,
  packBases: Map<string, ProductPackBasis>,
  shelf: ReadonlyMap<string, ShelfGap> = new Map(),
  /** W-3008: `leftAtTheDoor`, before this payload */
  door: (productId: string, lineId: string, sold: number) => number = () => 0,
): void {
  const used = new Map<string, number>();
  for (const r of resolved) {
    if (r.lineUnit || r.pieces == null || r.orderItemId == null) continue;
    const cap = capBasis(packBases, basisKeyOf(packBases, r.productId, r.orderItemId));
    const factor = cap.mode === "pieces" ? cap.factor : 1;
    const line = (order.lineItems ?? []).find((l) => l.id === r.orderItemId) ?? r.line;
    // IF-1S PR 2 amendment: what left on the line (`shippedQtyOf`), never only what is billed; B1531: plus the product's
    // shelf gap, which is measured against that same figure, so a piece is never counted twice.
    const total = shippedQtyOf(line) * factor + shelfPiecesOf(shelf, r.productId);
    const before = priorByLine.get(r.orderItemId) ?? 0;
    const open = Math.max(total - before, door(r.productId, r.orderItemId, total));
    const left = Math.max(0, open - (used.get(r.orderItemId) ?? 0));
    if (r.pieces > left + 1e-9)
      throw new BadRequestException(
        `Return qty exceeds what is left on this line: ${lineLeftText(line, left, factor)}.`,
      );
    used.set(r.orderItemId, (used.get(r.orderItemId) ?? 0) + r.pieces);
  }
}

// ── Rule 7: price per line ─────────────────────────────────────────────────────────────────────────────────────────────

interface GroupableItem {
  productId: string;
  qty: unknown;
  sourceOrderItemId?: string | null;
}

/** The group a returned item is priced and itemised under: its product, and its order line when it names one. */
export const returnGroupKey = (item: {
  productId: string;
  sourceOrderItemId?: string | null;
}): string =>
  item.sourceOrderItemId ? `${item.productId}|${item.sourceOrderItemId}` : item.productId;

export interface ReturnGroup {
  key: string;
  productId: string;
  /** The order line of a line group; null for the pooled group of a product. */
  orderItemId: string | null;
  /** The group's returned qty, in the line's own unit. */
  qty: number;
}

/** Returned items grouped by `returnGroupKey`, qty summed, in first-seen order. The ONE grouping the preview and the mint share. */
export function groupReturnItems(items: GroupableItem[]): Map<string, ReturnGroup> {
  const out = new Map<string, ReturnGroup>();
  for (const it of items) {
    const key = returnGroupKey(it);
    const cur = out.get(key);
    if (cur) cur.qty += Number(it.qty);
    else
      out.set(key, {
        key,
        productId: it.productId,
        orderItemId: it.sourceOrderItemId || null,
        qty: Number(it.qty),
      });
  }
  return out;
}

/** The invoice items a group is credited against: a line group's are the items billed from that order line; a pooled group's, all of the product's. */
export function groupInvoiceItems<T>(
  group: Pick<ReturnGroup, "productId" | "orderItemId">,
  invoiceItems: readonly T[],
): T[] {
  return invoiceItems.filter((it) => {
    const row = it as { productId?: string | null; orderItemId?: string | null };
    return (
      row.productId === group.productId &&
      (group.orderItemId == null || row.orderItemId === group.orderItemId)
    );
  });
}

/**
 * W-3008: the groups a refund is priced, checked and minted on. Record return counts pieces and may have credited one line for
 * the goods of another, so a line that counts by itself can have less left on its bills than comes back on it. What it has no
 * room for moves to the product's other lines, oldest bill first. The goods are in: more than all of them have left is refunded at
 * what is left, 0.00 when that is nothing.
 */
export function refundGroups(
  items: GroupableItem[],
  invoices: ReadonlyArray<{ id?: string; createdAt?: Date | string | null; items?: any[] | null }>,
  packBases: Map<string, ProductPackBasis>,
  credited: ReadonlyMap<string, LineCredit>,
): Map<string, ReturnGroup> {
  const out = groupReturnItems(items);
  const billed = [...invoices].sort(compareInvoiceFillOrder).flatMap((inv) => inv.items ?? []);
  for (const productId of new Set([...out.values()].map((g) => g.productId))) {
    const rows = billed.filter((it) => it.productId === productId && Number(it.qty) > 0);
    // W-3157: bill rows that name no line are the whole product's, so a return that names one is too (its pack changed)
    if (packCleared(packBases, productId) && rows.length && rows.every((it) => !it.orderItemId)) {
      const qty = [...out.values()].reduce(
        (n, g) => n + (g.productId === productId ? g.qty : 0),
        0,
      );
      for (const g of [...out.values()]) if (g.productId === productId) out.delete(g.key);
      out.set(productId, { key: productId, productId, orderItemId: null, qty });
    }
    const lines = [...new Set(rows.map((it) => it.orderItemId as string | null))].map((id) => {
      const key = lineBasisKey(productId, id ?? "");
      const own = rows.filter((it) => it.orderItemId === id);
      const packs = new Set(own.map(piecesPerQtyOf));
      const [pack] = packs;
      const axis = returnPricingAxis(packBases, key, 1, own);
      if (!packBases.has(key) || packs.size > 1 || "unresolved" in axis) return null;
      const unit = axis.pieces ? axis.returned : axis.returned * pack; // pieces in one of the line's own unit
      const left = own.reduce((t, it) => t + Number(it.qty) - (credited.get(it.id)?.qty ?? 0), 0);
      const back = (out.get(key)?.qty ?? 0) * unit;
      return { id, key, unit, back, room: Math.max(0, left * pack), tol: 0.001 * pack };
    });
    const known = lines.flatMap((l) => (l ? [l] : []));
    const tol = known.reduce((t, l) => t + l.tol, 0);
    let over = known.reduce((t, l) => t + Math.max(0, l.back - l.room), 0);
    if (!known.length || known.length < lines.length) continue;
    // a line on no live bill (written off, voided, not billed yet) counts as so many units of the lines that are, as on master
    const basis = packBases.get(productId);
    const pooled = basis && "unknown" in basis && basis.singleUnit && !basis.cleared;
    for (const { key, orderItemId, qty, ...g } of pooled ? [...out.values()] : []) {
      if (!orderItemId || g.productId !== productId || known.some((l) => l.key === key)) continue;
      over += qty * known[0].unit;
      out.delete(key);
    }
    if (over <= tol) continue;
    for (const { id, key, unit, back, room } of known) {
      const more = Math.min(over, Math.max(0, room - back));
      const qty = (Math.min(back, room) + more) / unit;
      over -= more;
      if (qty > 0) out.set(key, { key, productId, orderItemId: id, qty });
      else out.delete(key);
    }
  }
  return out;
}

/** The order line a standard item names, as the wire shows it (a snapshot of the line, never the live product), or null. */
export function lineOfItem(
  item: { sourceOrderItemId?: string | null },
  order: OrderForPieces | null | undefined,
): {
  unitLabel: string | null;
  unitsPerBox: number | null;
  boxes: number | null;
  pieces: number | null;
  qty: number;
} | null {
  if (!item.sourceOrderItemId) return null;
  const line = (order?.lineItems ?? []).find((l) => l.id === item.sourceOrderItemId);
  if (!line) return null;
  return {
    unitLabel: line.unitLabel ?? null,
    unitsPerBox: line.unitsPerBox != null ? Number(line.unitsPerBox) : null,
    boxes: line.boxes != null ? Number(line.boxes) : null,
    pieces: line.pieces != null ? Number(line.pieces) : null,
    qty: Number(line.qty),
  };
}

/** Each item with its order line (`line`, rule 8), from the order the read already holds. */
export const withLines = <T extends { sourceOrderItemId?: string | null }>(
  items: T[] | null | undefined,
  order: OrderForPieces | null | undefined,
) => (items ?? []).map((it) => ({ ...it, line: lineOfItem(it, order) }));
