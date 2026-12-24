import type { PaymentMethod } from "@prisma/client";
import { NOT_REVERSED_ADVANCE_WHERE } from "../customers/advance-balance-write";
import { settledCardMarksOf } from "../payment-requests/online-payment-kind";
import { STAFF_PAYMENT_METHODS } from "../policy/policy-registry";
import type { PrismaService } from "../prisma/prisma.service";

const NEWEST = [{ createdAt: "desc" as const }, { id: "desc" as const }];

/**
 * W-2957: how this customer last paid, for the first choice of a new payment form. The newest payment that is not
 * voided, not store credit and not an online card payment; an advance payment is a payment too (a credit made from a
 * payment has that payment's row, so only an advance with no source counts, and an imported opening credit never does).
 */
export async function lastPaymentMethod(
  db: ReturnType<PrismaService["forTenant"]>,
  customerId: string,
): Promise<PaymentMethod | null> {
  const online = await settledCardMarksOf(db, customerId);
  const [payment, advance] = await Promise.all([
    db.invoicePayment.findFirst({
      where: {
        invoice: { customerId },
        status: { not: "VOID" },
        method: { in: [...STAFF_PAYMENT_METHODS] },
        // SQL: NULL NOT IN (...) is not true, so a payment with no group is asked for by name
        OR: [{ paymentGroupId: null }, { paymentGroupId: { notIn: online.groupIds } }],
      },
      orderBy: [{ paidAt: "desc" }, ...NEWEST],
      select: { method: true, paidAt: true, createdAt: true },
    }),
    db.advancePayment.findFirst({
      where: {
        customerId,
        sourcePaymentId: null,
        legacyDocumentId: null,
        AND: [
          { OR: [...NOT_REVERSED_ADVANCE_WHERE.OR] },
          { OR: [{ reference: null }, { reference: { notIn: online.paymentIds } }] },
        ],
      },
      orderBy: [{ receivedAt: "desc" }, ...NEWEST],
      select: { method: true, receivedAt: true, createdAt: true },
    }),
  ]);
  if (!payment || !advance) return (payment ?? advance)?.method ?? null;
  const gap =
    advance.receivedAt.getTime() - payment.paidAt.getTime() ||
    advance.createdAt.getTime() - payment.createdAt.getTime();
  return (gap > 0 ? advance : payment).method;
}
