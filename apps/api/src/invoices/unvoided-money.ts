import { remainingCapacity, roundMoney } from "@routeflow/pricing";
import { blockedPairs, pairKey } from "../credit-notes/apply-block";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { NOT_REVERSED_ADVANCE_WHERE } from "../customers/advance-balance-write";
import {
  advanceRemaining,
  creditNoteRemaining,
  filterAvailableAdvances,
} from "../customers/available-credit";

/** How a void takes a credit memo off an invoice: the cause on the memo's own `unapplied` row. */
const VOID_CAUSES = ["invoice-void", "order-release"];
/** And how the settle of the order's own choice moves it: its `applied` row, or the cause of its `unapplied` one. */
const SETTLES = ["credit-note.applied", "order-settle"];

/**
 * W-3998: the money the void took off this invoice, and how much of it can pay it again: memos first, then customer
 * credit, oldest first. Each at most what it paid here, what is left of it, and what the invoice still asks for. Read from
 * the credits' own history: one goes back only while the newest thing that happened between it and this invoice is the void
 * (the order's own settle aside). A memo unticked on the order stays off, one chosen lower is that. `keep`: paid now instead.
 */
export async function voidedMoneyOf(tx: any, invoiceId: string, keep = 0) {
  const inv = await tx.invoice.findUnique({
    where: { id: invoiceId },
    include: { payments: true },
  });
  const voids: any[] = await tx.auditLog.findMany({
    where: { entityType: "invoice", entityId: invoiceId, action: "invoice.voided" },
    orderBy: { createdAt: "desc" },
  });
  const cancels: any[] = await tx.auditLog.findMany({
    where: {
      entityType: "Order",
      entityId: inv.orderId ?? "",
      action: AUDIT_ACTIONS.ORDER_CANCELLED,
    },
  });
  const paidBy: any[] = cancels
    .map((r) => r.meta?.voidSale)
    .filter((v) => v?.invoice?.id === invoiceId)
    .flatMap((v) => v.payments);
  const refs: any[] = voids.flatMap((v) => v.meta?.refs ?? []);
  const made = paidBy.flatMap((p) => p.creditId ?? []); // the credits a Void sale made of the payments
  const named = [...refs.map((r) => r.id), ...paidBy.map((p) => p.creditNoteId), ...made];
  const id = { in: named.filter(Boolean) };
  const memos: any[] = await tx.creditNote.findMany({
    where: { OR: [{ id }, { customerId: inv.customerId, status: { not: "VOID" } }] },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const advances: any[] = await tx.advancePayment.findMany({
    where: { AND: [{ id }, NOT_REVERSED_ADVANCE_WHERE] },
    orderBy: [{ receivedAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  const usable = await filterAvailableAdvances(tx, advances);
  const rows: any[] = await tx.auditLog.findMany({
    where: {
      entityType: { in: ["CreditNote", "advance"] },
      entityId: { in: [...memos, ...advances].map((c) => c.id) },
      OR: [
        { action: "EXCLUDED" },
        { meta: { path: ["refs"], array_contains: [{ type: "Invoice", id: invoiceId }] } },
      ],
    },
    orderBy: { createdAt: "desc" },
  });
  // this order's choices, and those of another order that waits for its invoice: that choice is newer, so it wins
  // scan-ok: draft-payment-not-void (the order's invoices, not payments)
  const order = { status: { not: "CANCELLED" }, invoices: { none: { status: { not: "VOID" } } } };
  const chosen: any[] = await tx.orderCreditNote.findMany({
    where: {
      creditNoteId: { in: memos.map((c) => c.id) },
      OR: [{ orderId: inv.orderId ?? "" }, { order }],
    },
  });
  const choices = (c: any, here: boolean) =>
    chosen
      .filter((o) => o.creditNoteId === c.id && (o.orderId === inv.orderId) === here)
      .map((o) => Number(o.amount ?? Infinity)); // no amount: all of it
  const blocked = await blockedPairs(tx, [invoiceId]);
  const paidHere = (c: any) => {
    const isIt = (r: any) => r.id === c.id;
    const last = voids.find((v) => v.meta?.refs?.some(isIt));
    // an order edit that lowers the invoice writes the same `released` row: the void's are the last ones before its own
    // row, one for each time it names the credit
    let released = last?.meta.refs.filter(isIt).length ?? 0;
    let sum = 0;
    let settled = 0; // by the order's own choice, since the last void
    for (const { action, meta, createdAt } of rows.filter((r) => r.entityId === c.id)) {
      const { before, after, extra } = meta;
      if (action === "EXCLUDED") {
        if (!sum && c.autoApplyExcluded) return 0; // kept out by a person since the void
      } else if (action === "customer-credit.released" && released && createdAt <= last.createdAt) {
        released -= 1;
        sum += after.balance - before.balance;
      } else if (action === "credit-note.unapplied" && VOID_CAUSES.includes(extra?.cause))
        sum += before.amountUsed - after.amountUsed;
      else if (!sum && createdAt > voids[0]?.createdAt && SETTLES.includes(extra?.cause ?? action))
        settled += after.amountUsed - before.amountUsed;
      else if (action === "customer-credit.created" && made.includes(c.id))
        return sum + after.balance;
      // the void's own cut of this invoice's memo, and its return
      else if (action !== "credit-note.reopened" && extra?.cause !== "invoice-void") break;
    }
    const [now] = choices(c, true);
    const then = voids[0]?.meta?.extra?.choices?.[c.id]; // what the order had chosen when it was voided
    const lowered = now < (then === undefined ? sum : Number(then ?? Infinity));
    return roundMoney(Math.max(0, (lowered ? Math.min(sum, now) : sum) - settled));
  };

  let room = Math.max(0, remainingCapacity(Number(inv.total), inv.payments) - Math.max(0, keep));
  const money = { goesBack: 0, usedElsewhere: 0, withEarlierCustomer: 0 };
  /** What of these goes back now, `left` being what can be spent and `held` what is there at all. */
  const share = (credits: any[], left: (c: any) => number, held: (c: any) => number) =>
    credits.flatMap((c) => {
      const paid = paidHere(c);
      const free = Math.max(0, Math.min(paid, left(c)));
      if (c.customerId !== inv.customerId) {
        money.withEarlierCustomer = roundMoney(money.withEarlierCustomer + free);
        return [];
      }
      if (c.invoiceId !== invoiceId)
        money.usedElsewhere = roundMoney(
          money.usedElsewhere + Math.max(0, paid - Math.max(0, held(c))),
        );
      const balance = roundMoney(Math.min(free, room));
      if (!(balance >= 0.01)) return [];
      room = roundMoney(room - balance);
      money.goesBack = roundMoney(money.goesBack + balance);
      return [{ id: c.id as string, balance }];
    });
  return {
    memos: share(
      memos.filter((c) => !blocked.has(pairKey(c.id, invoiceId))),
      (c) => choices(c, false).reduce((l, a) => l - a, creditNoteRemaining(c, new Date())),
      (c) => Number(c.amount) - Number(c.amountUsed),
    ),
    credits: share(
      advances,
      (c) => (usable.includes(c) ? advanceRemaining(c) : 0),
      (c) => Number(c.balance),
    ),
    money,
  };
}
