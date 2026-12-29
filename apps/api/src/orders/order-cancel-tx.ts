import { ConflictException } from "@nestjs/common";
import { OrderStatus } from "@prisma/client";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { auditActorOf } from "../audit/request-actor";
import { API_ERROR_CODES } from "../common/api-error-codes";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import type { CreditNotesService } from "../credit-notes/credit-notes.service";
import { deliveredBasisByLine } from "../invoices/delivered-basis-by-line";
import { restateOfficeRows } from "./delivered-line-correction";
import { assertNoCashRefundOnOrder } from "../invoices/invoice-cash-refund-guard";
import type { InvoicesService } from "../invoices/invoices.service";
import {
  deliveredUnitsBlockedMessage,
  lockedOrderStatus,
  lockOrderForCancel,
} from "./order-cancel-impact";
import {
  cancelBlockedByMissingQuantities,
  throwDeliveryQuantitiesMissing,
} from "./order-pd-quantities";
import { CANCELLABLE_FROM } from "./order-status-transitions";
import { appendStatusNoteInTx, claimData } from "./order-status-claim";
import { throwIfInTransitUnderLock, type CarrierEditGuard } from "./order-carrier-guard";
import { STOCK_SETTLE_SELECT, type StockArgs, type settleStockForEdit } from "./order-stock";
import type { VoidSaleRecord } from "../invoices/correction/void-sale-record";
import { DEAD_RETURN_STATUSES } from "../returns/return-statuses";

/** The collaborators the cancel unwind needs, bound by the caller (OrdersService passes its own). */
export interface CancelOrderTxDeps {
  /** OrdersService.settleStockForEdit (bound: the service's stock deps are not this module's). */
  settleStockForEdit: (...args: StockArgs<typeof settleStockForEdit>) => Promise<void>;
  creditNotes: Pick<CreditNotesService, "releaseOrderCreditsInTx">;
  invoices: Pick<InvoicesService, "voidInvoiceInTx">;
}

export interface CancelOrderTxOptions {
  /** The statuses the order may be cancelled FROM (the compare-and-set set). */
  fromStatuses: readonly OrderStatus[];
  /** The order update the claim writes (status CANCELLED + note/stamp fields). */
  statusUpdateData: Record<string, unknown> & { statusNote?: string };
  /** The carrier guard decided before the tx (null: no carrier check, e.g. a counter sale void). */
  carrier: CarrierEditGuard | null;
  user: JwtPayload;
  /** The event the stock movement records ("CANCEL" for the office cancel). */
  notes: string;
  /**
   * SA-763r: line id -> the units that were booked out for it before a hand-over reset zeroed its deliveredQty
   * (`unevidencedDeliveredFloor`). The stock credit is made on `max(qty, floor)` for those lines, so a cut that
   * left qty below the booked units (stock books max(qty, delivered)) still returns EVERY unit. A VIEW for the
   * credit only: the line row (qty, history) is never written. Absent for the office cancel.
   */
  bookedFloor?: ReadonlyMap<string, number>;
  /**
   * SA-814h: skip the in-lock delivery-state refusal (`assertCancelDeliveryStateUnderLock`). Only the counter-sale
   * void sets it: it undoes its own hand-over first (step 9), so its lines legitimately read delivered.
   */
  skipDeliveryStateCheck?: boolean;
  /** IF-1S.5: the reason the invoice voids below record on their `invoice.voided` row (absent: none, as the office cancel). */
  voidReason?: string | null;
  /**
   * IF-1S.5: the void sale keeps the delivered units of lines the customer KEPT, so the in-lock delivered-units refusal
   * (B56) is off for it; the legacy / missing-quantities refusal (B692) stays ON. Absent: unchanged.
   */
  keepDeliveredUnits?: boolean;
  /**
   * IF-1S.5: lines the customer sent BACK, id -> the delivered figure the records show. The cancel WRITES the return in
   * its own transaction (`restateOfficeRows` to 0, the delivered column to 0), so the row, the evidence and the stock
   * agree, then credits that figure like a `bookedFloor`. 409 LINE_ALREADY_DELIVERED when a driver row survives the restate.
   * Only the void sale passes it (pinned in order-cancel-tx.caller.pin.spec.ts). Absent: unchanged.
   */
  cameBackLines?: ReadonlyMap<string, number>;
  /** IF-1S.5: lines the customer KEPT, id -> the records' figure (W-2598: or the billed quantity when there is none); the column is set to it. */
  keptLines?: ReadonlyMap<string, number>;
  /** W-2697 (void sale only): what that void undid, stored on this cancel's own row in this transaction. */
  voidSale?: VoidSaleRecord;
}

