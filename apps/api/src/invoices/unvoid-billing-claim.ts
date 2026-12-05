import { ORDER_LINE_ORDER_BY } from "../orders/line-position";
import { QTY_EPSILON } from "../orders/merge-idempotency";
import { isNsfLine, type NsfLineFacts } from "./nsf-line";
import type { UnvoidRefusalReason } from "./unvoid-billing-refusal";
import { pairGroup, pairingLines, pairOf } from "./update-from-order.plan";

/** The invoice-line and order-line columns the plan reads (B299 / SA-814). */
export interface ClaimInvoiceLine {
  productId: string | null;
  qty: unknown;
  orderItemId: string | null;
  /** B1659 F2: a custom line (no link, no product) pairs to its order line by name, through pairOf. */
  description?: string | null;
  systemKind?: NsfLineFacts["systemKind"];
}
export interface ClaimOrderLine {
  id: string;
  productId: string | null;
  name?: string | null;
  status?: string | null;
  qty?: unknown;
  invoicedQty?: unknown;
}

/** The columns every reader of the plan selects (the unvoid, and the void / delete re-derive): one select, no drift. */
export const CLAIM_ITEMS = {
  orderItemId: true,
  qty: true,
  productId: true,
  description: true,
  systemKind: true,
} as const;
export const CLAIM_LINES = {
  id: true,
  productId: true,
  name: true,
  status: true,
  qty: true,
  invoicedQty: true,
} as const;

/**
 * Both readers of the plan read the order lines in the ONE read order (`ORDER_LINE_ORDER_BY`), so "the FIRST live line"
 * of a fallback group is the same line on the release and on the re-claim; an unordered read moves a just-updated row
 * to the end of the heap.
 */
export const CLAIM_LINE_QUERY = { select: CLAIM_LINES, orderBy: ORDER_LINE_ORDER_BY } as const;

export type InvoicedQtyPlan =
  { refusal: UnvoidRefusalReason } | { writes: Array<{ id: string; invoicedQty: number }> };

/**
 * F2-pick (R-1643): the ROOM of a line for a claim (+1: `qty - invoicedQty`) or a release (-1: `invoicedQty - floor`, `floor`
 * = what live invoices bill on it by the pairing rule). `held` is what this invoice already claims on a line by a precise link.
 */
const roomOf = (l: ClaimOrderLine, direction: -1 | 1, floor?: ReadonlyMap<string, number>) =>
  direction === 1
    ? Number(l.qty ?? 0) - Number(l.invoicedQty ?? 0)
    : Number(l.invoicedQty ?? 0) - (floor?.get(l.id) ?? 0);

/** The first line whose room covers `need` net of `held`; none: undefined. */
const fittingLine = <T extends ClaimOrderLine>(
  group: T[],
  need: number,
  direction: -1 | 1,
  floor?: ReadonlyMap<string, number>,
  held?: ReadonlyMap<string, number>,
): T | undefined =>
  group.find((l) => roomOf(l, direction, floor) >= need + (held?.get(l.id) ?? 0) - QTY_EPSILON);

/**
 * The ONE line an own-ambiguous invoice line claims (+1) or releases (-1), chosen by ROOM, not by position: the first line
 * with room for `need`; none fits: `group[0]` (+1: B299 then refuses; -1: the write clamp applies). `group` is in the read
 * order (`CLAIM_LINE_QUERY`).
 */
export function pickGroupLine<T extends ClaimOrderLine>(
  group: T[],
  need: number,
  direction: -1 | 1,
  floor?: ReadonlyMap<string, number>,
  held?: ReadonlyMap<string, number>,
): T | undefined {
  return fittingLine(group, need, direction, floor, held) ?? group[0];
}

/**
 * F2-pick amendment (R-1645): where `need` goes. One line when one fits (`pickGroupLine`); else, when no single line fits
 * but the group's summed room (net of `held`) covers `need`, split across the lines in read order, each taking
 * `min(room - held, remaining)`; else (the group is short) the whole `need` on `group[0]`, never a split of a short claim
 * (+1 then refuses as today; -1 is clamped by the write).
 */
