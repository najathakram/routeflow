import { Prisma } from "@prisma/client";
import { billableDeliveredQty, prorateLineSubtotal } from "@routeflow/pricing";
import type { TxOrClient } from "../prisma/prisma.service";
import { DELIVERY_EVIDENCE_TYPES } from "./delivery-evidence";

/**
 * SA-093a/SA-113b (rounds 6-7, #1185): the delivered basis for coverage/billing is
 * EVIDENCE-keyed — real `DeliveryMutation` rows — never `order.status` and never
 * `OrderItem.deliveredQty`.
 *
 * Why: on master, `DeliveryMutation` rows are written by THREE independent sites
 * (`routes.service.ts`'s `completeStop` and `completeWithPayment`, `orders.service.ts`'s
 * at-door change-request approval), but the `deliveredQty` COLUMN is written by
 * `completeWithPayment` alone. `changeStatus` ("mark delivered" from the office), the van
 * sale, and `completeStop` can all set `order.status = "DELIVERED"` without ever stamping
 * `deliveredQty` or writing a single mutation row. Keying coverage on `order.status ===
 * "DELIVERED"` (round 5's rule) therefore read every line on those orders as billable 0 and
 * `finalizeOrderRecompute` cancelled all of them — a $100 order silently going to $0
 * (independent Opus 5.5 re-read, finding 1, verified on master by the fleet lead).
 *
 * SA-113b, the EVIDENCE definition (shared with the at-door payment reconcile, SA-113a): a row
 * is evidence iff `quantityDelivered != null` AND its type is DELIVERED/PARTIAL/SUBSTITUTED
 * (delivered = quantityDelivered) or REFUSED (delivered = 0, the row's own quantityDelivered
 * value is never read once it qualifies). `completeStop`/`completeWithPayment` always set
 * `quantityDelivered`; `orders.service.ts`'s at-door change-request approval NEVER does, even
 * for its REFUSED-typed REMOVE_ITEM rows — its `qty` field is a SIGNED CHANGE-REQUEST DELTA
 * (split.qty − src.qty for a cut, an added line's own qty, −src.qty for a removal), not an
 * absolute delivered amount. ADD_ON rows and any row with a null `quantityDelivered` are
 * order-change provenance, not delivery evidence, and are IGNORED entirely (round 7, #1185,
 * independent Opus 5.5 full re-read of round 6, finding 1, HIGH/money): treating a change-
 * request row as evidence let a door cut from 10 to 7 write basis −3 (finalizeOrderRecompute
 * then cancelled a never-billed line — B667's own failure reintroduced) and a door raise from
 * 10 to 12 write basis 2 (a partial invoice of 4 read as fully covered, dropping 8 units). A
 * line touched only by change-request rows is simply a line with no evidence row of its own —
 * the next rule already covers it correctly.
 *
 * The rule, precisely:
 *  - A line's billable qty = min(qty, its own Σ evidence). A line with NO evidence row of its
 *    own keeps `qty` unconstrained (round 4's rule) — evidence elsewhere on the order, or a
 *    non-evidence row for this line, says nothing about a delivery never touched.
 *  - An order with NO evidence rows AT ALL behaves as undelivered, regardless of its status —
 *    `order.status` is read for nothing here, and neither is a change-request-only history.
 *  - `OrderItem.deliveredQty` is NEVER read for coverage. It may still be written (legacy,
 *    `completeWithPayment`) but this module never consults it.
 *
 * ONE core, never two derivations: `checkOrderCoverage`, `finalizeOrderRecompute` AND (once
 * B760/B785 resume) the invoice "remaining to bill" calculations and the at-door payment
 * reconcile all call `billableQtyFromBasis` against the SAME `DeliveredBasis` a caller computes
 * once via `deliveredBasisByLine`.
 */
export interface DeliveredBasis {
  /** True iff the order has at least one QUALIFYING DeliveryMutation row (see below), any line. */
  hasMutations: boolean;
  /** orderItemId -> Σ delivered qty from that line's own qualifying rows (REFUSED contributes 0). */
  byLineId: Map<string, number>;
  /** orderItemId -> its count before it was raised on an invoice after delivery (W-3234 S1), from the marker rows below. */
  raisedFrom?: Map<string, number>;
}

/**
 * W-3234 S1: a line of a delivered order raised on its invoice. The row keeps the count BEFORE the raise in `qty` and no
 * `quantityDelivered`, so it is never delivery evidence: the raised part is billed and booked, and put back it is gone again.
 */