/**
 * IF-1S.5: a came-back line must have no driver-recorded delivery left after the office rows were restated. The 409 names
 * the refused lines (`orderItemIds`) so the screen can refuse Came back on those lines only.
 */
export async function assertCameBackRestated(
  tx: any,
  orderId: string,
  cameBackLines: ReadonlyMap<string, number>,
): Promise<void> {
  const left = await deliveredBasisByLine(tx, orderId);
  const stuck = [...cameBackLines.keys()].filter(
    (lineId) => (left.byLineId.get(lineId) ?? 0) > 0.001,
  );
  if (stuck.length > 0)
    throw new ConflictException({
      code: API_ERROR_CODES.LINE_ALREADY_DELIVERED,
      message: "A driver recorded this delivery, so it cannot be undone from the invoice.",
      orderItemIds: stuck,
    });
}

/**
 * W-2711 (void sale only): a charge (no product) has no goods to keep, so a voided sale leaves it undelivered and a
 * reopened order can be cancelled. Office rows are restated to 0; the column then reads what the rows still say (a
 * driver's record stands, as it does on goods).
 */
async function clearChargeDelivered(tx: any, orderId: string): Promise<void> {
  const charges: Array<{ id: string }> = await tx.orderItem.findMany({
    where: { orderId, productId: null, status: { not: "CANCELLED" } },
    select: { id: true },
  });
  if (charges.length === 0) return;
  for (const c of charges) await restateOfficeRows(tx, orderId, c.id, 0);
  const { byLineId } = await deliveredBasisByLine(tx, orderId);
  for (const c of charges)
    await tx.orderItem.update({
      where: { id: c.id },
      data: { deliveredQty: byLineId.get(c.id) ?? 0 },
    });
}

/**
 * SA-814h: the delivery-state refusals, decided from lines/evidence read UNDER the Order lock. The pre-checks
 * (`assertCancellableOrThrow` / `cancelImpact`) read the same facts before the lock and stay for the early,
 * friendly message; they are advisory. A route stop that delivered between the pre-check and the lock moves the
 * order to PARTIALLY_DELIVERED (a status the cancel's compare-and-set still allows), so only this read stops the
 * cancel from restocking and voiding goods the customer already holds. Two refusals, one helper:
 *  - delivered units (B56): some active line reads deliveredQty > 0 (409 here: the order changed under the cancel);
 *  - legacy rows: DELIVERED / PARTIALLY_DELIVERED with no recorded quantity (B692, 409 ORDER_DELIVERY_QUANTITIES_MISSING).
 * `refuseDeliveredUnits: false` runs only the legacy predicate (the hard delete: its broader "any delivered unit
 * refuses a delete" rule, row 585, runs in `lockDeleteLines` before this helper). `order.status`, when the caller
 * already read it under the lock, saves a query. Call it AFTER the Order lock, before any write.
 */
export async function assertCancelDeliveryStateUnderLock(
  tx: any,
  order: { id: string; status?: OrderStatus },
  opts: { refuseDeliveredUnits?: boolean; action?: "cancel" | "delete" } = {},
): Promise<void> {
  const { refuseDeliveredUnits = true, action = "cancel" } = opts;
  if (refuseDeliveredUnits) {
    const lines: Array<{ deliveredQty: unknown }> = await tx.orderItem.findMany({
      where: { orderId: order.id, status: { not: "CANCELLED" } },
      select: { deliveredQty: true },
    });
    const units =
      Math.round(lines.reduce((s, l) => s + Number(l.deliveredQty ?? 0), 0) * 1000) / 1000;
    if (units > 0.001)
      throw new ConflictException({
        code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
        message: deliveredUnitsBlockedMessage(units),
      });
  }
  const status = order.status ?? (await lockedOrderStatus(tx, order.id));
  if (await cancelBlockedByMissingQuantities(tx, { id: order.id, status }))
    throwDeliveryQuantitiesMissing(action);
}

/**
 * SA-762r F1: the order-cancel transaction body, moved VERBATIM out of OrdersService.changeStatus (SA-404d,
 * #2255, #2472, B64, SA-404f F2) so the office cancel and the counter-sale void share ONE unwind and one
 * restock path. Runs inside the caller's Serializable tx: lock Order -> Invoices, cash-refund guard, status
 * read under the lock, compare-and-set claim, stock credit, credit + wallet release, invoice voids, item marking.
 * `order` is the unlocked pre-read (only its fields other than `status` are used; the status comes from the lock).
 */
