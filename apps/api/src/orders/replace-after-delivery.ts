import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { orderEditMode } from "./order-edit-restrictions";
import { roundMoney } from "@routeflow/pricing";
import type { PaidCutChoice } from "@routeflow/types";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { paidCutAnswerOf } from "../invoices/paid-cut-choice";
import { assertWalkInSaleEditable } from "./counter-sale/walk-in-sale-lock";
import * as carrierGuard from "./order-carrier-guard";
import { withOrderBillingLock } from "../invoices/order-billing-lock";
import { lockOrderRow } from "../credit-notes/credit-note-locks";
import { holdsLiveDeliveredLine } from "./delivered-line-lock";

export { walkInSaleLocked } from "./counter-sale/walk-in-sale-lock";

/**
 * W-871 (SA-948 §2 MUST 1): a replace deletes every line of the order and re-creates it. Each
 * `InvoiceItem.orderItemId` is `onDelete: SetNull`, so on a post-delivery order the invoice's lines lose their
 * provenance, the in-place re-sync (R1) cannot restate them, and the invoice stays at its old total. So a replace
 * (staff replace-all, a driver's full-list save) on a post-delivery order is refused before any write. The mode is
 * the ONE edit-mode predicate the delivered-line lock reads; `postDeliveryEdit` is updateOrderItems' own routing
 * (`carrierGuard.resyncsInPlace`). Per-line edits keep R1.
 */
export const LINES_REPLACE_AFTER_DELIVERY_MESSAGE =
  "This order has been delivered. Change its lines one at a time.";

export function assertNoReplaceAfterDelivery(
  postDeliveryEdit: boolean,
  user: { role?: string } | undefined,
  dto: { replaceAll?: boolean },
  isDiffPayload: boolean,
): void {
  if (!postDeliveryEdit) return;
  if (orderEditMode(user?.role, dto.replaceAll, isDiffPayload).kind !== "replace") return;
  throw new ConflictException({
    code: API_ERROR_CODES.LINES_REPLACE_AFTER_DELIVERY,
    message: LINES_REPLACE_AFTER_DELIVERY_MESSAGE,
  });
}

/** The walk-in flag, read alone: the order row the caller holds does not select its customer. */
const WALK_IN_FLAG = { customer: { select: { isWalkIn: true } } } as const;

/**
 * updateOrderItems' one call, before any write: the carrier routing (B1083 D2, B215), W-861's paid walk-in lock first
 * (SA-948 §2 MUST 3: a walk-in gets WALK_IN_SALE_PAID), then the W-871 replace refusal (a named customer's paid sale).
 * Returns the routing the edit goes on to use, and W-3353's answer about a payment past the new total.
 */
type CarrierArgs = Parameters<typeof carrierGuard.carrierEditGuard>;
type HeldForRouting = { lineItems: ReadonlyArray<{ status?: unknown; deliveredQty?: unknown }> };

export async function editGuards(
  deps: CarrierArgs[0] & { prisma: { forTenant(): any } },
  order: CarrierArgs[1] & { id: string; status: string } & HeldForRouting,
  user: JwtPayload | undefined,
  dto: { replaceAll?: boolean; paidCut?: PaidCutChoice },
  isDiffPayload: boolean,
  opts?: { askOnly?: unknown },
) {
  const carrier = await carrierGuard.carrierEditGuard(deps, order);
  // SA-1506 PR-1a (B4): the HELD lines decide the third input (a reopened order that holds a live delivered line)
  const postDeliveryEdit = carrierGuard.resyncsInPlace(
    order.status,
    carrier,
    holdsLiveDeliveredLine(order.lineItems),
  );
  const db = deps.prisma.forTenant();
  const flag = await db.order.findUnique({ where: { id: order.id }, select: WALK_IN_FLAG });
  await assertWalkInSaleEditable(db, { id: order.id, customer: flag?.customer });
  assertNoReplaceAfterDelivery(postDeliveryEdit, user, dto, isDiffPayload);
  // W-3353: the right is read off the transaction, also for a save that may have to ask; a question for the total never asks
  const mayAsk = postDeliveryEdit && !opts?.askOnly;
  const choice = dto.paidCut ?? (mayAsk ? {} : undefined);
  const paidCut = await paidCutAnswerOf(deps.prisma, user, choice);
  return { carrier, postDeliveryEdit, paidCut };
}

const FIGURES = { subtotal: true, tax: true, discountAmount: true, shippingFee: true } as const;

/**
 * The edit tx's first move (SA-944 §3, SA-956 Fix 1, SA-1056 A-2): lock the Order row for every edit, then re-check the
 * paid walk-in refusal under it. Office Record payment locks the INVOICE row and never the Order, so for a WALK-IN sale
 * the Order row alone lets a payment commit between the recheck and this edit's commit (review-a read 1): its invoices
 * are held too (the billing lock, SA-760 R-1), the payment waits, and the recheck sees every payment committed ahead of
 * it. A named customer's order never reads a payment here (`walkInSaleLocked`), so it keeps row 586's NOWAIT at
 * the revert. Returns what the order stores BEFORE this edit writes: its total (NaN when the row cannot be read: the
 * overpay fallback then fails closed), and its discount and shipping, which an invoice save may have changed since the read.
 */
export async function lockEditedOrder(
  tx: any,
  orderId: string,
  tenantId: string | null = null,
): Promise<{ total: number } & Partial<Record<keyof typeof FIGURES, unknown>>> {
  await lockOrderRow(tx, tenantId, orderId); // every edit: the Order row
  const row = await tx.order.findUnique({
    where: { id: orderId },
    select: { total: true, ...FIGURES, ...WALK_IN_FLAG },
  });
  // Only the walk-in recheck needs the payment writers held; a named customer keeps row 586's NOWAIT at the revert.
  if (row?.customer?.isWalkIn === true) await withOrderBillingLock(tx, tenantId, orderId);
  await assertWalkInSaleEditable(tx, { id: orderId, customer: row?.customer });
  const n = Number(row?.total);
  const { customer: _flag, ...stored } = row ?? {};
  return { ...stored, total: Number.isFinite(n) ? roundMoney(n) : Number.NaN };
}

/**
 * W-2627: call right after `lockEditedOrder`. `read` is the status the edit judged before the lock (stock settle, mirror
 * and restriction checks all follow it). A promote or cancel that committed in between would skip or double the stock
 * settle, so it is 409 and nothing is written.
 */
export async function assertStatusUnchanged(tx: any, orderId: string, read: string): Promise<void> {
  const row = await tx.order.findUnique({ where: { id: orderId }, select: { status: true } });
  if (row?.status && row.status !== read)
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message: "The order changed while you were editing it — review it and try again.",
    });
}
