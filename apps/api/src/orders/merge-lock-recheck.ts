/**
 * B1053 (SA-704) — the order-merge critical section's ROW-level guard.
 *
 * `withAdvisoryLock("order-merge")` serialises merges with each other, but the writers that race a
 * merge (cancel, route assignment, invoice insert, line edits) never take it. The merge read its
 * eligibility OUTSIDE its write transaction, so an order that became ineligible in between was still
 * folded into the winner and then DELETED by id (the Invoice -> Order FK is ON DELETE SET NULL, so a
 * racing invoice was silently orphaned). This module closes that window in four steps, all before the
 * first write:
 *   1. `FOR UPDATE NOWAIT` on every order in the fold, ORDER BY id (`lockRowsNoWait`). NOWAIT: a
 *      route assignment's per-stop updates can form a deadlock cycle with a WAITING lock; FOR UPDATE
 *      (not NO KEY UPDATE) because it must also conflict with the FK KEY SHARE a racing invoice
 *      insert takes on the order row.
 *   2. `lock_timeout = 3s` for the rest of the tx: a backstop for the write phase only.
 *   3. A SEPARATE statement re-reads the fold group through the SAME shared predicate (never inside the
 *      locking SELECT's WHERE: that would re-evaluate against a different snapshot of the row).
 *   4. The fold INPUTS must be unchanged: ordered ids, each order's updatedAt and a fingerprint of its
 *      lines. Any difference defers as `MERGE_IN_PROGRESS` (the existing contention body, which every
 *      post-commit caller already treats as "deferred").
 * Nothing has been written when any of these refuses, so a client that gets the 409 can retry safely.
 */
import { LINE_DISCOUNT_INCLUDE, markFull } from "./line-discounts";
import { ConflictException } from "@nestjs/common";
import { InvoiceStatus, ItemStatus, OrderStatus, Prisma } from "@prisma/client";
import { tenantTodayDay } from "../common/calendar-date";
import { lockRowsNoWait } from "../common/db-locks";
import { resolveZone } from "../common/tenant-time-zone";
import { mergeInProgress } from "./merge-contention";
import { ORDER_HAS_NO_LIVE_DELIVERED_LINE } from "./delivered-line-lock";
import { sameFulfilPathAsWinner, unshipped } from "./merge-candidates";
import {
  logDiscountedSkip,
  mergeBlockedByDiscount,
  orderMergeDiscounted,
} from "./merge-discount-guard";
import * as unitAware from "./unit-aware-guard";
import { ORDER_LINE_ORDER_BY } from "./line-position";

export type MergeKind = "auto" | "force";
export type MergeOrder = Prisma.OrderGetPayload<{ include: { lineItems: true } }>;

/** Wait budget for the WRITE phase only; the acquisition itself never waits (NOWAIT). */
export const MERGE_WRITE_LOCK_TIMEOUT = "3s";

/** Billed documents: a loser carrying one is a real bill / sale and is never deleted by a merge. */
// A VOID invoice keeps its audit link to the order, so it counts too: only an open DRAFT mirror is removable.
const BILLED_INVOICE = { status: { not: InvoiceStatus.DRAFT } };

/**
 * SA-1330 (B1343): a merge never moves money and never deletes an order holding money or a credit promise, so such an
 * order is never a merge participant (winner or loser). Two clauses, exported so the predicate below and the
 * "kept separate" reason read (`readKeptSeparate`) share the SAME objects, never a copy.
 * - Both kinds: an order carrying a credit intent (OrderCreditNote, FK CASCADE: the loser delete would drop it silently).
 */
export const MERGE_NO_CREDIT_INTENT = {
  orderCreditNotes: { none: {} },
} satisfies Prisma.OrderWhereInput;
/**
 * - `force`: an order whose DRAFT invoice holds ANY payment row, of any method or status, VOID included: the InvoicePayment
 *   FK is RESTRICT, so the draft's delete would roll the consolidate back with a 500. Under `AND` so it sits beside the
 *   billed-invoice `invoices` filter.
 *   scan-ok: draft-payment-not-void — a delete-safety selection matching the RESTRICT FK on every payment row, never a paid figure.
 */