export async function cancelOrderInTx(
  deps: CancelOrderTxDeps,
  tx: any,
  order: { id: string },
  opts: CancelOrderTxOptions,
) {
  const {
    fromStatuses,
    statusUpdateData,
    carrier,
    user,
    notes,
    bookedFloor,
    skipDeliveryStateCheck,
    voidReason,
    keepDeliveredUnits,
    cameBackLines,
    keptLines,
    voidSale,
  } = opts;
  const id = order.id;
  await lockOrderForCancel(tx, id);
  await assertNoCashRefundOnOrder(tx, id); // 409 on a cash refund, before any write
  // #2472 (2): decided from the status UNDER the lock, never the unlocked pre-read.
  const lockedStatus = await lockedOrderStatus(tx, id);
  throwIfInTransitUnderLock(carrier, lockedStatus); // #3219 S5
  // Void sale only: each shipped line's figure becomes the column first, so the check below reads an old line's count (W-2598).
  for (const [lineId, delivered] of [...(keptLines ?? []), ...(cameBackLines ?? [])])
    await tx.orderItem.update({ where: { id: lineId }, data: { deliveredQty: delivered } });
  // SA-814h: delivered units / legacy missing quantities, re-read under the lock (the pre-checks are advisory).
  if (!skipDeliveryStateCheck)
    await assertCancelDeliveryStateUnderLock(
      tx,
      { id, status: lockedStatus },
      keepDeliveredUnits ? { refuseDeliveredUnits: false } : {},
    );
  // IF-1S.5 (void sale only, pinned): the returns, written in this tx under this lock.
  for (const lineId of cameBackLines?.keys() ?? []) {
    await restateOfficeRows(tx, id, lineId, 0);
    await tx.orderItem.update({ where: { id: lineId }, data: { deliveredQty: 0 } });
  }
  if (cameBackLines && cameBackLines.size > 0) await assertCameBackRestated(tx, id, cameBackLines);
  if (cameBackLines) await clearChargeDelivered(tx, id); // W-2711: after the check above, which needs the old count
  const cancelReturnsStock = lockedStatus !== OrderStatus.DRAFT;
  const lockedOrder = { ...order, status: lockedStatus };
  // SA-404f F2: compare-and-set on the cancellable set the pre-check used (`fromStatuses`) — a retry after
  // a 40001 caused by a concurrent DELIVERED must never cancel a delivered order.
  const claimed = await tx.order.updateMany({
    where: { id, status: { in: fromStatuses } },
    data: claimData(statusUpdateData),
  });
  if (claimed.count === 0)
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message: "The order changed while it was being cancelled — review it and try again.",
    });
  // B1624: the reason line joins the notes read under the Order lock, never the unlocked pre-read's.
  await appendStatusNoteInTx(tx, id, statusUpdateData.statusNote);
  const row = (await tx.order.findUnique({ where: { id } }))!; // the locked row, never gone
  // SA-1136 W-1: the status this cancel left, under the lock, in the same tx (a rollback or a 40001 re-run leaves exactly
  // one row per committed cancel). `reopenTarget` reads it: a cancelled DRAFT reopens as a DRAFT.
  await tx.auditLog.create({
    data: {
      tenantId: row.tenantId,
      userId: user.sub,
      impersonatedBy: user.impersonatedBy ?? null,
      action: AUDIT_ACTIONS.ORDER_CANCELLED,
      entityType: "Order",
      entityId: id,
      meta: { fromStatus: lockedStatus, ...(voidSale ? { voidSale: { ...voidSale } } : {}) },
    },
  });
  if (cancelReturnsStock) {
    let activeItems = await tx.orderItem.findMany({
      where: { orderId: id, status: { not: "CANCELLED" } },
      select: STOCK_SETTLE_SELECT,
    });
    // Return the creation-time decrement, clamped to the undelivered remainder (empty final
    // set), AS the status read under the lock (#2472: a stale DRAFT pre-read would no-op).
    const floor = new Map([...(bookedFloor ?? []), ...(cameBackLines ?? [])]);
    if (floor.size > 0)
      activeItems = activeItems.map((li: any) =>
        floor.has(li.id) ? { ...li, qty: Math.max(Number(li.qty), floor.get(li.id)!) } : li,
      );
    await deps.settleStockForEdit(tx, lockedOrder, activeItems, [], user, {
      notes,
    });
  }

  const invoices = await tx.invoice.findMany({
    where: { orderId: id, status: { not: "VOID" } },
    select: { id: true },
  });
  await deps.creditNotes.releaseOrderCreditsInTx(tx, id);
  // W-1504 PR-2: each void releases its own wallet money (after its before snapshot) and writes its invoice.voided
  // row as the cancelling user, no reason. The snapshot follows releaseOrderCreditsInTx above (ruling point 5).
  for (const inv of invoices)
    await deps.invoices.voidInvoiceInTx(tx, inv.id, id, {
      actor: auditActorOf(user),
      reason: voidReason ?? null,
      door: "order-cancel",
    });
  if (cancelReturnsStock) {
    // Mark what this cancel released. Pre-F07 cancels left items untouched
    // and got no stock credit — reopenOrder re-decrements ONLY item-CANCELLED
    // lines, so both eras stay conservation-consistent.
    await tx.orderItem.updateMany({
      where: { orderId: id, status: { not: "CANCELLED" } },
      data: { status: "CANCELLED" },
    });
  }
  return row;
}