export function groupClaimPieces<T extends ClaimOrderLine>(
  group: T[],
  need: number,
  direction: -1 | 1,
  floor?: ReadonlyMap<string, number>,
  held?: ReadonlyMap<string, number>,
): Array<{ line: T; qty: number }> {
  if (!group.length) return [];
  const fit = fittingLine(group, need, direction, floor, held);
  if (fit) return [{ line: fit, qty: need }];
  const free = group.map((line) => ({
    line,
    room: Math.max(0, roomOf(line, direction, floor) - (held?.get(line.id) ?? 0)),
  }));
  if (free.reduce((sum, f) => sum + f.room, 0) < need - QTY_EPSILON)
    return [{ line: group[0], qty: need }];
  const pieces: Array<{ line: T; qty: number }> = [];
  let remaining = need;
  for (const { line, room } of free) {
    const qty = Math.min(room, remaining);
    if (qty <= QTY_EPSILON) continue;
    pieces.push({ line, qty });
    remaining -= qty;
    if (remaining <= QTY_EPSILON) break;
  }
  return pieces.length ? pieces : [{ line: group[0], qty: need }];
}

/**
 * Pure plan for `adjustInvoicedQtyForInvoice`: resolves every invoice line to its order line, then (re-claim,
 * direction +1) refuses unless the quantity is still free, or (release, -1) clamps into [0, line qty]. The
 * caller reads the rows under its locks, throws on `refusal`, and performs `writes`. B299 / SA-814 / SA-814d / SA-814f.
 */