export const MERGE_NO_DRAFT_PAYMENT = {
  AND: [{ invoices: { none: { status: InvoiceStatus.DRAFT, payments: { some: {} } } } }],
} satisfies Prisma.OrderWhereInput;

/** Why an order of the customer stayed out of a force consolidate (SA-1330 A1); SA-C's words map by this code. */
export type KeptSeparateReason = "MONEY_ON_ORDER" | "MULTI_DRAFT";
export interface KeptSeparateOrder {
  orderId: string;
  orderNumber: string | null;
  reason: KeptSeparateReason;
}

/**
 * The ONE eligibility predicate per path (the pre-read, the under-lock re-read and the guarded loser
 * delete all use it). `auto` (sweep / buyer / templates): a plain pending order, no route, invoice, sale
 * or return. `force` (staff consolidate): any pending order, but never one with a billed Invoice
 * (SENT/PAID/...) or a Transaction (the FK SET NULL would orphan the bill and bill the cart twice); an
 * open DRAFT mirror invoice is the B214 exception (it is removed with the loser).
 */
export function mergeEligibleWhere(kind: MergeKind): Prisma.OrderWhereInput {
  return kind === "auto"
    ? { ...mergeBaseWhere("auto"), ...MERGE_NO_CREDIT_INTENT }
    : { ...mergeBaseWhere("force"), ...MERGE_NO_CREDIT_INTENT, ...MERGE_NO_DRAFT_PAYMENT };
}

/** The eligibility conditions other than the SA-1330 money clauses (also the reason read's pool of candidates). */
function mergeBaseWhere(kind: MergeKind): Prisma.OrderWhereInput {
  return kind === "auto"
    ? {
        status: OrderStatus.PENDING,
        routeRunId: null,
        routeRunStopId: null,
        transaction: { is: null },
        invoices: { none: {} },
        returns: { none: {} },
        deliveryMutations: { none: {} },
        skipAutoMerge: false,
        // SA-1149: an order holding a live delivered line is never a winner or a loser (the fold would lose the stamp)
        ...ORDER_HAS_NO_LIVE_DELIVERED_LINE,
      }
    : {
        status: OrderStatus.PENDING,
        transaction: { is: null },
        invoices: { none: BILLED_INVOICE },
        returns: { none: {} },
        // delivery evidence (FK RESTRICT on the order): never deleted by a merge, so never a candidate
        deliveryMutations: { none: {} },
        ...ORDER_HAS_NO_LIVE_DELIVERED_LINE, // SA-1149
      };
}

/**
 * The loser delete's own predicate. `force` has removed the (single) open DRAFT mirror by then, so it
 * additionally requires NO invoice at all: a second DRAFT partial (pre-delivery partials stay DRAFT) would
 * be orphaned by the FK SET NULL and its lines billed twice, so the delete fails closed. It overrides only
 * `invoices`, so both SA-1330 clauses (`orderCreditNotes`, `AND`) survive into the delete.
 */
function loserDeleteWhere(kind: MergeKind): Prisma.OrderWhereInput {
  return kind === "force"
    ? { ...mergeEligibleWhere(kind), invoices: { none: {} } }
    : mergeEligibleWhere(kind);
}