/**
 * Row 585 (SA-1089): does ANY line of the order (a cancelled one included) hold a delivered unit, by the column OR
 * by its delivery rows? `completeStop` once left the column at 0 beside real rows, so the column alone calls such an
 * order "nothing delivered" and the delete would destroy its evidence. Rows are read through `deliveredBasisByLine`
 * (the invoice's reader: a REFUSED row counts 0), and only when no column already answered. Call under the Order lock.
 */
export async function orderHasDeliveredUnits(tx: any, orderId: string): Promise<boolean> {
  const everyLine: Array<{ id: string; deliveredQty: unknown }> = await tx.orderItem.findMany({
    where: { orderId },
    select: { id: true, deliveredQty: true },
  });
  if (everyLine.some((l) => Number(l.deliveredQty ?? 0) > 0.001)) return true;
  const { byLineId } = await deliveredBasisByLine(tx, orderId);
  return everyLine.some((l) => (byLineId.get(l.id) ?? 0) > 0.001);
}

/**
 * B284: the lock half of a hard DELETE's stock release. Locks the Order row FIRST (the cancel tx's lock
 * order: Order, then everything else; never take it after an Invoice row), reads the status UNDER the lock
 * and, for an order that holds stock, the lines still booked. Returns them for the caller to hand to
 * `settleStockForEdit(tx, order, lines, [], user, { notes: "DELETE" })` — the SAME unwind the cancel runs —
 * right after the read-only credit pre-check and BEFORE the credit/wallet releases (house order in
 * common/product-locks.ts: Order, then Products, then everything else; the cancel settles before its
 * releases too). Returns null when nothing is booked: a DRAFT never took a decrement, a CANCELLED order
 * was already credited by its cancel, and a DELIVERED order's goods are gone. A REFUSED order still holds its goods
 * (W-3410); they were on their way back, so a count may have found them (`lessCounted`) or a
 * person put them back by hand (`lessAdded`).
 */
export async function lockDeleteLines(tx: any, id: string) {
  // $queryRaw, not $executeRaw: deleteOrder's lock-order pins count its $executeRaw row locks (none now: the Invoice lock lists rows too).
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`;
  const status = await lockedOrderStatus(tx, id);
  // Row 585 (SA-814, SA-1089): ANY delivered unit (a cancelled line included) refuses the delete, under the lock.
  if (await orderHasDeliveredUnits(tx, id))
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_DELETE_HAS_DELIVERED,
      message:
        "This order has delivered items, so it cannot be deleted. Record a return for the delivered goods instead.",
    });
  // SA-814h: a legacy delivered row (no recorded quantity) is refused here, under the lock, before any restock.
  await assertCancelDeliveryStateUnderLock(
    tx,
    { id, status },
    { refuseDeliveredUnits: false, action: "delete" },
  );
  const refused = status === OrderStatus.REFUSED;
  if (status === OrderStatus.DRAFT || !(refused || CANCELLABLE_FROM.includes(status))) return null;
  const lines = await tx.orderItem.findMany({
    where: { orderId: id, status: { not: "CANCELLED" } },
    select: STOCK_SETTLE_SELECT,
  });
  // An invoice of a refused order can be returned on another sale: those goods are back already.
  const returned = refused
    ? await tx.returnItem.findMany({
        where: { sourceOrderId: id, return: { status: { notIn: DEAD_RETURN_STATUSES } } },
        select: { productId: true, qty: true },
      })
    : [];
  const lessReturned = new Map<string, number>();
  for (const { productId, qty } of returned)
    lessReturned.set(productId, (lessReturned.get(productId) ?? 0) + Number(qty));
  const opts = { lessCounted: refused, lessAdded: refused, lessReturned };
  return { order: { id, status }, lines, event: { notes: "DELETE" }, opts };
}

/** What a step back from PENDING to DRAFT gives back, less what a count already found (W-3410). Under the claim's row lock. */
export async function demotedLines(tx: any, id: string) {
  const lines = await tx.orderItem.findMany({
    where: { orderId: id, status: { not: "CANCELLED" } },
    select: STOCK_SETTLE_SELECT,
  });
  const order = { id, status: OrderStatus.PENDING };
  return { order, lines, event: { notes: "DEMOTE" }, opts: { lessCounted: true } };
}