export function planInvoicedQtyAdjustment(
  items: ClaimInvoiceLine[],
  orderItems: ClaimOrderLine[],
  direction: -1 | 1,
  floor?: ReadonlyMap<string, number>,
): InvoicedQtyPlan {
  // Precise path: the exact source order line. Legacy path: lines with no provenance, aggregated by product.
  const byOrderItem = new Map<string, number>();
  const byProduct = new Map<string, number>();
  // F2 (D2): a custom line (no link, no product) pairs by NAME, through the ONE pairing rule, so the re-claim takes back
  // what the void released. An own-AMBIGUOUS one (several live custom lines share its name) joins its pairing group and
  // the group's invoice lines are summed, then claim or release by room: one line, or split when none fits alone and the
  // group does (`groupClaimPieces`, lens-1556 amendment 1, R-1643, R-1645), both directions. An unmatched one (a
  // hand-added fee) is skipped; a product line keeps the product fallback below.
  const live = pairingLines(orderItems.filter((oi) => oi.status !== "CANCELLED"));
  const liveIds = new Set(live.map((o) => o.id));
  const groups = new Map<string, { ids: string[]; qty: number }>();
  for (const it of items) {
    const qty = Number(it.qty);
    const custom = !it.orderItemId && !it.productId && typeof it.description === "string";
    const line = { ...it, description: it.description as string, nsf: isNsfLine(it) };
    const hit = custom ? pairOf(line, live, liveIds) : null;
    if (hit?.ambiguous) {
      const ids = pairGroup(line, live);
      groups.set(ids.join(), { ids, qty: (groups.get(ids.join())?.qty ?? 0) + qty });
      continue;
    }
    const byName = hit?.id ?? null;
    if (it.orderItemId || byName) {
      const target = (it.orderItemId ?? byName) as string;
      byOrderItem.set(target, (byOrderItem.get(target) ?? 0) + qty);
    } else if (it.productId) {
      byProduct.set(it.productId, (byProduct.get(it.productId) ?? 0) + qty);
    }
  }
  for (const { ids, qty } of groups.values()) {
    const group = orderItems.filter((oi) => ids.includes(oi.id));
    for (const piece of groupClaimPieces(group, qty, direction, floor, byOrderItem))
      byOrderItem.set(piece.line.id, (byOrderItem.get(piece.line.id) ?? 0) + piece.qty);
  }

  const claims = new Map<string, { oi: ClaimOrderLine; qty: number; cancelledTarget: boolean }>();
  const claim = (oi: ClaimOrderLine, qty: number, cancelledTarget = false) => {
    const prior = claims.get(oi.id);
    claims.set(oi.id, {
      oi,
      qty: (prior?.qty ?? 0) + qty,
      cancelledTarget: (prior?.cancelledTarget ?? false) || cancelledTarget,
    });
  };
  // SA-814: a line with NO matching order line at all (the order line was hard-deleted, orderItemId SetNull,
  // and the product is not on the order) is skipped on release (-1) but refused on re-claim (+1). Free-form
  // lines (no orderItemId AND no productId) never enter either map: no order linkage by design.
  let unmatchedLines = 0;
  for (const [orderItemId, qty] of byOrderItem) {
    const target = orderItems.find((oi) => oi.id === orderItemId);
    if (target) claim(target, qty, target.status === "CANCELLED");
    else unmatchedLines += 1;
  }
  for (const [productId, qty] of byProduct) {
    // #1185 round 5, item 3: never pick a CANCELLED line as the fallback target.
    // Legacy productId fallback: duplicate products on the order claim the whole product total on ONE live line, picked
    // by room, split when none fits alone and the group does (`groupClaimPieces`; a short group: the first line, so a
    // re-claim fails closed there).
    const group = orderItems.filter(
      (oi) => oi.productId === productId && oi.status !== "CANCELLED",
    );
    const pieces = groupClaimPieces(group, qty, direction, floor, byOrderItem);
    if (pieces.length) for (const piece of pieces) claim(piece.line, piece.qty);
    else if (direction === 1) {
      // B299: the goods only exist on a cancelled line - nothing live to re-claim them on.
      const cancelled = orderItems.find((oi) => oi.productId === productId);
      if (cancelled) claim(cancelled, qty, true);
      // SA-814f: an unlinked product line with no order line at all is skipped like a free-form line.
      // Accepted residual: void -> hard-delete the uninvoiced order line -> unvoid is a mismatch, not a double bill.
    }
  }

  if (direction === 1) {
    // B299 / SA-814 R4-5: a re-claim is never clamped. Under the caller's locks every line must still
    // have `qty - invoicedQty >= delta` on a non-CANCELLED order line; otherwise another invoice bills
    // these goods now and restoring this one would double-bill them. No write has happened yet.
    // SA-814d: `reason` tells the two apart. A is VOID and its qty was released, so `invoicedQty > 0` on
    // the line means OTHER invoices bill it (OTHER_INVOICE, which wins across lines); otherwise the line
    // just holds less than A bills (LINE_REDUCED; an unmatched or cancelled line holds 0).
    let refusal: UnvoidRefusalReason | null = unmatchedLines > 0 ? "LINE_REDUCED" : null;
    for (const { oi, qty, cancelledTarget } of claims.values()) {
      const free = Number(oi.qty ?? 0) - Number(oi.invoicedQty ?? 0);
      if (cancelledTarget || free < qty - QTY_EPSILON) {
        if (Number(oi.invoicedQty ?? 0) > QTY_EPSILON) refusal = "OTHER_INVOICE";
        else refusal ??= "LINE_REDUCED";
      }
    }
    if (refusal) return { refusal };
  }

  const writes = [...claims.values()].map(({ oi, qty }) => ({
    id: oi.id,
    // Void direction: clamp into [floor, line qty] (never below what live invoices bill on the line by link, R-1579 M1;
    // never more than the line has). The re-claim direction was verified above, so its sum is already within the line.
    invoicedQty: Math.max(
      direction === -1 ? (floor?.get(oi.id) ?? 0) : 0,
      Math.min(Number(oi.qty ?? 0), Number(oi.invoicedQty ?? 0) + direction * qty),
    ),
  }));
  return { writes };
}
