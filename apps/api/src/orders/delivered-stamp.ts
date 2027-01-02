/**
 * SA-763r R6 (B692): a DELIVERED order books what left. One helper, `stampDeliveredInFull(tx, orderId, mode)`,
 * for every write of DELIVERED that carries no per-line delivery data of its own, and for the edits of a
 * DELIVERED order.
 *
 * Why: `OrderItem.deliveredQty` is the signal stock (order-stock.ts, B1050) and cancel-impact (B56) read to
 * know the goods are gone. A manual DELIVERED, a counter sale and a pickup hand-over wrote only the status,
 * so the order read "nothing delivered": a later qty cut restocked goods the customer holds, and a cancel
 * was offered and voided the invoices.
 *
 * EVIDENCE-SAFE. It touches ONLY lines with no qualifying DeliveryMutation row (`hasDeliveryEvidence`, the
 * ONE evidence predicate, shared with the counter-sale void's inverse `clearUnevidencedDelivered`). A line
 * with rows keeps its route evidence (the column there is a RECOMPUTE from the rows, routes.service.ts,
 * never an overwrite from here). An order with a `routeRunStopId` (a legacy route delivery) is never
 * touched. A value is never lowered (a legacy row with qty < delivered stays as it is, B1050; a NEW cut below it is refused, SA-1149 D2). No existing evidence row is ever rewritten
 * from here. (Row 587: the status write's office-evidenced lines are completed by office-evidence-completion.ts.)
 *
 * It runs in the CALLER's transaction: the status and the stamp commit together. The route-stop writers
 * (routes.service.ts completeStop / completeWithPayment) recompute from rows through the one step
 * `deliveredQtyRecomputeForRows` (routes/delivered-so-far.ts; SA-978a §3, W-922) and are allow-listed: they do
 * not call this.
 *
 * Demotion (DELIVERED -> CONFIRMED / PARTIALLY_DELIVERED) clears only `deliveredAt`: the stamp stays, the
 * goods left, so cancel-impact keeps refusing a cancel (use a Return).
 */
import { ConflictException } from "@nestjs/common";
import { assertQtyNotBelowDelivered, isLiveDeliveredLine } from "./delivered-line-lock";
import { OrderStatus, type Prisma } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { LIVE_RETURN_STATUS_WHERE } from "../credit-notes/return-backed-note";
import {
  deliveredBasisByLine,
  RAISED_ON_INVOICE_NOTE,
  type DeliveredBasis,
} from "../invoices/delivered-basis-by-line";
import type { StockLineUnits } from "./order-stock";
import { assertRevisionCurrent } from "./locked-edit-guards";
import { saleOrderChangedConflict } from "./sale-replay-guard";
import type { PrismaService } from "../prisma/prisma.service";

const EPS = 0.0005;
const r3 = (n: number) => Math.round(n * 1000) / 1000;
const UNLISTED = "\u0000unlisted"; // the key of catalog-free lines in the per-product carry

/**
 * ONE definition of "this line has qualifying DeliveryMutation evidence": the line owns at least one qualifying row of
 * the delivery-evidence reader (invoices/delivered-basis-by-line.ts: a delivery-evidence type with a non-null
 * quantityDelivered, a REFUSED row included). `basis` comes from `deliveredBasisByLine(tx, orderId)`.
 */
export const hasDeliveryEvidence = (basis: DeliveredBasis, lineId: string): boolean =>
  basis.byLineId.has(lineId);

/** A pre-edit line, as `updateOrderItems` reads it under the Order lock. */
export type HeldLine = {
  id: string;
  productId: string | null;
  qty: unknown;
  deliveredQty?: unknown;
  status?: string;
};

/**
 * What a replace-all ("recreated") edit must remember from BEFORE its deleteMany. Only an order with NO evidence
 * row gets here (`captureRecreatedCarry` refuses the rest), so every held line is a no-evidence line.
 */
export type RecreatedCarry = {
  held: Array<{
    id: string;
    key: string;
    deliveredQty: number;
    qty?: number;
    /** a CANCELLED line already went back to the shelf: it leaves the quantity floor (SA-1149) */
    cancelled?: boolean;
  }>;
};

const keyOf = (productId: string | null | undefined) => productId ?? UNLISTED;

