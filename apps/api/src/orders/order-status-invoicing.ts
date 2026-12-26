/**
 * Order invoicing on a manual status change — the invoice-settling block of `changeStatus`, lifted
 * out of `OrdersService` (it sits at its size-ratchet cap) so one body serves BOTH moments:
 *
 *  - "delivered": every order, as before (byte-identical behaviour, message text and log text).
 *  - "shipped": a carrier-shipped order (fulfillPath SHIP) whose tenant is set to shipping
 *    (`fulfilment_model` effective mode in SHIPPING_FULFILMENT_MODES) is invoiced when it goes to
 *    OUT_FOR_DELIVERY ("Shipped"), through the SAME logic. A later DELIVERED cannot invoice twice:
 *    an open mirror draft is reconciled (idempotent), and createInvoiceFromOrderWithTenant bills only
 *    each line's un-invoiced remainder, so with nothing left it returns the existing invoice(s).
 *
 * Tenants whose mode is unset (or whose key is not registered, which reads as "unset") are unchanged:
 * they invoice at DELIVERED only. The credit-limit gate ("goods leaving") already ran before the
 * status write for OUT_FOR_DELIVERY, so nothing here bypasses it. Whole order only: nothing is
 * invented for a partial shipment.
 */
import { ConflictException, HttpException, Logger } from "@nestjs/common";
import type { OrderCancelBlockedReason } from "@routeflow/types";
import { FulfillPath, OrderStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  RECONCILE_KEPT,
  RECONCILE_PARTIALS,
  invoicesNeedReview,
  orderInvoicesNeedReviewError,
} from "../invoices/invoice-partition";
import { isCutOff } from "../invoices/send-after-commit";
import { lookForInvoice } from "../invoices/billed-meanwhile";
import { billsOnlyGoneGoods } from "../invoices/split-draft-reconcile";
import { SHIPPING_FULFILMENT_MODES } from "./shipping-fulfilment-modes";
import { SHIP_STATE_REOPENED } from "./ship-state-markers"; // a leaf: order-ship-state.ts imports THIS file
import type { OrdersService } from "./orders.service";

export const FULFILMENT_MODEL_KEY = "fulfilment_model";
/** Effective `fulfilment_model` modes under which the business ships (and so bills at shipment). */
export { SHIPPING_FULFILMENT_MODES };

/** True when this order is billed at SHIPMENT: a carrier (SHIP) order of a business whose effective
 *  `fulfilment_model` ships (ship / both / pickup_ship). The ONE billing-moment predicate: the
 *  status-change invoicing, the pending-mirror lock and the delivered-basis rebuild all key on it. */
export async function billsAtShipment(
  featureConfig: { getEffectiveMode(tenantId: string, key: string): Promise<string> } | undefined,
  tenantId: string | null | undefined,
  order: { fulfillPath: FulfillPath },
  whenUnreadable = false, // an unreadable mode is "unset": today's behaviour; W-2592's door asks for `true` and stays shut
): Promise<boolean> {
  if (order.fulfillPath !== FulfillPath.SHIP) return false;
  if (!featureConfig || !tenantId) return whenUnreadable;
  try {
    return SHIPPING_FULFILMENT_MODES.has(
      await featureConfig.getEffectiveMode(tenantId, FULFILMENT_MODEL_KEY),
    );
  } catch {
    return whenUnreadable;
  }
}

/** True when this status change must invoice at SHIPMENT (not wait for DELIVERED). */
export async function invoicesAtShipment(
  featureConfig: { getEffectiveMode(tenantId: string, key: string): Promise<string> } | undefined,
  tenantId: string | null | undefined,
  order: { fulfillPath: FulfillPath },
  toStatus: OrderStatus,
): Promise<boolean> {
  if (toStatus !== OrderStatus.OUT_FOR_DELIVERY) return false;
  return billsAtShipment(featureConfig, tenantId, order);
}

/** True when this order's invoice was ALREADY settled at shipment: it is billed at shipment AND has really
 *  shipped (`shippedAt` is stamped only by the ship transition). A SHIP order that goes CONFIRMED ->
 *  DELIVERED without a ship step was never settled at shipment, so it keeps the delivered-basis path.
 *  ONE predicate: DELIVERED must neither wipe edits made to the shipment invoice (settleOrderInvoice) nor
 *  skip the deposit-mirror restatement for an order that never shipped (rebuildIssuedDepositMirror...). */
