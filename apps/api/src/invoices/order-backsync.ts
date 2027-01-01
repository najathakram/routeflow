import type { Logger } from "@nestjs/common"; // discount-source: exempt (order back-sync figures come from the invoice rows; reads no mode)
import { InvoiceStatus } from "@prisma/client";
import { copyCategoryTaxSnapshot, roundMoney } from "@routeflow/pricing";
import type { FeatureConfigService } from "../billing/feature-config.service";
import { lockOrderRow } from "../credit-notes/credit-note-locks";
import { asLeft, keepCounts } from "../orders/kept-counts";
import { linePositionAllocator } from "../orders/line-position";
import { QTY_EPSILON } from "../orders/merge-idempotency";
import { pricedAtOf } from "../orders/priced-at";
import { syncOrderLineCompositions } from "../orders/order-composition";
import type { PrismaService } from "../prisma/prisma.service";
import { settleBackSyncStock } from "./backsync-stock-settle";
import { deliveredBasisByLine } from "./delivered-basis-by-line";
import {
  bumpRevisionIfSaleMoved,
  checkOrderCoverage,
  finalizeOrderRecompute,
  withOrderRecomputeLock,
} from "./finalize-order-recompute";
import { relinkExactPairs, stampBacksyncLink } from "./invoice-line-relink";
import { isInvoiceLed } from "./invoice-led";
import type { LineDiscounts } from "./line-discount-share";
import { keepsDiscount, LINE_DISCOUNT_INCLUDE, orderLineDiscount } from "../orders/line-discounts";
import { aggregateInvoiceLines, isWholeSaleRestatement } from "./order-backsync-aggregate";
import {
  movedPriceLabel,
  orderLineShape,
  orderLineUnchanged,
  putBackRaise,
  repriceShortLine,
  SALE_NEUTRAL_COLUMNS,
} from "./order-backsync-lines";
import { logSkippedMatches } from "./order-item-provenance";

/**
 * R-1711 PR-1: the invoice -> order back-sync, moved here verbatim from InvoicesService (no behaviour change).
 * The only edits to the body are `this.prisma`, `this.logger` and `this.featureConfig` becoming `host.*`, and the
 * advisory-lock re-entry calling this function instead of the method. InvoicesService keeps a thin delegate with the
 * same name and signature, so every caller is unchanged.
 */
export interface OrderBacksyncHost {
  prisma: PrismaService;
  logger: Logger;
  featureConfig?: FeatureConfigService;
}

/**
 * BACKWARD SYNC (inverse of reconcileOrderDraftInvoice): rebuild a linked
 * order's line items + totals from the SUM of ALL its non-void invoices, so
 * editing an invoice keeps the order in step with what was actually billed.
 *
 * Aggregates billed qty + subtotal per SOURCE ORDER LINE (via the invoice item's `orderItemId`
 * provenance; falls back to productId for legacy invoice rows), copies the billed subtotal
 * verbatim, and PRESERVES each order line's stored box/piece denomination + unitsPerBox
 * snapshot — it never re-splits against the live product (which used to turn selling-unit
 * lines into phantom box splits). Cancels order lines no invoice bills; preserves the order's
 * effective tax rate. No-op when the order has no surviving (non-void) invoices.
 */