/**
 * INVARIANT: on a no-evidence line of a DELIVERED, non-route order, `deliveredQty` is the booked floor (the units
 * that physically left); stock already books max(qty, deliveredQty).
 * Modes (SA-763r M2):
 *  - "entry" = any write of DELIVERED: `deliveredQty := max(deliveredQty, qty)` on no-evidence lines.
 *  - "edit" = a stable-id (diff / merge) edit of a DELIVERED order: on every no-evidence line
 *    `deliveredQty := max(deliveredQty, oldQty, newQty)`, `held` being the pre-edit lines. A cut never lowers it;
 *    a raise lifts it to the new qty (items added after hand-over count as handed over); the first edit of a
 *    legacy line (d 0, never stamped) normalises it to its old qty first.
 *  - "typed" = "edit" for a count typed on an invoice: all that is out is booked, so not held at the count before the raise.
 *  - "recreated" = a replace-all edit of a DELIVERED order WITHOUT evidence rows (new row ids): each recreated
 *    row first carries the delivered quantity its product had before the edit (the per-product sum of the
 *    deleted rows' deliveredQty, captured by `captureRecreatedCarry` BEFORE the delete), then the entry rule.
 * "edit", "typed" and "recreated" act only while the order (read under the caller's lock) is DELIVERED.
 *
 * `corrected` (edit only): the lines this same edit corrected (`applyLineCorrections` restated their delivered figure); the
 * stamp leaves them as corrected, or a came-back cut would be raised again by the pre-edit held qty.
 *
 * Returns how many lines were raised.
 */
export async function stampDeliveredInFull(
  tx: Prisma.TransactionClient,
  orderId: string,
  mode: "entry",
): Promise<number>;
export async function stampDeliveredInFull(
  tx: Prisma.TransactionClient,
  orderId: string,
  mode: "edit" | "typed",
  held: HeldLine[],
  corrected?: ReadonlyMap<string, number>,
): Promise<number>;
export async function stampDeliveredInFull(
  tx: Prisma.TransactionClient,
  orderId: string,
  mode: "recreated",
  carry: RecreatedCarry,
): Promise<number>;
export async function stampDeliveredInFull(
  tx: Prisma.TransactionClient,
  orderId: string,
  mode: "entry" | "edit" | "typed" | "recreated",
  arg?: HeldLine[] | RecreatedCarry,
  corrected?: ReadonlyMap<string, number>,
): Promise<number> {
  const head = await tx.order.findFirst({
    where: { id: orderId },
    select: { status: true, routeRunStopId: true },
  });
  if (!head || head.routeRunStopId) return 0; // gone, or a legacy route delivery: its columns stay
  if (mode !== "entry" && head.status !== OrderStatus.DELIVERED) return 0;
  const lines = await tx.orderItem.findMany({
    where: { orderId },
    select: { id: true, productId: true, qty: true, deliveredQty: true, status: true },
    orderBy: [{ position: "asc" }, { id: "asc" }],
  });
  const basis = await deliveredBasisByLine(tx, orderId); // built on hasDeliveryEvidence
  const active = lines.filter(
    (li) => li.status !== "CANCELLED" && !hasDeliveryEvidence(basis, li.id),
  );
  const targets = new Map<string, number>();
  if (mode === "entry") {
    for (const li of active) targets.set(li.id, Math.max(Number(li.deliveredQty), Number(li.qty)));
  } else if (mode !== "recreated") {
    const heldQty = new Map((arg as HeldLine[]).map((h) => [h.id, Number(h.qty)]));
    for (const li of active) {
      if (corrected?.has(li.id)) continue; // this edit's own correction (delivered already restated): never re-raised (W-2537)
      targets.set(
        li.id,
        Math.max(Number(li.deliveredQty), heldQty.get(li.id) ?? 0, Number(li.qty)),
      );
    }
  } else {
    recreatedTargets(arg as RecreatedCarry, lines, active, targets);
  }
  let raised = 0;
  // W-3234 S1: a part typed on the invoice after delivery can be put back; a new DELIVERED write says it left for good
  if (mode === "entry" && basis.raisedFrom)
    await tx.deliveryMutation.deleteMany({
      where: { orderItemId: { in: active.map((li) => li.id) }, note: RAISED_ON_INVOICE_NOTE },
    });
  for (const li of active) {
    const cap = mode === "edit" ? (basis.raisedFrom?.get(li.id) ?? Infinity) : Infinity;
    const target = Math.min(targets.get(li.id) ?? 0, cap);
    if (target <= Number(li.deliveredQty) + EPS) continue; // never lowers
    await tx.orderItem.update({ where: { id: li.id }, data: { deliveredQty: target } });
    raised += 1;
  }
  return raised;
}