export async function settledAtShipment(
  featureConfig: Parameters<typeof billsAtShipment>[0],
  tenantId: string | null | undefined,
  order: { fulfillPath: FulfillPath; shippedAt?: Date | null },
): Promise<boolean> {
  return !!order.shippedAt && (await billsAtShipment(featureConfig, tenantId, order));
}

/** The quoted cause, except a refusal that is a cut-off: its own words ("nothing was saved") are about the invoice alone. */
const quoted = (err: any) =>
  err instanceof HttpException && isCutOff(err) ? "" : ` (${err?.message ?? "unknown error"})`;

/**
 * Manual "mark delivered/shipped" = whole order. If the order has a pending mirror draft, reconcile
 * it to the order and leave it DRAFT for staff to review & send. Otherwise auto-create (explicit
 * tenantId), awaited, up to 3 attempts retrying ONLY a ConflictException (B105): the order-number
 * race regenerates internally on the next attempt. Returns the failure for the caller to raise AFTER
 * its notifications (the goods physically moved, the customer must still hear about it); the status
 * write is never reverted.
 */
export async function settleOrderInvoice(
  self: OrdersService,
  id: string,
  logger: Logger,
  moment: "delivered" | "shipped",
  alreadySettledAtShipment = false,
  /** W-2168: the counter hand-over (pickup complete) bills the full qty; an office "Delivered" keeps a driver's figure. */
  handOver = false,
): Promise<ConflictException | undefined> {
  // DELIVERED after a shipment-time settle: the invoice was unlocked at shipment, so staff may have edited
  // it since. Reconciling it back to the order lines would silently wipe those edits: skip it (the
  // un-invoiced-remainder create below still runs).
  const draft =
    moment === "delivered" && alreadySettledAtShipment
      ? null
      : await self.invoicesService.findOpenOrderDraft(id);
  let partials = false;
  if (draft) {
    try {
      // SA-681: "partials" = the draft is one of several invoices (or must stay as it is) and was left
      // untouched; fall through to bill only the un-invoiced remainder (qty - invoicedQty).
      const res = await self.invoicesService.reconcileOrderDraftInvoice(id, {
        basis: "order",
        shortDraftIsPartial: true,
        owed: true, // W-2846: what the edits still owe it is billed now, and the record closed
        finish: { handOver }, // W-2846: the order's one open draft takes the rest, never a second invoice beside it
      });
      if (res !== RECONCILE_PARTIALS && res !== RECONCILE_KEPT) return undefined;
      partials = true;
    } catch (err: any) {
      // The status write and the customer email never depend on the invoice: report it afterwards.
      logger.error(`Failed to reconcile invoice for order ${id}: ${err?.message ?? err}`);
      return new ConflictException({
        code: API_ERROR_CODES.ORDER_INVOICE_SETTLE_FAILED,
        message:
          `The order was marked ${moment}, but its invoice could not be updated` +
          `${quoted(err)}. Open the invoice from the order page to review it.`,
      });
    }
  }
  // SA-687: the remainder create below trusts OrderItem.invoicedQty. After a replace-all edit (it
  // resets it and orphans the invoices' lines) or a line cut under what is invoiced it cannot be
  // trusted, so bill nothing and ask for a review. Runs on EVERY path that reaches the create, with
  // or without an open draft (PARTIALLY_DELIVERED with the partials sent; DELIVERED after a
  // shipment-time settle). Beside open partials the review also applies when nothing remains.
  const review = async (asks: () => Promise<boolean>) => {
    try {
      return (await asks()) ? orderInvoicesNeedReviewError() : undefined;
    } catch (err: any) {
      logger.error(`Failed to check invoices for order ${id}: ${err?.message ?? err}`);
      return new ConflictException({
        code: API_ERROR_CODES.ORDER_INVOICE_SETTLE_FAILED,
        message:
          `The order was marked ${moment}, but its invoice could not be checked` +
          `${quoted(err)}. Open the invoice from the order page to review it.`,
      });
    }
  };
  const first = await review(() =>
    invoicesNeedReview(self.prisma.forTenant(), id, { onlyWhenRemainder: !partials }),
  );
  if (first) return first;
  // W-2667: asked before the rest is billed (its links are the drafts as they stand), answered after it
  const gone = partials
    ? await review(() => billsOnlyGoneGoods(self.prisma.forTenant(), id))
    : undefined;
  const capturedTenantId = self.prisma.getTenantId();
  const MAX_INVOICE_ATTEMPTS = 3;
  let lastErr: any;
  let attemptsMade = 0;
  for (let attempt = 0; attempt < MAX_INVOICE_ATTEMPTS; attempt++) {
    attemptsMade = attempt + 1;
    try {
      await self.invoicesService.createInvoiceFromOrderWithTenant(id, capturedTenantId, undefined, {
        handOver,
      });
      lastErr = undefined;
      break;
    } catch (err: any) {
      lastErr = err;
      if (!(err instanceof ConflictException)) break;
    }
  }
  if (!lastErr) return gone;
  logger.error(
    `Failed to auto-create invoice for order ${id} after ${attemptsMade} attempt(s): ${lastErr?.message ?? lastErr}`,
  );
  return new ConflictException({
    code: API_ERROR_CODES.ORDER_INVOICE_SETTLE_FAILED,
    ...(await lookForInvoice(self.prisma.forTenant(), { id }, moment)),
    message:
      `The order was marked ${moment}, but its invoice could not be created` +
      `${quoted(lastErr)}. Use "Generate Invoice (full order)" on ` +
      `the order page to retry — the order stays ${moment} and nothing has been billed yet.`,
  });
}

