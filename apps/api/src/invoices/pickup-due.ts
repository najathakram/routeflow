import { confirmedRemaining, roundMoney } from "@routeflow/pricing";
import { invoicesNeedReview } from "./invoice-partition";
import { reconcileSplitOrderDrafts, type SplitReconcileDeps } from "./split-draft-reconcile";

/** I-120 (SA-861 rule 3): the statuses "Complete at counter" finishes; DELIVERED is the replay. */
export const COMPLETABLE = new Set(["PENDING", "CONFIRMED", "OUT_FOR_DELIVERY"]);

/** W-2667: the order lines and products on these drafts: a hand-over writes no further invoice for them. */
export async function goodsOn(db: any, invoiceIds: string[]): Promise<Set<string>> {
  const rows = await db.invoiceItem.findMany({ where: { invoiceId: { in: invoiceIds } } });
  return new Set(rows.flatMap((r: any) => [r.orderItemId, r.productId]).filter(Boolean));
}

/**
 * W-2667: what the counter hand-over will ask for: its own steps in plan mode (the drafts' rebuild, then the invoice for
 * what is on none), less confirmed payments. `left`: `leftDrafts`. Undefined: the hand-over would refuse, or bills
 * nothing more, so the stored balances stand. Reads only.
 */
export async function pickupDueOf(
  deps: SplitReconcileDeps,
  db: any,
  orderId: string,
  left: { held: string[]; behind: string[] },
  remainder: (opts: {
    handOver: true;
    planOnly: true;
    skip: ReadonlySet<string>;
  }) => Promise<Array<{ total: unknown }>>,
): Promise<number | undefined> {
  const stale = [...left.held, ...left.behind];
  const planned = await reconcileSplitOrderDrafts(
    deps,
    orderId,
    { basis: "order", shortDraftIsPartial: !stale.length, planOnly: true },
    db,
  );
  if (!planned && (left.behind.length || (await invoicesNeedReview(db, orderId)))) return undefined;
  const totals = new Map<string, unknown>(planned?.map((p) => [p.id, p.total]));
  const held = stale.filter((id) => !totals.has(id));
  const skip = await goodsOn(db, held);
  for (const line of planned?.flatMap((p) => p.lines) ?? []) skip.add(line.orderItemId);
  const rest = await remainder({ handOver: true, planOnly: true, skip });
  const invoices = await db.invoice.findMany({
    where: { orderId, id: { notIn: held }, status: { notIn: ["VOID", "WRITTEN_OFF"] } },
    include: { payments: true },
  });
  const due = invoices.map((i: any) => confirmedRemaining(totals.get(i.id) ?? i.total, i.payments));
  return roundMoney([...due, ...rest.map((r) => Number(r.total))].reduce((a, b) => a + b, 0));
}