export const RAISED_ON_INVOICE_NOTE = "RAISED_ON_INVOICE";
/** Every row but those markers (a NULL note is never equal to anything in SQL, so it is named). */
export const NOT_RAISED_MARKER = {
  OR: [{ note: null }, { note: { not: RAISED_ON_INVOICE_NOTE } }],
};

/**
 * SA-131a/B785: the evidence-type list is shared with the at-door reconcile
 * (delivery-evidence.ts) — one evidence definition, not two.
 *
 * SA-113b: an evidence row needs BOTH a qualifying type AND a non-null `quantityDelivered` --
 * the close paths (completeStop/completeWithPayment) always set it; the at-door change-request
 * path never does, even for its REFUSED-typed REMOVE_ITEM rows (qty carries the signed delta,
 * not a delivered amount). A REFUSED row's own quantityDelivered value is never read (delivered
 * is always forced to 0 for it) -- its non-null PRESENCE is only the qualification signal.
 */
export function isEvidenceRow(m: { type: string; quantityDelivered: unknown }): boolean {
  return (
    m.quantityDelivered != null && (DELIVERY_EVIDENCE_TYPES as readonly string[]).includes(m.type)
  );
}

/**
 * SA-1506 A2 (NEW-M1): the ONE test of who wrote an evidence row. A row is "route" when it is evidence and a stop or a
 * driver wrote it (`routeRunStopId != null || driverId != null`); every other row is "office". Callers filter
 * `isEvidenceRow` first. No other file tests those two columns on a DeliveryMutation (structure pin:
 * `evidence-origin.pin.spec.ts`).
 */
export function evidenceOrigin(m: {
  type: string;
  quantityDelivered: unknown;
  routeRunStopId?: string | null;
  driverId?: string | null;
}): "office" | "route" {
  return isEvidenceRow(m) && writtenOnRoute(m) ? "route" : "office";
}

/**
 * SA-1546 (be): a different question from `evidenceOrigin`: did a stop or a driver write this row, whatever its type and
 * whether or not it carries a delivered quantity? The at-door change-request merge writes ADD_ON / REFUSED rows with a
 * stop or driver set and no `quantityDelivered`; an order a driver changed at the door is a route order, so the route
 * lock reads this over every row of the order (no new query). The ONLY other place the two columns are tested.
 */
export function writtenOnRoute(m: {
  routeRunStopId?: string | null;
  driverId?: string | null;
}): boolean {
  return m.routeRunStopId != null || m.driverId != null;
}

export async function deliveredBasisByLine(
  db: TxOrClient,
  orderId: string | { in: string[] },
): Promise<DeliveredBasis> {
  const mutations = await db.deliveryMutation.findMany({
    where: { orderId },
    select: { orderItemId: true, type: true, quantityDelivered: true, note: true, qty: true },
  });
  return basisFromRows(mutations);
}

/** The pure fold of `deliveredBasisByLine`: callers that already read the order's evidence rows fold them, no second query. */
export function basisFromRows(
  mutations: ReadonlyArray<{
    orderItemId: string | null;
    type: string;
    quantityDelivered: unknown;
    note?: string | null;
    qty?: unknown;
  }>,
): DeliveredBasis {
  const qualifying = mutations.filter(isEvidenceRow);
  const byLineId = new Map<string, number>();
  for (const m of qualifying) {
    if (!m.orderItemId) continue; // a free-text/no-line mutation attributes to nothing
    const delta = m.type === "REFUSED" ? 0 : Number(m.quantityDelivered);
    byLineId.set(m.orderItemId, (byLineId.get(m.orderItemId) ?? 0) + delta);
  }
  const raised = mutations.filter((m) => m.note === RAISED_ON_INVOICE_NOTE && m.orderItemId);
  return {
    hasMutations: qualifying.length > 0,
    byLineId,
    ...(raised.length
      ? {
          raisedFrom: new Map(
            raised.map(({ orderItemId: id, qty }) => [
              id as string,
              Math.max(Number(qty), byLineId.get(id as string) ?? 0), // delivered again since: that stands
            ]),
          ),
        }
      : {}),
  };
}

/**
 * B1458 (W-1447, SA-1531 M-3): the pieces of a line that were never billed, `qty - billable`, never below 0. A line with no
 * evidence row of its own bills in full (billable = qty), so it has none. The returns receive freezes a truck return's share
 * of it on `ReturnItem.neverBilledQty`.
 */
export function neverBilledQtyFromBasis(
  li: { id: string; qty: unknown },
  basis: DeliveredBasis,
): number {
  return Math.max(0, Number(li.qty ?? 0) - billableQtyFromBasis(li, basis));
}

