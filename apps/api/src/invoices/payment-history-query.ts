import { roundMoney } from "@routeflow/pricing";
import type { PrismaService } from "../prisma/prisma.service";
import { loadAdvanceHistory } from "../customers/advance-history";

/**
 * W-1469 H-6a: one customer's payment history, for the profile History tab (H-6b). It lists money the customer paid:
 * every cash-type payment row (a check, cash, ACH ...) and every advance, including an advance that is not spendable
 * (`available` + `unavailableReason` come from `loadAdvanceHistory`, the one rule). It reads only stored columns:
 * each amount is the stored cent value, there is no total and no group sum here. A credit-note or advance APPLICATION
 * row is not a receipt (the advance itself is listed), so those methods are left out.
 *
 * "Who": `payment.edited / voided / bounced` audit rows (payment-audit.ts) carry the actor. Creation is not audited
 * (no `payment.recorded` row yet, H-5), so a payment that was never edited has `events: []` and no recorder.
 * A support admin acting under impersonation is shown as `bySupport`, never by id.
 */
export const PAYMENT_HISTORY_LIMIT = 200;

const PAYMENT_EVENT_ACTIONS = ["payment.edited", "payment.voided", "payment.bounced"];

type Db = ReturnType<PrismaService["forTenant"]>;

export interface PaymentHistoryEvent {
  action: string;
  at: Date;
  /** The staff user, resolved to their username (null when unknown or a system/support write). */
  actor: string | null;
  bySupport: boolean;
  via: string | null;
  reason: string | null;
}

export async function loadPaymentHistory(db: Db, customerId: string) {
  const rows = await db.invoicePayment.findMany({
    where: { invoice: { customerId }, method: { notIn: ["CREDIT_NOTE", "ADVANCE"] } },
    orderBy: [{ paidAt: "desc" }, { id: "desc" }],
    take: PAYMENT_HISTORY_LIMIT + 1,
    select: {
      id: true,
      paymentNumber: true,
      invoiceId: true,
      invoice: { select: { invoiceNumber: true } },
      amount: true,
      method: true,
      status: true,
      reference: true,
      checkNumber: true,
      bankName: true,
      checkStatus: true,
      bounceReason: true,
      paidAt: true,
      settledAt: true,
      voidedAt: true,
      bouncedAt: true,
      paymentGroupId: true,
      replacesPaymentId: true,
    },
  });
  const hasMore = rows.length > PAYMENT_HISTORY_LIMIT;
  const payments = rows.slice(0, PAYMENT_HISTORY_LIMIT);

  const logs = payments.length
    ? await db.auditLog.findMany({
        where: {
          entityType: "payment",
          entityId: { in: payments.map((p) => p.id) },
          action: { in: PAYMENT_EVENT_ACTIONS },
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        select: {
          entityId: true,
          action: true,
          createdAt: true,
          userId: true,
          impersonatedBy: true,
          meta: true,
        },
      })
    : [];
  const userIds = [...new Set(logs.map((l) => l.userId).filter((u): u is string => !!u))];
  const users = userIds.length
    ? await db.user.findMany({
        where: { id: { in: userIds } },
        select: { id: true, username: true },
      })
    : [];
  const nameOf = new Map(users.map((u) => [u.id, u.username]));

  const eventsOf = new Map<string, PaymentHistoryEvent[]>();
  for (const l of logs) {
    const meta = (l.meta ?? {}) as { via?: string; reason?: string | null };
    const list = eventsOf.get(l.entityId as string) ?? [];
    list.push({
      action: l.action,
      at: l.createdAt,
      actor: l.userId ? (nameOf.get(l.userId) ?? null) : null,
      bySupport: !!l.impersonatedBy,
      via: meta.via ?? null,
      reason: meta.reason ?? null,
    });
    eventsOf.set(l.entityId as string, list);
  }

  const advances = await loadAdvanceHistory(db, customerId);
  return {
    hasMore,
    payments: payments.map(({ invoice, amount, ...p }) => ({
      ...p,
      invoiceNumber: invoice?.invoiceNumber ?? null,
      amount: roundMoney(Number(amount)),
      events: eventsOf.get(p.id) ?? [],
    })),
    advances: advances.map((a) => ({
      id: a.id,
      amount: roundMoney(Number(a.amount)),
      balance: roundMoney(Number(a.balance)),
      method: a.method,
      reference: a.reference,
      receivedAt: a.receivedAt,
      sourcePaymentId: a.sourcePaymentId,
      available: a.available,
      unavailableReason: a.unavailableReason,
      refunds: a.refunds,
    })),
  };
}