/**
 * L6 / B1082 / B1083: a CARRIER (SHIP) order whose parcel is with the carrier is not cancelled or
 * deleted: that would credit its units back to stock while the parcel is still out. It goes through the
 * return flow instead. "With the carrier" = out for delivery / partly delivered, OR still open
 * (PENDING / CONFIRMED) with `shippedAt` set AND its last ship-state change a REOPEN from delivery
 * (`order-ship-state.ts`). A deliberate "Unmark shipped" is NOT with the carrier (the parcel never left,
 * so the stock comes back): the unmarked order is cancellable again. `shippedAt` itself survives both.
 * KNOWN: a reopen that predates the markers has none, so it reads as unmarked (cancellable); pinned in
 * `carrier-cancel.spec.ts` ("KNOWN: legacy reopen without marker"), see `order-ship-state.ts`.
 * GATED on the billing moment (`billsAtShipment`: ship / both / pickup_ship businesses only), so an
 * unset-mode business is untouched. Returns the reason the web reads to disable Cancel, or null.
 */
export type CancelBlockedReason = OrderCancelBlockedReason;
export async function carrierCancelBlockedReason(
  featureConfig: Parameters<typeof billsAtShipment>[0],
  tenantId: string | null | undefined,
  order: { id?: string; status: OrderStatus; fulfillPath: FulfillPath; shippedAt?: Date | null },
  /** The last ship-state marker (`lastShipStateSource`); absent = unknown, which reads as with the carrier. */
  lastShipState?: (orderId: string) => Promise<string | null>,
): Promise<CancelBlockedReason | null> {
  const open = order.status === OrderStatus.PENDING || order.status === OrderStatus.CONFIRMED;
  const inTransit =
    order.status === OrderStatus.OUT_FOR_DELIVERY ||
    order.status === OrderStatus.PARTIALLY_DELIVERED ||
    (open && !!order.shippedAt);
  if (!inTransit) return null;
  if (!(await billsAtShipment(featureConfig, tenantId, order))) return null;
  if (open) {
    // shipped, then open again: unmarked (cancellable) or reopened after delivery (with the carrier)
    const last = lastShipState && order.id ? await lastShipState(order.id) : null;
    if (lastShipState && last !== SHIP_STATE_REOPENED) return null;
  }
  return "WITH_CARRIER";
}

/** The coded 409 for a blocked cancel / delete (see `carrierCancelBlockedReason`). */
export function throwIfWithCarrier(reason: CancelBlockedReason | null): void {
  if (!reason) return;
  throw new ConflictException({
    code: API_ERROR_CODES.ORDER_WITH_CARRIER_NO_CANCEL,
    message: "This order is already with the carrier. Use a return instead of cancelling.",
  });
}
