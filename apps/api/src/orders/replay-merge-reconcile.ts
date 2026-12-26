import { ConflictException, ForbiddenException, Logger } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import * as carrierGuard from "./order-carrier-guard";
import { holdsLiveDeliveredLine } from "./delivered-line-lock";
import { IDEMPOTENCY_REPLAY_NEEDS_RECONCILE, shouldSkipInPlaceResync } from "./merge-idempotency";
import type { AppliedCreditNoteDto } from "./dto/create-order.dto";
import { orderInvoiceReach } from "../invoices/invoice-order-match";

const needsReconcile = (orderId: string) =>
  new ConflictException({
    code: IDEMPOTENCY_REPLAY_NEEDS_RECONCILE,
    orderId,
    message:
      "This order was already submitted and later dispatched; open it to reconcile its invoice",
  });

/**
 * B215: re-run the convergent tail above for a merge that was REPLAYED rather than folded.
 *
 * The replay key now commits inside the fold's own transaction, so a retry that arrives after
 * the fold committed but before (or during) the tail is answered by the replay lookup and
 * returns immediately — leaving the order's linked invoice and applied credits permanently
 * unreconciled unless the replay re-runs this. Invariant: the fold runs AT MOST ONCE per key;
 * this reconcile is idempotent and may run on every replay. Called by the controller's merge
 * branch on its `replayed: true` path, still inside the customer advisory lock.
 *
 * Tenant guard mirrors `findOrderIdByIdempotencyKey`: `forTenant()` hands back the UNSCOPED
 * client for a session with no tenant, so refuse before any read.
 *
 * B215/R2 (round 2): a POST-DELIVERY replay either reconciles or REFUSES LOUDLY — it never
 * silently skips the invoice work (the previous unconditional `skipInPlaceResync: true` left a
 * dispatched order's finalized invoice permanently out of step with the merged lines). The
 * partial-billing rule is re-evaluated over the CURRENT lines with the fold's own predicate
 * (`shouldSkipInPlaceResync`); only the case where those rows genuinely cannot carry the answer
 * throws 409 `IDEMPOTENCY_REPLAY_NEEDS_RECONCILE`.
 */

/**
 * `OrdersService.replayMergeReconcile`'s body, lifted VERBATIM (the service sits at its size ratchet and S19 must grow it).
 * `deps` carries the four things it reached through `this`; the service keeps a same-signature delegator.
 */
export async function replayMergeReconcile(
  deps: {
    prisma: any;
    featureConfig?: Parameters<typeof carrierGuard.carrierEditGuard>[0]["featureConfig"];
    logger: Logger;
    reconcile: (
      orderId: string,
      customerId: string,
      appliedCreditNotes: AppliedCreditNoteDto[] | undefined,
      opts: { postDeliveryEdit: boolean; skipInPlaceResync: boolean },
    ) => Promise<unknown>;
  },
  orderId: string,
  customerId: string,
  appliedCreditNotes: AppliedCreditNoteDto[] | undefined,
): Promise<void> {
  if (!deps.prisma.getTenantId()) {
    deps.logger.warn(`replay reconcile refused: no tenant scope order=${orderId}`);
    throw new ForbiddenException("Replay reconcile requires a tenant-scoped session");
  }
  // Customer-scoped, so a replay can never reconcile another customer's order.
  const order = await deps.prisma.forTenant().order.findFirst({
    where: { id: orderId, customerId },
    select: {
      status: true,
      ...{ id: true, tenantId: true, fulfillPath: true, shippedAt: true }, // #3219 S4: carrier routing
      lineItems: {
        select: { id: true, qty: true, invoicedQty: true, deliveredQty: true, status: true },
      },
    },
  });
  if (!order) {
    deps.logger.warn(`replay reconcile skipped: order not found order=${orderId}`);
    return;
  }
  // Routed by the SAME rule as the fold (`resyncsInPlace`, order-carrier-guard.ts), on the order's
  // CURRENT state. That matches the fold's routing unless the state moved in between (a ship /
  // unmark after the fold committed changes `withCarrier`); then the current state decides.
  const carrierNow = await carrierGuard.carrierEditGuard(deps, order); // #3219 S4: as the fold routed
  // SA-1506 PR-1a (B4): the same third input the fold read (a held live delivered line routes in place); SA-1149 keeps
  // such orders out of merges, so for a merge replay it only matters when the status already routes in place.
  const postDeliveryEdit = carrierGuard.resyncsInPlace(
    order.status,
    carrierNow,
    holdsLiveDeliveredLine(order.lineItems),
  );
  let skipInPlaceResync = false;
  if (postDeliveryEdit) {
    // Same BILLABLE filter the predicate itself applies (`shouldSkipInPlaceResync`,
    // merge-idempotency.ts): a zero-qty row cannot carry the partial-billing answer, so it must
    // not make this gate read as "invoiced" either — otherwise the two disagree on exactly the
    // rows that decide the branch.
    const lines = (order.lineItems ?? []).filter((li) => Number(li.qty ?? 0) > 0.001);
    const anyInvoiced = lines.some((li) => Number(li.invoicedQty ?? 0) > 0.001);
    if (anyInvoiced) {
      // The cumulative `invoicedQty` survived on these rows (an incremental edit, or a
      // re-stamp by a later invoice sync), so the fold's own predicate answers over the
      // current lines: resync when the order is wholly invoiced, skip when partially.
      skipInPlaceResync = shouldSkipInPlaceResync(lines);
      // B1659: the fold's judge refuses an edit its invoices cannot follow; a replay asks the same rule (current rows).
      const at = await orderInvoiceReach(deps.prisma.forTenant(), orderId, lines);
      if (at.reach === "OUT_OF_STEP") {
        deps.logger.warn(
          `replay reconcile refused: invoices out of step order=${orderId} (${at.reason})`,
        );
        throw needsReconcile(orderId);
      }
    } else {
      // Nothing shows as invoiced. Two indistinguishable states produce that:
      //   (a) the order genuinely has nothing billed — then `resyncOrderInvoicesForEdit` is a
      //       provable no-op (it returns null when the order has no non-VOID invoice), and the
      //       fold's guard would also have been false, so routing the resync is faithful; or
      //   (b) the replace-all fold RESET `invoicedQty` to 0 on every recreated row, erasing the
      //       pre-edit cumulative billing the guard reads — in which case partial vs wholly
      //       invoiced is unknowable from current state, and BOTH branches are unsafe (a resync
      //       could expand an already-issued invoice to units it never billed; a skip leaves the
      //       finalized invoice out of step with the merge forever).
      // A surviving non-VOID invoice is what separates them: (a) has none.
      const invoiceCount = await deps.prisma
        .forTenant()
        .invoice.count({ where: { orderId, status: { not: InvoiceStatus.VOID } } });
      if (invoiceCount > 0) {
        deps.logger.warn(
          `replay reconcile cannot reproduce the partial-billing guard: refusing ` +
            `tenant=${deps.prisma.getTenantId()} customer=${customerId} order=${orderId} ` +
            `status=${order.status} invoices=${invoiceCount}`,
        );
        throw needsReconcile(orderId);
      }
    }
  }
  await deps.reconcile(orderId, customerId, appliedCreditNotes, {
    postDeliveryEdit,
    skipInPlaceResync,
  });
}
