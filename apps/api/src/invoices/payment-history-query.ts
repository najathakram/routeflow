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
 * "Who": the row's own stamps (W-1503 K2a: `recordedBy` / `recordedVia`, `voidedBy` / `voidReason`; null on older rows)
 * and the `payment.edited / voided / bounced` audit rows (payment-audit.ts). `released` lists rows deleted since
 * (`payment.released`, K3); `creditUses` lists the later uses of the credit a payment kept. A support admin acting under impersonation is shown as `bySupport`, never by id.
 */
export const PAYMENT_HISTORY_LIMIT = 200;
/** How many of the customer's newest invoices are searched for released (deleted) payment rows. */
export const RELEASED_INVOICE_SCAN_MAX = 500;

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
      // W-1503 K2a stamps: who recorded it and on which surface, who voided it and why (null on older rows)
      recordedById: true,
      recordedVia: true,
      voidedById: true,
      voidReason: true,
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
  // W-1503 K3: a released row's payment is deleted. K4: it carries a Customer ref (found even after an order delete
  // removed the invoice); an older row has only its Invoice ref, found over this customer's newest invoices.
  const invoiceRows = await db.invoice.findMany({
    where: { customerId },
    select: { id: true },
    orderBy: { createdAt: "desc" },
    take: RELEASED_INVOICE_SCAN_MAX + 1,
  });
  const invoiceIds = invoiceRows.slice(0, RELEASED_INVOICE_SCAN_MAX).map((i) => i.id);
  const releasedAll = await db.auditLog.findMany({
    where: {
      entityType: "payment",
      action: "payment.released",
      OR: [
        { meta: { path: ["refs"], array_contains: [{ type: "Customer", id: customerId }] } },
        ...invoiceIds.map((id) => ({
          meta: { path: ["refs"], array_contains: [{ type: "Invoice", id }] },
        })),
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: PAYMENT_HISTORY_LIMIT + 1,
    select: {
      entityId: true,
      createdAt: true,
      userId: true,
      impersonatedBy: true,
      meta: true,
    },
  });
  const releasedLogs = releasedAll.slice(0, PAYMENT_HISTORY_LIMIT);
  // A cap was hit: more invoices than were searched, or more released rows than are listed.
  const releasedHasMore =
    invoiceRows.length > RELEASED_INVOICE_SCAN_MAX || releasedAll.length > PAYMENT_HISTORY_LIMIT;

  const userIds = [
    ...new Set(
      [
        ...logs.map((l) => l.userId),
        ...releasedLogs.map((l) => l.userId),
        ...payments.flatMap((p) => [p.recordedById, p.voidedById]),
      ].filter((u): u is string => !!u),
    ),
  ];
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

  const released = releasedLogs.map((l) => {
    const meta = (l.meta ?? {}) as {
      via?: string;
      before?: { amount?: number; method?: string };
      refs?: { type: string; id: string }[];
    };
    return {
      paymentId: l.entityId as string,
      at: l.createdAt,
      actor: l.userId ? (nameOf.get(l.userId) ?? null) : null,
      bySupport: !!l.impersonatedBy,
      via: meta.via ?? null,
      invoiceId: meta.refs?.find((r) => r.type === "Invoice")?.id ?? null,
      amount: meta.before?.amount == null ? null : roundMoney(Number(meta.before.amount)),
      method: meta.before?.method ?? null,
    };
  });

  const advances = await loadAdvanceHistory(db, customerId);
  // Later use of a payment's kept credit: payment -> the advance it created -> that advance's uses, with each status.
  const advanceIdsOfPayment = new Map<string, string[]>();
  for (const a of advances)
    if (a.sourcePaymentId)
      advanceIdsOfPayment.set(a.sourcePaymentId, [
        ...(advanceIdsOfPayment.get(a.sourcePaymentId) ?? []),
        a.id,
      ]);
  const useAdvanceIds = payments.flatMap((p) => advanceIdsOfPayment.get(p.id) ?? []);
  const uses = useAdvanceIds.length
    ? await db.invoicePayment.findMany({
        where: { advancePaymentId: { in: useAdvanceIds } },
        orderBy: [{ paidAt: "asc" }, { id: "asc" }],
        select: {
          id: true,
          advancePaymentId: true,
          invoiceId: true,
          invoice: { select: { invoiceNumber: true } },
          amount: true,
          status: true,
          paidAt: true,
        },
      })
    : [];
  const usesOf = new Map<string, unknown[]>();
  for (const u of uses) {
    const list = usesOf.get(u.advancePaymentId as string) ?? [];
    list.push({
      id: u.id,
      advancePaymentId: u.advancePaymentId,
      invoiceId: u.invoiceId,
      invoiceNumber: u.invoice?.invoiceNumber ?? null,
      amount: roundMoney(Number(u.amount)),
      status: u.status,
      paidAt: u.paidAt,
    });
    usesOf.set(u.advancePaymentId as string, list);
  }
  return {
    hasMore,
    released,
    releasedHasMore,
    payments: payments.map(({ invoice, amount, recordedById, voidedById, ...p }) => ({
      ...p,
      invoiceNumber: invoice?.invoiceNumber ?? null,
      amount: roundMoney(Number(amount)),
      recordedBy: recordedById ? (nameOf.get(recordedById) ?? null) : null,
      voidedBy: voidedById ? (nameOf.get(voidedById) ?? null) : null,
      events: eventsOf.get(p.id) ?? [],
      creditUses: (advanceIdsOfPayment.get(p.id) ?? []).flatMap((id) => usesOf.get(id) ?? []),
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