/** The recreated rows' targets: carry the product's pre-edit delivered sum, then the entry rule. */
function recreatedTargets(
  carry: RecreatedCarry,
  all: Array<{ id: string }>,
  active: Array<{ id: string; productId: string | null; qty: unknown; deliveredQty: unknown }>,
  targets: Map<string, number>,
): void {
  const heldIds = new Set(carry.held.map((h) => h.id));
  const surviving = new Set(all.map((l) => l.id).filter((id) => heldIds.has(id)));
  const carried = new Map<string, number>();
  for (const h of carry.held) {
    if (!surviving.has(h.id)) carried.set(h.key, (carried.get(h.key) ?? 0) + h.deliveredQty);
  }
  const fresh = active.filter((li) => !heldIds.has(li.id)); // a surviving row is not recreated
  // SA-1149 D2: per product, the recreated rows may not total below what was delivered (and held) before the edit.
  const sums = new Map<string, { delivered: number; held: number; next: number }>();
  const sumOf = (k: string) => {
    let v = sums.get(k);
    if (!v) sums.set(k, (v = { delivered: 0, held: 0, next: 0 }));
    return v;
  };
  for (const h of carry.held) {
    if (surviving.has(h.id) || h.cancelled) continue;
    const v = sumOf(h.key);
    v.delivered += h.deliveredQty;
    v.held += h.qty ?? h.deliveredQty;
  }
  for (const li of fresh) {
    const v = sumOf(keyOf(li.productId));
    v.next += Number(li.qty);
  }
  // SA-1149 D2: a net only. On every request path W-871 (`assertNoReplaceAfterDelivery`, replace-after-delivery.ts)
  // refuses a replace on a DELIVERED order first. Removed with the carry by the LATER cleanup.
  // A delivered product with no recreated row counts as next = 0, so the floor refuses the omission too.
  for (const v of sums.values()) assertQtyNotBelowDelivered(v.delivered, v.held, v.next);
  const lastOfKey = new Map<string, string>();
  for (const li of fresh) lastOfKey.set(keyOf(li.productId), li.id);
  for (const li of fresh) {
    const key = keyOf(li.productId);
    const left = carried.get(key) ?? 0;
    // Spread the carried sum over the product's rows in order, each up to its qty; the last takes the rest.
    const take = lastOfKey.get(key) === li.id ? left : Math.min(left, Number(li.qty));
    carried.set(key, r3(left - take));
    targets.set(li.id, Math.max(Number(li.deliveredQty), r3(take), Number(li.qty)));
  }
}

/**
 * Called BEFORE a replace-all edit deletes the order's lines (inside the edit tx, after the Order lock).
 * A DELIVERED order with ANY qualifying DeliveryMutation row is REFUSED (409 ORDER_EDIT_NEEDS_LINE_IDS, before
 * any line is touched): the delete would orphan the evidence rows (their orderItemId is set null), and the
 * stable-id edit is the one model that keeps them attached. Otherwise it remembers each held line's delivered
 * quantity for the carry. Null when the order is not DELIVERED, or rode a route stop: nothing to carry, and then a
 * replace-all that would delete a delivered line is REFUSED (409 ORDER_EDIT_DELIVERED_LINES, SA-1149 D2).
 */
export const DELIVERED_LINES_REPLACED_MESSAGE =
  "Part of this order was already delivered, so its lines can't all be replaced at once. Change each line instead.";

function deliveredLinesReplaced(): ConflictException {
  return new ConflictException({
    code: API_ERROR_CODES.ORDER_EDIT_DELIVERED_LINES,
    message: DELIVERED_LINES_REPLACED_MESSAGE,
  });
}

