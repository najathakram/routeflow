import { confirmedRemaining, roundMoney } from "@routeflow/pricing";
import { invoicesNeedReview } from "./invoice-partition";
import type { PlannedInvoice } from "./order-discount-share";
import {
  leftDrafts,
  reconcileSplitOrderDrafts,
  type SplitReconcileDeps,
} from "./split-draft-reconcile";

/** I-120 (SA-861 rule 3): the statuses "Complete at counter" finishes; DELIVERED is the replay. */
export const COMPLETABLE = new Set(["PENDING", "CONFIRMED", "OUT_FOR_DELIVERY"]);

/**
 * W-2667: what the counter hand-over will ask for: its own steps in plan mode (the drafts' rebuild, then the invoice for
 * what is on none), less confirmed payments. Undefined: the hand-over would refuse, or bills nothing more, so the stored
 * balances stand. Reads only.
 */
export async function pickupDueOf(
  deps: SplitReconcileDeps,
  db: any,
  orderId: string,
  remainder: (opts: {
    handOver: true;
    planOnly: true;
    skip: ReadonlySet<string>;
    planned?: PlannedInvoice[];
  }) => Promise<Array<{ total: unknown }>>,
): Promise<number | undefined> {
  const stale = (await leftDrafts(db, orderId)).length > 0;
  const planned = (await reconcileSplitOrderDrafts(
    deps,
    orderId,
    { basis: "order", shortDraftIsPartial: !stale, planOnly: true },
    db,
  )) as Array<PlannedInvoice & { total: number }> | null;
  if (!planned && (stale || (await invoicesNeedReview(db, orderId)))) return undefined;
  const totals = new Map<string, unknown>(planned?.map((p) => [p.id, p.total]));
  const skip = new Set<string>(planned?.flatMap((p) => p.lines).map((line) => line.orderItemId));
  const rest = await remainder({ handOver: true, planOnly: true, skip, planned: planned ?? [] });
  const invoices = await db.invoice.findMany({
    where: { orderId, status: { notIn: ["VOID", "WRITTEN_OFF"] } },
    include: { payments: true },
  });
  const due = invoices.map((i: any) => confirmedRemaining(totals.get(i.id) ?? i.total, i.payments));
  return roundMoney([...due, ...rest.map((r) => Number(r.total))].reduce((a, b) => a + b, 0));
}
