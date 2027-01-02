import { remainingCapacity, roundMoney } from "@routeflow/pricing";
import { NOT_REVERSED_ADVANCE_WHERE } from "../customers/advance-balance-write";
import {
  advanceRemaining,
  creditNoteRemaining,
  filterAvailableAdvances,
} from "../customers/available-credit";
import { hasOpenReviewBlock } from "../orders/offline/order-review-gate";
import type { VoidSaleRecord } from "./correction/void-sale-record";

/** What a Void sale took off its invoice, per credit memo or customer credit (a payment as the credit made of it). */
export function takenByVoid(record: VoidSaleRecord | undefined): Record<string, number> {
  const taken: Record<string, number> = {};
  for (const p of record?.payments ?? []) {
    const id = p.creditId ?? p.creditNoteId ?? p.advancePaymentId;
    if (id) taken[id] = roundMoney((taken[id] ?? 0) + p.amount);
  }
  return taken;
}

/**
 * W-3626 1b: what goes back on this draft at its Send, memos first. Only on the draft that the Unvoid of a voided sale made:
 * that Unvoid's own row says what the void took. Each credit at most that, what is free of it now, and what the draft still
 * asks for. One that a person moved on this draft, chose on an order, unticked or kept out since is theirs: nothing of it.
 */
export async function voidedMoneyOf(tx: any, invoiceId: string) {
  const unvoid = await tx.auditLog.findFirst({
    where: {
      entityType: "invoice",
      entityId: invoiceId,
      action: { in: ["invoice.unvoided", "invoice.reverted-to-draft", "invoice.reopened"] },
    },
    orderBy: { createdAt: "desc" },
  });
  const taken: Record<string, number> = unvoid?.meta?.extra?.taken ?? {};
  if (Object.keys(taken).length === 0) return [];
  const inv = await tx.invoice.findUnique({
    where: { id: invoiceId },
    include: { payments: true },
  });
  if (inv.orderId && (await hasOpenReviewBlock(tx, inv.orderId))) return []; // a price to review: no money moves yet
  const moved: Array<{ entityId: string }> = await tx.auditLog.findMany({
    where: {
      entityType: { in: ["CreditNote", "advance"] },
      entityId: { in: Object.keys(taken) },
      action: { not: "credit-note.reopened" }, // the Unvoid's own
      createdAt: { gt: unvoid.createdAt },
      meta: { path: ["refs"], array_contains: [{ type: "Invoice", id: invoiceId }] },
    },
  });
  const id = { in: Object.keys(taken).filter((c) => !moved.some((r) => r.entityId === c)) };
  const mine = { id, customerId: inv.customerId };
  const memos: any[] = await tx.creditNote.findMany({
    where: {
      ...mine,
      autoApplyExcluded: false,
      orderLinks: { none: {} },
      applyBlocks: { none: { invoiceId } },
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const advances: any[] = await tx.advancePayment.findMany({
    where: { ...mine, ...NOT_REVERSED_ADVANCE_WHERE },
    orderBy: [{ receivedAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
  });
  let room = remainingCapacity(Number(inv.total), inv.payments);
  return [
    ...memos.map((memo) => ({ id: memo.id, memo, free: creditNoteRemaining(memo, new Date()) })),
    ...(await filterAvailableAdvances(tx, advances)).map((a) => ({
      id: a.id,
      memo: null,
      free: advanceRemaining(a),
    })),
  ].flatMap(({ id, memo, free }) => {
    const balance = roundMoney(Math.min(taken[id], free, room));
    if (!(balance >= 0.01)) return [];
    room = roundMoney(room - balance);
    return [{ id: id as string, memo, balance }];
  });
}