export function billableQtyFromBasis(
  li: { id: string; qty: unknown },
  basis: DeliveredBasis,
): number {
  const qty = Number(li.qty ?? 0);
  if (!basis.hasMutations) return qty;
  const delivered = basis.byLineId.get(li.id);
  if (delivered === undefined) return qty;
  const raised = Math.max(0, qty - (basis.raisedFrom?.get(li.id) ?? Infinity)); // W-2783: raised after delivery, it left too
  return Math.min(qty, delivered + raised);
}

const QTY_EPSILON = 0.001; // not imported from merge-idempotency: that import loads ReturnsService before its ledger service
type RaisedLine = { id: string; qty: unknown; invoicedQty?: unknown };

/** W-2900: the money of what came of a line, as its invoice bills it: the order keeps the count and money of what is left. */
export function deliveredSubtotal(line: {
  id: string;
  qty: unknown;
  subtotal: unknown;
  promoFreeUnits?: number | null;
  boxes?: number | null;
  unitsPerBox?: number | null;
  deliveryMutations: Parameters<typeof basisFromRows>[0];
}): number {
  const came = billableQtyFromBasis(line, basisFromRows(line.deliveryMutations));
  const pack = line.boxes != null ? Number(line.unitsPerBox ?? 0) : 1;
  const free = Number(line.promoFreeUnits ?? 0);
  return prorateLineSubtotal(Number(line.subtotal), came, Number(line.qty), free, pack);
}

/** W-2900: the live lines a visit brought less of than was ordered, whatever the order's status. The rest can still come. */
export function linesLeftShort(
  lines: ReadonlyArray<{ id: string; qty: unknown; status?: unknown }>,
  basis: DeliveredBasis,
): Set<string> {
  const short = lines.filter(
    (li) => li.status !== "CANCELLED" && neverBilledQtyFromBasis(li, basis) > QTY_EPSILON,
  );
  return new Set(short.map((li) => li.id));
}

/** W-2783: the count before a raise, once the line was billed whole; undefined until then: nothing to take back. */
export function billedRaiseFrom(li: RaisedLine, basis: DeliveredBasis): number | undefined {
  const from = basis.raisedFrom?.get(li.id);
  const whole = Number(li.invoicedQty ?? 0) >= Number(li.qty) - QTY_EPSILON;
  return whole ? from : undefined;
}

/** W-3234 S1: `billableQtyFromBasis`, but a count raised, billed and put back is covered at the count before the raise. */
export function coverableQtyFromBasis(li: RaisedLine, basis: DeliveredBasis): number {
  const from = billedRaiseFrom(li, basis);
  if (from === undefined) return billableQtyFromBasis(li, basis);
  return Math.min(Number(li.qty ?? 0), basis.byLineId.get(li.id) ?? Infinity, from);
}

/**
 * SA-345/345a: the "delivered" READER — what a line has actually been delivered, used by the
 * delivered-basis invoice rebuilds (reconcileOrderDraftInvoice, rebuildSiblingDrafts and, through
 * it, the deposit-mirror rebuild) and, via `deliveredSoFarForLine`, by the stepper's remaining.
 * SAME `DeliveredBasis` object as `billableQtyFromBasis`, a different question: coverage asks
 * "what may still be billed" (no rows ⇒ the full qty, SA-093a); this asks "what was delivered"
 * (no rows ⇒ nothing is assumed beyond the legacy column).
 *
 * PER LINE: a line WITH its own qualifying rows takes Σrows (rows beat a stale SET column,
 * SA-113a); a line with NO own row takes `deliveredQty ?? 0` — master's rule, never the full qty
 * and never 0 just because it is unseen. Orders delivered before evidence rows existed (or whose
 * rows a pre-B803 reopen deleted) carry the column as their ONLY evidence. The order-level "no
 * rows at all" case is unreachable from today's close (a reconciled order always got a row in the
 * same tx, routes.service.ts completeWithPayment) but is exactly a legacy order, and falls out of
 * the same per-line rule. Capped at qty so a stale column can never bill units nobody ordered.
 */
export function deliveredQtyFromBasis(
  li: { id: string; qty: unknown; deliveredQty?: unknown },
  basis: DeliveredBasis,
): number {
  const own = basis.byLineId.get(li.id);
  const left = own !== undefined ? own : (li.deliveredQty as number);
  const from = basis.raisedFrom?.get(li.id); // what the invoice added after delivery left too
  return billableDeliveredQty(
    li.qty as number,
    from === undefined ? left : Number(left ?? 0) + Math.max(0, Number(li.qty) - from),
  );
}
