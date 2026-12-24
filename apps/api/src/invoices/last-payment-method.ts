import type { PaymentMethod } from "@prisma/client";
import { NOT_REVERSED_ADVANCE_WHERE } from "../customers/advance-balance-write";
import { settledCardMarksOf } from "../payment-requests/online-payment-kind";
import { STAFF_PAYMENT_METHODS } from "../policy/policy-registry";
import type { PrismaService } from "../prisma/prisma.service";
import { CONFIRMED_PAYMENT } from "./payment-predicates";

/** The newest rows are enough: a payment entered before the last 200 is not the customer's last one. */
const NEWEST = { orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }], take: 200 };

/**
 * W-2957: how this customer last paid, for the first choice of a new payment form. The newest confirmed payment
 * (never a draft, pending or voided one) that is not store credit and not an online card payment; an advance payment is a payment too (a credit made from a
 * payment has that payment's row, so only an advance with no source counts, and an imported opening credit never does).
 */
export async function lastPaymentMethod(
  db: ReturnType<PrismaService["forTenant"]>,
  customerId: string,
): Promise<PaymentMethod | null> {
  const online = await settledCardMarksOf(db, customerId);
  const [payments, advances] = await Promise.all([
    db.invoicePayment.findMany({
      where: {
        invoice: { customerId },
        ...CONFIRMED_PAYMENT,
        method: { in: [...STAFF_PAYMENT_METHODS] },
        // SQL: NULL NOT IN (...) is not true, so a payment with no group or reference is asked for by name
        AND: [
          { OR: [{ paymentGroupId: null }, { paymentGroupId: { notIn: online.groupIds } }] },
          // the invoice import's stand-in for a payment it never saw: its "Other" is nobody's choice
          { OR: [{ reference: null }, { reference: { not: "zoho-import" } }] },
        ],
      },
      ...NEWEST,
      select: { method: true, paidAt: true, createdAt: true },
    }),
    db.advancePayment.findMany({
      where: {
        customerId,
        sourcePaymentId: null,
        legacyDocumentId: null,
        AND: [
          { OR: [...NOT_REVERSED_ADVANCE_WHERE.OR] },
          { OR: [{ reference: null }, { reference: { notIn: online.paymentIds } }] },
        ],
      },
      ...NEWEST,
      select: { method: true, receivedAt: true, createdAt: true },
    }),
  ]);
  // The day it was paid is the earlier of the two dates: a backdated payment is entered later, and an imported one
  // carries its real date in createdAt and the moment of the import in paidAt.
  const dated = [...payments, ...advances.map((a) => ({ ...a, paidAt: a.receivedAt }))].map(
    (p) => ({
      method: p.method,
      entered: p.createdAt.getTime(),
      paid: Math.min(p.paidAt.getTime(), p.createdAt.getTime()),
    }),
  );
  dated.sort((a, b) => b.paid - a.paid || b.entered - a.entered);
  return dated[0]?.method ?? null;
}