/** The fold group exactly as the merge methods compute it, from any client (`forTenant()` or a tx). */
export async function readMergeGroup(
  db: { order: { findMany: (args: any) => Promise<any[]> } },
  customerId: string,
  kind: MergeKind,
  focusOrderId?: string,
): Promise<{
  group: MergeOrder[];
  unitAware: boolean;
  discounted: boolean;
  /** `force` only: the orders the multi-draft / batch-draft skip removed (the "kept separate" MULTI_DRAFT input). */
  multiDraftSkipped: MergeOrder[];
}> {
  const found: MergeOrder[] = await db.order.findMany({
    where: { customerId, ...mergeEligibleWhere(kind) },
    include: {
      lineItems: {
        where: { status: { not: ItemStatus.CANCELLED } },
        // SA-124e(6): "the FIRST winner line in display order" needs a real order.
        orderBy: ORDER_LINE_ORDER_BY,
        include: LINE_DISCOUNT_INCLUDE,
      },
    },
    orderBy: { updatedAt: "desc" },
  });
  // force: a loser with MORE THAN ONE DRAFT invoice, or a batch draft, is skipped (the merge removes only one plain mirror)
  const eligible = kind === "force" ? await withoutMultiDraftOrders(db, found) : found;
  const multiDraftSkipped = kind === "force" ? found.filter((o) => !eligible.includes(o)) : [];
  // W-3576 (owner Q57): RouteFlow itself keeps a later day's order apart; a person's consolidate (`force`) joins all.
  const dated =
    kind === "auto" && eligible.length > 1 && eligible.some((o) => o.requestedDeliveryDate);
  // a SHIP order never folds into a ROUTE one; a post-create sweep folds only the new order's path
  const group = sameFulfilPathAsWinner(
    unshipped(eligible),
    kind === "auto" ? focusOrderId : undefined,
    dated ? await businessToday(db, eligible[0].tenantId) : undefined,
  );
  // W-762 / SA-918: any discounted participant (the winner included) blocks the merge. `force` refuses (409); `auto`
  // skips by returning an empty group, which every auto caller already reads as "nothing to fold".
  if (group.length > 1 && mergeBlockedByDiscount(group)) {
    if (kind === "force") throw orderMergeDiscounted();
    logDiscountedSkip(`readMergeGroup(${kind})`, customerId);
    return { group: [], unitAware: false, discounted: true, multiDraftSkipped };
  }
  if (group.length > 1) for (const o of group) await markFull(db, o, o.lineItems); // W-3647
  return {
    group,
    unitAware: group.length > 1 && group.some((o) => o.lineItems.some(unitAware.isUnitAwareLine)),
    discounted: false,
    multiDraftSkipped,
  };
}

/**
 * SA-1330 A1: the customer's PENDING orders a force consolidate kept out, each with its reason. Read under the customer's
 * merge lock, beside `readMergeGroup("force")`: the otherwise-eligible orders that fail one of the two exported money
 * clauses (`NOT` of the SAME objects the predicate spreads) are MONEY_ON_ORDER, and the orders the multi-draft skip
 * removed are MULTI_DRAFT. Orders that were never candidates (routed, billed, returns, delivery evidence) are not listed.
 */
export async function readKeptSeparate(
  db: { order: { findMany: (args: any) => Promise<any[]> } },
  customerId: string,
  multiDraftSkipped: Array<{ id: string; orderNumber?: string | null }>,
): Promise<KeptSeparateOrder[]> {
  const held: Array<{ id: string; orderNumber: string | null }> = await db.order.findMany({
    where: {
      customerId,
      ...mergeBaseWhere("force"),
      OR: [{ NOT: MERGE_NO_CREDIT_INTENT }, { NOT: MERGE_NO_DRAFT_PAYMENT }],
    },
    select: { id: true, orderNumber: true },
    orderBy: { createdAt: "asc" },
  });
  const rows: KeptSeparateOrder[] = held.map((o) => ({
    orderId: o.id,
    orderNumber: o.orderNumber ?? null,
    reason: "MONEY_ON_ORDER",
  }));
  for (const o of multiDraftSkipped) {
    if (rows.some((r) => r.orderId === o.id)) continue;
    rows.push({ orderId: o.id, orderNumber: o.orderNumber ?? null, reason: "MULTI_DRAFT" });
  }
  return rows;
}

