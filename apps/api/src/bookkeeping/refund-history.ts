import { fromCents, toCents, voidDateOf } from "@routeflow/pricing";
import type { PaidPayout } from "../refunds/refund-reader";

/**
 * W-1503 H-2b (NEW-1): the Refund History report's rows. A voided payment is not a refund. It is listed in "Voided
 * payments", outside the refund total. A bounced check is typed BOUNCED_CHECK and listed apart, as a returned check.
 * Each void is dated by `voidDateOf` (`voidedAt ?? bouncedAt`), or by `createdAt` for a row voided before H-2 stamped
 * the date. Totals are summed in cents.
 * SA-1552 R1: a PAID credit payout is a refund too: one row per payout on `refundedAt` (type CREDIT_PAYOUT), and the
 * credit note it came from is listed at its amount less everything paid out of it (gone when nothing is left).
 */

export type RefundHistoryRow = {
  date: Date;
  reference: string;
  customerName: string;
  customerId: string;
  method: string;
  amount: number;
  type: "CREDIT_NOTE" | "CREDIT_PAYOUT" | "VOID_PAYMENT" | "BOUNCED_CHECK";
};

type Instants = { gte: Date; lt: Date };

/**
 * The VOID payments whose void date falls in the period: dated by voidedAt, else bouncedAt, else (an old row with
 * neither) createdAt. The same order of precedence as `voidDateOf`.
 */
export const voidDatedIn = (instants: Instants) => ({
  OR: [
    { voidedAt: instants },
    { voidedAt: null, bouncedAt: instants },
    { voidedAt: null, bouncedAt: null, createdAt: instants },
  ],
});

type VoidPayment = {
  id: string;
  paymentNumber: string | null;
  reference: string | null;
  method: string;
  amount: unknown;
  createdAt: Date;
  voidedAt: Date | null;
  bouncedAt: Date | null;
  checkStatus: string | null;
  invoice: { customer: { id: string; businessName: string } };
};

type AppliedNote = {
  id?: string;
  creditNoteNumber: string;
  amount: unknown;
  createdAt: Date;
  customer: { id: string; businessName: string };
};

/** Signed cents (toCents refuses a negative amount), so one odd row can never break the whole report. */
const cents = (n: number) => (n < 0 ? -toCents(-n) : toCents(n));
const total = (rows: RefundHistoryRow[]) =>
  fromCents(rows.reduce((t, r) => t + cents(r.amount), 0));
const newestFirst = (a: RefundHistoryRow, b: RefundHistoryRow) =>
  b.date.getTime() - a.date.getTime();

/** A bounce flips the payment to VOID with checkStatus BOUNCED and stamps bouncedAt (setCheckStatus). */
const isBounce = (p: VoidPayment) => p.checkStatus === "BOUNCED" || p.bouncedAt != null;

export function buildRefundHistory(
  voids: VoidPayment[],
  notes: AppliedNote[],
  payouts: readonly PaidPayout[] = [],
  /** every PAID payout of the listed notes, any date */
  notePayouts: readonly PaidPayout[] = [],
) {
  const data: RefundHistoryRow[] = [];
  for (const cn of notes) {
    const out = notePayouts
      .filter((p) => cn.id && p.creditNoteId === cn.id)
      .reduce((t, p) => t + cents(Number(p.amount)), 0);
    const left = cents(Number(cn.amount)) - out;
    if (out > 0 && left <= 0) continue; // all of it left as money: the payout rows carry it
    data.push({
      date: cn.createdAt,
      reference: cn.creditNoteNumber,
      customerName: cn.customer.businessName,
      customerId: cn.customer.id,
      method: "CREDIT_NOTE",
      amount: fromCents(out > 0 ? left : cents(Number(cn.amount))),
      type: "CREDIT_NOTE",
    });
  }
  for (const p of payouts)
    data.push({
      date: p.refundedAt,
      reference: p.reference ?? p.id,
      customerName: p.customer.businessName,
      customerId: p.customer.id,
      method: p.tender ?? "OTHER",
      amount: Number(p.amount),
      type: "CREDIT_PAYOUT",
    });
  const voidedPayments: RefundHistoryRow[] = [];
  const returnedChecks: RefundHistoryRow[] = [];
  for (const p of voids) {
    const bounce = isBounce(p);
    (bounce ? returnedChecks : voidedPayments).push({
      date: voidDateOf(p) ?? p.createdAt,
      reference: p.paymentNumber ?? p.reference ?? p.id,
      customerName: p.invoice.customer.businessName,
      customerId: p.invoice.customer.id,
      method: p.method,
      amount: Number(p.amount),
      type: bounce ? "BOUNCED_CHECK" : "VOID_PAYMENT",
    });
  }
  for (const rows of [data, voidedPayments, returnedChecks]) rows.sort(newestFirst);
  return {
    data,
    refundTotal: total(data),
    voidedPayments,
    voidedTotal: total(voidedPayments),
    returnedChecks,
    returnedTotal: total(returnedChecks),
  };
}