export async function recomputeOrderFromInvoices(
  host: OrderBacksyncHost,
  orderId: string,
  tx?: any,
  actorId?: string | null,
  lines?: LineDiscounts,
) {
  // SA-093 (#1185 round 5, item B) -- see withOrderRecomputeLock's own doc for the deadlock analysis.
  if (!tx) {
    return withOrderRecomputeLock(host.prisma, orderId, (innerTx) =>
      recomputeOrderFromInvoices(host, orderId, innerTx, actorId, lines),
    );
  }
  const db = tx;
  await lockOrderRow(db, host.prisma.getTenantId(), orderId); // row 372 MF2: serialize with edits' revisions
  const order = await db.order.findUnique({
    where: { id: orderId },
    include: { lineItems: { include: LINE_DISCOUNT_INCLUDE } },
  });
  if (!order) return null;

  const invoices = await db.invoice.findMany({
    // discount-source: exempt (back-sync reads no mode)
    where: { orderId, status: { not: InvoiceStatus.VOID } },
    include: { items: true },
  });
  if (invoices.length === 0) return null;

  const tenantId = host.prisma.getTenantId();
  let deliveredBasis = await deliveredBasisByLine(db, orderId); // SA-093a rd6
  const held = (order.lineItems as any[]).map((li) => ({ ...li })); // what stock holds, before any line is rewritten
  const [came, stored] = [deliveredBasis, order.lineItems];
  order.lineItems = await asLeft(db, order, order.lineItems, came, true); // W-2900: the order as its invoice left it
  if (came.raisedFrom) deliveredBasis = await deliveredBasisByLine(db, orderId);
  // SA-093 / row 373: which order line each invoice line bills (ONE helper, order-backsync-aggregate.ts).
  const { existingById, ambiguousLineIds, byTarget, freeformSkipped } = aggregateInvoiceLines(
    order.lineItems as any[],
    invoices as any[],
  );

  // B667: coverage decided BEFORE any line is rewritten — see checkOrderCoverage's doc.
  // B1659 R1: the sale's one live invoice, billed whole, restated: the order follows it (decided before any counter moves).
  const coverage = isWholeSaleRestatement(order.lineItems as any[], invoices as any[])
    ? ({ fullyCovered: true } as const)
    : await checkOrderCoverage({
        db,
        orderId,
        order,
        byTarget,
        invoices,
        deliveredBasis,
        ambiguousLineIds,
      });
  logSkippedMatches(host.logger, orderId, freeformSkipped, coverage);
  const touched = { lines: false }; // row 372 MF2: any order line sale field written below
  const backSyncSlots = linePositionAllocator(db, orderId); // W-1187: slots for lines this sync creates
  const partly = !coverage.fullyCovered;
  const led = await isInvoiceLed(host.featureConfig, tenantId);
  let follows = true;
  if (!coverage.fullyCovered) {
    await relinkExactPairs(db, orderId); // B1659 B-5: only an exact pair with an existing line; never a create here
    // W-3234: where the invoice leads, the next order save rebuilds the invoices from the order, so what was typed beside a
    // line billed short must be on it. A line two order lines could mean: nothing is guessed, as today.
    follows = coverage.skippedAmbiguousLineIds.length === 0 && led;
    // W-3647: a discount typed on a part bill moved its order line; there only the order's totals follow
    if (!follows && !lines?.typed) {
      const { totals } = coverage;
      const now = { ...order, invoices, shippingFee: totals.shippingFee };
      const back = await keepCounts(db, now, held, came, true);
      touched.lines = !!back && back.total !== totals.total;
      await bumpRevisionIfSaleMoved(db, tenantId, order, totals, touched);
      return { ...totals, ...back };
    }
  }

  let subtotal = 0;
  let categoryTaxSum = 0;
  for (const [key, agg] of follows ? byTarget : []) {
    const existing = agg.line;
    if (partly && existing && (await putBackRaise(db, agg, deliveredBasis))) touched.lines = true;
    if (partly && existing && agg.qty < Number(existing.qty) - QTY_EPSILON) {
      // billed short on purpose: the order keeps its quantity and takes a new price; its money is summed below
      if (await repriceShortLine(db, order.customerId, agg, invoices)) touched.lines = true;
      continue;
    }
    const lineSubtotal = roundMoney(agg.subtotal);
    const lineCategoryTax = roundMoney(agg.categoryTax);
    // BUY_N_GET_M: mirror the BILLED free units back too, so the order line's
    // snapshot can never contradict the subtotal it just took from the invoice.
    const lineFreeUnits = Math.max(0, Math.trunc(agg.freeUnits) || 0);
    subtotal += lineSubtotal;
    categoryTaxSum += lineCategoryTax;
    const shape = orderLineShape(existing, agg);
    // W-3647: a line keeps what its one bill of all of it records
    const keeps = !existing || keepsDiscount({ ...existing, qty: shape.qty });
    const lineDiscount = keeps ? agg.lineDiscount : null;
    if (existing) {
      // An order line that would be rewritten to exactly what it holds is not written at all.
      if (
        !orderLineUnchanged(existing, shape, agg) ||
        lineDiscount !==
          (lineDiscount == null ? (existing.lineDiscount ?? null) : orderLineDiscount(existing))
      ) {
        // invoicedQty / levy-only normalisation is bookkeeping, not a change to the sale (row 372 MF2)
        if (!orderLineUnchanged(existing, shape, agg, SALE_NEUTRAL_COLUMNS)) touched.lines = true;
        await db.orderItem.update({
          where: { id: existing.id },
          data: {
            qty: shape.qty,
            boxes: shape.boxes,
            pieces: shape.pieces,
            unitsPerBox: shape.unitsPerBox,
            ...(shape.unitLabel !== undefined ? { unitLabel: shape.unitLabel } : {}),
            unitPrice: agg.unitPrice,
            ...movedPriceLabel(existing, agg, invoices),
            subtotal: lineSubtotal,
            lineDiscount,
            // RF-4: mirror the billed category tax back onto the order line.
            categoryTaxAmount: lineCategoryTax,
            promoFreeUnits: lineFreeUnits > 0 ? lineFreeUnits : null,
            invoicedQty: shape.qty,
            status: "PENDING",
          },
        });
      }
      await stampBacksyncLink(db, agg, existing.id); // B1659 B-3
      existingById.delete(existing.id);
    } else {
      touched.lines = true;
      const made = await db.orderItem.create({
        data: {
          orderId,
          productId: agg.productId,
          qty: shape.qty,
          boxes: shape.boxes,
          pieces: shape.pieces,
          unitsPerBox: shape.unitsPerBox,
          ...(shape.unitLabel !== undefined ? { unitLabel: shape.unitLabel } : {}),
          unitPrice: agg.unitPrice,
          pricedAt: pricedAtOf(agg.sample ?? {}),
          subtotal: lineSubtotal,
          lineDiscount,
          // RF-4: mirror the billed category tax back onto the new order line.
          categoryTaxAmount: lineCategoryTax,
          // B297 row 373: ...and the category, subcategory and rate trio it was billed under: the source
          // (invoice) line's own snapshot, never the live product (every order <-> invoice copier carries it).
          trackedCategoryId: agg.sample?.trackedCategoryId ?? null,
          trackedSubcategoryId: agg.sample?.trackedSubcategoryId ?? null,
          ...copyCategoryTaxSnapshot(agg.sample ?? {}),
          promoFreeUnits: lineFreeUnits > 0 ? lineFreeUnits : null,
          // SA ruling (#3418): an invoice edit is a staff-initiated system path, so its new order line is STAFF.
          authorChannel: "STAFF",
          // W-1187: an order line made by an invoice edit goes last (the allocator fills a legacy order's holes first)
          position: await backSyncSlots.next(),
          invoicedQty: shape.qty,
          status: "PENDING",
          restrictionOverrideReason: agg.sample?.restrictionOverrideReason ?? null, // row 510: carried back
          restrictionOverrideBy: agg.sample?.restrictionOverrideBy ?? null,
          restrictionOverrideAt: agg.sample?.restrictionOverrideAt ?? null,
          restrictionOverrideRuleIds: agg.sample?.restrictionOverrideRuleIds ?? [],
          ...(tenantId ? { tenantId } : {}),
        },
      });
      await stampBacksyncLink(db, agg, made.id); // B1659 B-2
    }
  }

  // a line billed short, or not at all, stays on the order at its own money
  for (const li of partly ? [...existingById.values()] : []) {
    if (li.status === "CANCELLED") continue;
    subtotal += Number(li.subtotal);
    categoryTaxSum += Number(li.categoryTaxAmount ?? 0);
  }
  if (follows) await syncOrderLineCompositions(db, orderId, tenantId, host.featureConfig);
  // B667: cancelling an orphan and rewriting the order's totals — coverage was already
  // confirmed above, before this loop ran.
  const totals = await finalizeOrderRecompute({
    db,
    orderId,
    order,
    deliveredBasis,
    unbilled: partly ? new Map() : existingById,
    ...(partly ? { discount: Number(order.discountAmount ?? 0) } : {}), // its invoices carry only their share
    subtotal,
    categoryTaxSum,
    invoices,
    touched,
  });
  const { shippingFee } = totals;
  const back = await keepCounts(db, { ...order, invoices, shippingFee }, held, came); // W-2900: before the stock is settled
  if (back) await syncOrderLineCompositions(db, orderId, tenantId, host.featureConfig);
  else if (order.lineItems !== stored) touched.lines = true;
  const deps = { logger: host.logger, tenantId }; // B1530: the rewrite settles stock like an order edit
  if (touched.lines) await settleBackSyncStock(db, deps, order, held, actorId, { partly, led });
  // Row 372 MF2: an invoice edit that rewrote the order's lines moves its revision (an open editor is stale).
  // W-3234: beside a short line a page opened before it still saves, as today; W-3647: a typed discount is already on its line
  touched.lines = !partly && (touched.lines || !!lines?.typed);
  await bumpRevisionIfSaleMoved(db, tenantId, order, totals, touched);
  return { ...totals, ...back };
}