export async function captureRecreatedCarry(
  tx: Prisma.TransactionClient,
  orderId: string,
  held: HeldLine[],
): Promise<RecreatedCarry | null> {
  const head = await tx.order.findFirst({
    where: { id: orderId },
    select: { status: true, routeRunStopId: true },
  });
  if (!head) return null;
  // SA-1149 D2 (17:23Z): off the carry (not DELIVERED, or a route order) a replace-all deletes every line, and the
  // recreated rows would start at deliveredQty 0: refused outright when any live line was delivered. The per-line
  // edit keeps line ids, the stamp and the floor.
  const deliveredLive = held.some(isLiveDeliveredLine);
  if (head.status !== OrderStatus.DELIVERED) {
    if (deliveredLive) throw deliveredLinesReplaced();
    return null;
  }
  const basis = await deliveredBasisByLine(tx, orderId);
  if (basis.hasMutations) {
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_EDIT_NEEDS_LINE_IDS,
      message:
        "This order was delivered with delivery records. Edit its lines one by one (keep each line's id) instead of replacing all of them.",
    });
  }
  if (head.routeRunStopId) {
    if (deliveredLive) throw deliveredLinesReplaced();
    return null;
  }
  return {
    held: held.map((h) => ({
      id: h.id,
      key: keyOf(h.productId),
      qty: Number(h.qty),
      cancelled: h.status === "CANCELLED",
      // no evidence on this order (refused above): the units that left are the booked floor max(d, qty); a
      // CANCELLED line was already returned to the shelf (never booked), so it keeps its stored value
      deliveredQty:
        h.status === "CANCELLED"
          ? Number(h.deliveredQty ?? 0)
          : Math.max(Number(h.deliveredQty ?? 0), Number(h.qty)),
    })),
  };
}

type CountedLine = StockLineUnits & { id: string; productId?: string | null; qty?: unknown };

/** Each live held line with its row now, where both count in the same unit: only then do their counts compare. */
export function sameLines<H extends CountedLine & { status?: unknown }, L extends CountedLine>(
  held: readonly H[],
  lines: readonly L[],
): Array<{ h: H; l: L }> {
  const now = new Map(lines.map((l) => [l.id, l]));
  return held.flatMap((h) => {
    const l = h.status === "CANCELLED" ? undefined : now.get(h.id);
    const same =
      l &&
      (h.unitLabel ?? null) === (l.unitLabel ?? null) &&
      (h.boxes == null) === (l.boxes == null) &&
      Number(h.unitsPerBox ?? 0) === Number(l.unitsPerBox ?? 0);
    return same ? [{ h, l }] : [];
  });
}

/** W-3234 S1: a line of a DELIVERED order raised by an edit keeps its count before the raise, once (`RAISED_ON_INVOICE_NOTE`). */
export async function markRaised(
  tx: Prisma.TransactionClient,
  orderId: string,
  tenantId: string | null | undefined,
  pairs: ReadonlyArray<{ h: CountedLine & { deliveredQty?: unknown }; l: CountedLine }>,
  from: ReadonlyMap<string, number> | undefined,
): Promise<void> {
  const rows = pairs.flatMap(({ h, l }) => {
    const count = Math.max(Number(h.deliveredQty ?? 0), Number(h.qty));
    if (from?.has(h.id) || Number(l.qty) <= count + EPS) return [];
    const { id: orderItemId, productId } = l;
    const note = RAISED_ON_INVOICE_NOTE;
    return [
      { orderId, tenantId, orderItemId, productId, type: "ADD_ON" as const, qty: count, note },
    ];
  });
  if (rows.length) await tx.deliveryMutation.createMany({ data: rows });
}

/**
 * The pre-edit lines AS THE STOCK SETTLE MUST SEE THEM (an input to `settleStockForEdit` only; no row is written
 * here). On a DELIVERED, non-route order, a held line with no delivery record has `deliveredQty = max(d, qty)`:
 * the units that left. A legacy line (never stamped, d 0) cut from 12 to 10 would otherwise book `max(10, 0)` and
 * put 2 back on the shelf, which the stamp then undoes (d := 12): a later void would credit those 2 again. The
 * same booked-floor pattern as the void's `bookedFloor`. Any other order: `held` unchanged (one head read).
 * W-3234: a count raised after delivery floors at the count before the raise, unless a live return counts goods back.
 */