async function businessToday(db: any, tenantId: string | null): Promise<string> {
  return tenantTodayDay((await resolveZone(db, { tenantId: tenantId ?? "" })).zone);
}

async function withoutMultiDraftOrders(db: any, found: MergeOrder[]): Promise<MergeOrder[]> {
  if (found.length === 0) return found;
  const drafts: Array<{ orderId: string | null; deliveryBatchId: string | null }> =
    await db.invoice.findMany({
      where: { orderId: { in: found.map((o) => o.id) }, status: InvoiceStatus.DRAFT },
      select: { orderId: true, deliveryBatchId: true },
    });
  const count = new Map<string | null, number>();
  const skip = new Set<string | null>();
  for (const d of drafts) {
    count.set(d.orderId, (count.get(d.orderId) ?? 0) + 1);
    // a batch draft is never removed by the merge (findOpenOrderDraft skips it): a permanent 409
    if (d.deliveryBatchId != null) skip.add(d.orderId);
  }
  for (const [id, n] of count) if (n > 1) skip.add(id);
  return found.filter((o) => !skip.has(o.id));
}

/** Ordered ids + each order's updatedAt + a fingerprint of its (non-cancelled) lines. */
export function mergeInputFingerprint(group: MergeOrder[]): string {
  return JSON.stringify(
    group.map((o) => [
      o.id,
      new Date(o.updatedAt).toISOString(),
      o.lineItems.map((li) => [
        li.id,
        li.productId,
        li.status,
        String(li.qty),
        String(li.boxes ?? ""),
        String(li.pieces ?? ""),
        String(li.unitsPerBox ?? ""),
        String(li.unitPrice),
        String(li.subtotal),
        String(li.position ?? ""),
        // line-only writers do not bump Order.updatedAt
        String(li.promoFreeUnits ?? ""),
        li.priceType ?? "",
        String(li.originalPrice ?? ""),
      ]),
    ]),
  );
}

/**
 * Steps 1-4 above. Call as the FIRST statement of the merge transaction. `pre` is the group the fold
 * was planned from (the pre-read).
 */
export async function lockAndRecheckMergeInputs(
  tx: any,
  args: { customerId: string; kind: MergeKind; focusOrderId?: string; pre: MergeOrder[] },
): Promise<void> {
  try {
    await lockRowsNoWait(
      tx,
      "Order",
      args.pre.map((o) => o.id),
      "order-merge",
    );
  } catch (e) {
    if (e instanceof ConflictException) throw mergeInProgress(); // 55P03: someone is writing one
    throw e;
  }
  await tx.$executeRaw`SET LOCAL lock_timeout = '3s'`; // = MERGE_WRITE_LOCK_TIMEOUT (a literal: no Unsafe raw)
  const now = await readMergeGroup(tx, args.customerId, args.kind, args.focusOrderId);
  // W-762: a participant discounted since the pre-read (auto) empties the group, so the fingerprint differs: contention.
  if (
    now.unitAware ||
    now.discounted ||
    mergeInputFingerprint(now.group) !== mergeInputFingerprint(args.pre)
  ) {
    throw mergeInProgress();
  }
}

/**
 * Delete one loser (its lines, then the order) by id AND its eligibility predicate; anything but exactly
 * one row aborts the fold. The loser row is held FOR UPDATE by this tx, so a racing deleteOrder cannot
 * remove it under us (it waits, or deadlocks and is classified by code). Any FK error here (e.g. a P2003)
 * is therefore unexpected and is NOT contention: it propagates loudly rather than answering "busy"
 * forever.
 */
export async function deleteLoserGuarded(tx: any, loserId: string, kind: MergeKind) {
  await tx.orderItem.deleteMany({ where: { orderId: loserId } });
  const r = await tx.order.deleteMany({ where: { id: loserId, ...loserDeleteWhere(kind) } });
  if (r.count !== 1) throw mergeInProgress();
}