export async function heldAtBookedFloor<T extends HeldLine>(
  tx: Prisma.TransactionClient,
  orderId: string,
  held: T[],
): Promise<T[]> {
  const head = await tx.order.findFirst({
    where: { id: orderId },
    select: { status: true, routeRunStopId: true },
  });
  if (!head || head.status !== OrderStatus.DELIVERED || head.routeRunStopId) return held;
  const basis = await deliveredBasisByLine(tx, orderId);
  const where = { orderId, status: LIVE_RETURN_STATUS_WHERE };
  const from =
    basis.raisedFrom && !(await tx.return.findFirst({ where, select: { id: true } }))
      ? basis.raisedFrom
      : undefined;
  const floorOf = (h: T) =>
    Math.max(Number(h.deliveredQty ?? 0), Math.min(Number(h.qty), from?.get(h.id) ?? Infinity));
  return held.map((h) =>
    hasDeliveryEvidence(basis, h.id) || h.status === "CANCELLED"
      ? h
      : { ...h, deliveredQty: floorOf(h) },
  );
}

// The carry travels from the replace-all site (before its delete) to the stamp (after the lines are
// written) inside ONE edit transaction: keyed by the transaction object, never shared across edits.
const carries = new WeakMap<object, RecreatedCarry | null>();

/** At a replace-all site, right before its deleteMany. Returns the `lineIdentity` the site assigns. */
export async function markLinesRecreated(
  tx: Prisma.TransactionClient,
  orderId: string,
  held: HeldLine[],
): Promise<"recreated"> {
  carries.set(tx, await captureRecreatedCarry(tx, orderId, held));
  return "recreated";
}

/** `updateOrderItems`' stamp, after its line writes: "recreated" when a site marked it, else "edit". */
export async function stampDeliveredAfterEdit(
  tx: Prisma.TransactionClient,
  orderId: string,
  held: HeldLine[],
  lineIdentity: "stable" | "recreated",
  corrected?: ReadonlyMap<string, number>,
): Promise<number> {
  if (lineIdentity === "stable") return stampDeliveredInFull(tx, orderId, "edit", held, corrected);
  const carry = carries.get(tx);
  return carry ? stampDeliveredInFull(tx, orderId, "recreated", carry) : 0;
}

/**
 * W-2653: a charge added from a sent invoice has nothing to hand over, so on a DELIVERED order it counts as delivered.
 * The stamp above leaves a route delivery's columns alone, which would leave the charge at 0.
 */
export async function stampAddedCharges(
  tx: Prisma.TransactionClient,
  orderId: string,
  held: ReadonlyArray<{ id: string }>,
): Promise<void> {
  const added = await tx.orderItem.findMany({
    where: {
      orderId,
      productId: null,
      id: { notIn: held.map((l) => l.id) },
      status: { not: "CANCELLED" },
      order: { status: OrderStatus.DELIVERED },
    },
    select: { id: true, qty: true },
  });
  for (const li of added)
    await tx.orderItem.update({ where: { id: li.id }, data: { deliveredQty: li.qty } });
}

/**
 * The counter sale's DELIVERED write (createSale): status, `deliveredAt` and the stamp in ONE transaction.
 * It bypasses changeStatus on purpose (that fires a second draft invoice), so it books the stamp itself.
 * `from` (IF-1S.7 7b, the invoice-first finalize): the status the caller expects. The write is then a compare-and-set on it,
 * so a cancel that landed since is never written over with DELIVERED: 409, and nothing (the stamp included) is written.
 * `expectedRevision` (W-2706): the order revision the Issue page showed; an edit since is 409 ORDER_REVISION_STALE the same way.
 * `counts` (W-3626, a voided sale coming back): line id -> what was delivered, written instead of the stamp in full.
 */
export async function markSaleDelivered(
  prisma: Pick<PrismaService, "tenantTransaction">,
  orderId: string,
  deliveredAt: Date,
  from?: OrderStatus,
  expectedRevision?: number,
  counts?: ReadonlyMap<string, number>,
): Promise<void> {
  await prisma.tenantTransaction(async (tx) => {
    // ONE status write (SA-1134 R-1): with `from` it is a compare-and-set, and no row matching is Prisma's P2025 (B1095).
    try {
      await tx.order.update({
        where: { id: orderId, ...(from ? { status: from } : {}) },
        data: { status: OrderStatus.DELIVERED, deliveredAt },
      });
    } catch (e) {
      if (!from || (e as { code?: string } | null)?.code !== "P2025") throw e;
      throw saleOrderChangedConflict();
    }
    await assertRevisionCurrent(tx, orderId, expectedRevision); // W-2706: under the row lock the write took
    if (!counts) return void (await stampDeliveredInFull(tx, orderId, "entry"));
    for (const [id, deliveredQty] of counts)
      await tx.orderItem.update({ where: { id }, data: { deliveredQty } });
  });
}

/**
 * Is the order gone, or did it ride a route stop (its columns are never touched)? A caller that already holds the
 * order row under its lock (the void) passes `routeRunStopId` and saves the re-read; `undefined` reads it.
 */
async function ridesRouteStop(
  tx: any,
  orderId: string,
  routeRunStopId: string | null | undefined,
): Promise<boolean> {
  if (routeRunStopId !== undefined) return !!routeRunStopId;
  const order: { routeRunStopId: string | null } | null = await tx.order.findUnique({
    where: { id: orderId },
    select: { routeRunStopId: true },
  });
  return !order || !!order.routeRunStopId;
}

/**
 * The counter-sale void undoes the hand-over. A counter sale hands the goods over at the till, with no route and no
 * evidence row, and the cancel unwind (cancelOrderInTx -> settleStockForEdit) keeps DELIVERED units booked: a line that
 * reads `deliveredQty = qty` would be cancelled with NOTHING restocked. Today's createSale stamps no deliveredQty
 * (B1050), so this is a no-op on master; it is the net for a DELIVERED write that does stamp it (POS mode).
 *
 * Runs inside the void's transaction after the Order lock and BEFORE the cancel; zeroes `deliveredQty` ONLY on live
 * lines WITHOUT evidence. A line with evidence is never rewritten, and an order that rode a route stop
 * (`routeRunStopId`) is not touched at all. Only the counter-sale void imports it (the generic office cancel and the
 * demotion keep the stamp, structure-pinned in counter-sale-void-handover.structure.spec.ts). Returns the zeroed line ids.
 */
export async function clearUnevidencedDelivered(
  tx: any,
  orderId: string,
  routeRunStopId?: string | null,
): Promise<string[]> {
  if (await ridesRouteStop(tx, orderId, routeRunStopId)) return [];
  const handed: Array<{ id: string }> = await tx.orderItem.findMany({
    where: { orderId, deliveredQty: { gt: 0 }, status: { not: "CANCELLED" } },
    select: { id: true },
  });
  if (handed.length === 0) return [];
  const basis = await deliveredBasisByLine(tx, orderId);
  const ids = handed.map((l) => l.id).filter((id) => !hasDeliveryEvidence(basis, id));
  if (ids.length === 0) return [];
  await tx.orderItem.updateMany({ where: { id: { in: ids }, orderId }, data: { deliveredQty: 0 } });
  return ids;
}

/**
 * The units the stock counter still holds out for the void's no-evidence hand-over lines, read BEFORE
 * `clearUnevidencedDelivered` zeroes their deliveredQty: line id -> deliveredQty (> 0). The stock settle books
 * `max(qty, deliveredQty)` per line, so an edit that cut a stamped counter line (qty 12 -> 10, d stays 12) moved
 * no stock and left 12 booked out; after the clear the cancel would credit only qty (10) and lose 2. The void
 * hands this map to `cancelOrderInTx` (`bookedFloor`), which credits `max(qty, floor)`: the counter ends where it
 * started. Same selection as the clear (live lines, no evidence, never a route-stop order); read-only.
 */
export async function unevidencedDeliveredFloor(
  tx: any,
  orderId: string,
  routeRunStopId?: string | null,
): Promise<Map<string, number>> {
  const floor = new Map<string, number>();
  if (await ridesRouteStop(tx, orderId, routeRunStopId)) return floor;
  const handed: Array<{ id: string; deliveredQty: unknown }> = await tx.orderItem.findMany({
    where: { orderId, deliveredQty: { gt: 0 }, status: { not: "CANCELLED" } },
    select: { id: true, deliveredQty: true },
  });
  if (handed.length === 0) return floor;
  const basis = await deliveredBasisByLine(tx, orderId);
  for (const l of handed)
    if (!hasDeliveryEvidence(basis, l.id)) floor.set(l.id, Number(l.deliveredQty));
  return floor;
}
