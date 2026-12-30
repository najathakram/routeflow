import { BadRequestException, ConflictException } from "@nestjs/common";
import {
  CAPACITY_EPSILON,
  capacityRefusal,
  confirmedRemaining,
  roundMoney,
  unconfirmedNoLongerFitting,
  type CapacityOverpayPolicy,
} from "@routeflow/pricing";
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { API_ERROR_CODES } from "../common/api-error-codes";

/**
 * W-769 (owner 7b = A; SA-910 Part 2 as SA-922 corrects it): the per-writer half of "real money is never turned away by an
 * unconfirmed row". The policy and the predicate live in @routeflow/pricing; this file is the ONE place the api applies them,
 * so every PAID writer (recordPayment: the invoice page, the till, the hand-over; the office standalone and through it the
 * buyer approval and the captured settle; delivery cash; bookkeeping; updatePayment's confirm / reopen) reaches the same code.
 *
 * Stored value (credit-note and advance applications) never comes here: it stays on capacity (SA-922 answer 3).
 */

type Row = {
  id: string;
  amount: unknown;
  status?: string | null;
  createdAt?: Date | string | null;
};
type Tx = {
  invoicePayment: { findMany(args: unknown): Promise<Row[]> };
  auditLog: { create(args: unknown): Promise<unknown> };
};

/**
 * A write of `amount` in `status` against an invoice: a PAID write takes the writer's real-money policy, an unconfirmed one
 * always REFUSE (#3645). Throws the writer's 400 with the fixed copy, or returns nothing.
 */
export function assertPaymentFits(p: {
  total: number;
  existing: ReadonlyArray<{ amount: unknown; status?: string | null }>;
  amount: number;
  status: string;
  realMoney: Exclude<CapacityOverpayPolicy, "REFUSE">;
}): void {
  const refusal = capacityRefusal({
    total: p.total,
    existing: p.existing as never,
    amount: p.amount,
    status: p.status,
    overpay: p.status === "PAID" ? p.realMoney : "REFUSE",
  });
  if (refusal) throw new BadRequestException(refusal.message);
}

/**
 * SA-862 rule 4 for every writer: CONFIRMING (DRAFT → PAID) or REOPENING (VOID → PAID) a row when the OTHER confirmed money
 * already covers the total is 409 UNCONFIRMED_PAYMENT_SUPERSEDED; any other breach is the EXCEEDS copy (400). `others` are the
 * invoice's other rows.
 */
export function assertConfirmFits(p: {
  total: number;
  others: ReadonlyArray<{ amount: unknown; status?: string | null }>;
  amount: number;
  confirming: boolean;
  /** What the total fell by only through line discounts an edit kept: it doesn't supersede money already taken (W-3647). */
  kept?: number;
  /** A live payment saved at its stored amount: the money is there, so the amount is not judged again (W-3647). */
  asStored?: boolean;
}): void {
  // `kept` speaks only for a payment that fits with it: the 5.00 after 185.00 on a sale now 185.00, never 190.00 twice.
  const fits =
    confirmedRemaining(p.total + (p.kept ?? 0), p.others as never) + CAPACITY_EPSILON >= p.amount;
  const covered = confirmedRemaining(p.total, p.others as never) <= CAPACITY_EPSILON;
  if (p.confirming && covered && !(p.kept && fits)) {
    throw new ConflictException({
      code: API_ERROR_CODES.UNCONFIRMED_PAYMENT_SUPERSEDED,
      message:
        "Real money already covers this invoice. Void this payment or move it to the customer's credit.",
    });
  }
  if (p.asStored) return;
  assertPaymentFits({ ...p, existing: p.others, status: "PAID", realMoney: "CONFIRMED_BASIS" });
}

/**
 * After a PAID write, inside its transaction: the unconfirmed rows this write NEWLY displaced (the ONE predicate, before vs
 * after `writtenId`), and SA-862's PAYMENT_UNCONFIRMED_OVER_RESERVED audit row when there are any. Returns the ids (the
 * captured settle raises its operator alert after commit from them).
 */
export async function flagUnconfirmedOverReserved(
  tx: Tx,
  inv: { id: string; tenantId: string | null; total: unknown },
  writtenId: string,
): Promise<string[]> {
  const p = { tenantId: inv.tenantId, invoiceId: inv.id, total: Number(inv.total), writtenId };
  // scan-ok: draft-payment-not-void - W-769 listing of every live row; the money narrows via the pricing predicate, never this where.
  const rows = await tx.invoicePayment.findMany({
    where: { invoiceId: p.invoiceId, status: { not: "VOID" } },
    select: { id: true, amount: true, status: true, createdAt: true },
  });
  const before = new Set(
    unconfirmedNoLongerFitting(p.total, rows.filter((r) => r.id !== p.writtenId) as never),
  );
  const displaced = unconfirmedNoLongerFitting(p.total, rows as never).filter(
    (id) => id !== p.writtenId && !before.has(id),
  );
  if (displaced.length > 0) {
    await tx.auditLog.create({
      data: {
        tenantId: p.tenantId,
        action: AUDIT_ACTIONS.PAYMENT_UNCONFIRMED_OVER_RESERVED,
        entityType: "invoice",
        entityId: p.invoiceId,
        meta: { invoiceId: p.invoiceId, writtenId: p.writtenId, displaced },
      },
    });
  }
  return displaced;
}

/**
 * updatePayment's capacity check: PAID (a confirm / reopen included) on CONFIRMED money, DRAFT / PENDING on capacity, VOID free.
 * W-1473 C6: a bounced check (checkStatus BOUNCED) is final; anything but VOID is 409 PAYMENT_BOUNCED_FINAL, so the
 * replacement money is always a new payment.
 */
export function assertEditFits(p: {
  total: number;
  others: ReadonlyArray<{ amount: unknown; status?: string | null }>;
  amount: number;
  status: string;
  confirming: boolean;
  asStored?: boolean;
  kept?: number;
  checkStatus?: string | null;
}): void {
  if (p.status === "VOID") return;
  if (p.checkStatus === "BOUNCED")
    throw new ConflictException({
      code: API_ERROR_CODES.PAYMENT_BOUNCED_FINAL,
      message: "This check bounced and can't be reopened. Record the replacement as a new payment.",
    });
  if (p.status === "PAID") return assertConfirmFits(p);
  if (p.asStored) return;
  assertPaymentFits({ ...p, existing: p.others, realMoney: "CONFIRMED_BASIS" });
}

/**
 * B1618 (plan-autopay Lens ruling): a VOID payment row is the record of money that was voided, so its money and identity
 * fields are frozen. On a STORED VOID row (bounced included), whatever the target status, a change to amount, method,
 * reference, paidAt, settledAt or bankCharges is 409 PAYMENT_VOID_LOCKED. Notes stay editable; a reopen (W-769) passes
 * only with the stored figures. "Changed" is against the stored row (UpdatePaymentDto always carries amount and method):
 * money rounded on both sides, dates at the tenant day (`dated` from resolveEditedPaymentDates). Called after C6
 * (assertEditFits) and before M2 (assertReopenKeepsRunAdvance) and any write.
 * Addendum 3: the reference and the check details (number, date, bank) are compared as the write would write them,
 * `check` = resolveCheckEdit(dto, stored): a key it omits is no change (a blank check number writes none), null over a
 * stored null is no change, and the check date compares by instant on its UTC-midnight DATE.
 */
export function assertVoidRowLocked(
  payment: {
    status?: string | null;
    amount: unknown;
    method: string;
    reference: string | null;
    settledAt: Date | null;
    bankCharges: unknown;
    checkNumber?: string | null;
    checkDate?: Date | null;
    bankName?: string | null;
  },
  dto: { amount: number; method: string; bankCharges?: number | null },
  dated: { movedPaidAt?: Date; keptSettledAt?: Date | null },
  check: {
    reference: string | null | undefined;
    checkNumber?: string | null;
    checkDate?: Date | null;
    bankName?: string | null;
  },
): void {
  // scan-ok: draft-payment-not-void — single-row lock guard: only a stored VOID row is locked; DRAFT, PENDING and PAID rows go on to the normal edit rules.
  if (payment.status !== "VOID") return;
  const money = (v: unknown) => roundMoney(Number(v ?? 0));
  const instant = (d: Date | null | undefined) => (d ? d.getTime() : null);
  const changed =
    money(dto.amount) !== money(payment.amount) ||
    dto.method !== payment.method ||
    (check.reference !== undefined && (check.reference ?? null) !== (payment.reference ?? null)) ||
    (check.checkNumber !== undefined &&
      (check.checkNumber ?? null) !== (payment.checkNumber ?? null)) ||
    (check.checkDate !== undefined && instant(check.checkDate) !== instant(payment.checkDate)) ||
    (check.bankName !== undefined && (check.bankName ?? null) !== (payment.bankName ?? null)) ||
    dated.movedPaidAt !== undefined ||
    (dated.keptSettledAt !== undefined &&
      instant(dated.keptSettledAt) !== instant(payment.settledAt)) ||
    (dto.bankCharges !== undefined && money(dto.bankCharges) !== money(payment.bankCharges));
  if (changed)
    throw new ConflictException({
      code: API_ERROR_CODES.PAYMENT_VOID_LOCKED,
      message:
        "This payment is void, so its amount, method, reference, check details and dates can't change. Reopen it as it was, or record the payment again.",
    });
}

/** The standalone writer's DRAFT allocation: capacity against every live row (a PAID one is never refused by this). */
export async function assertUnconfirmedAllocationFits(
  tx: Tx,
  inv: { id: string; total: unknown },
  amount: number,
  status: string,
): Promise<void> {
  if (status === "PAID") return;
  // scan-ok: draft-payment-not-void - every live row is the capacity basis for an unconfirmed write (#3645).
  const existing = await tx.invoicePayment.findMany({
    where: { invoiceId: inv.id, status: { not: "VOID" } },
  });
  assertPaymentFits({
    total: Number(inv.total),
    existing,
    amount,
    status,
    realMoney: "CONFIRMED_BASIS_ALLOW_OVERPAY",
  });
}

/** The read side (SA-910 Part 2 step 4): every payment row carries `noLongerFits`, derived from the ONE predicate. */
export function withNoLongerFits<
  T extends { total: unknown; payments?: ReadonlyArray<Row> | null },
>(invoice: T): T {
  if (!invoice?.payments) return invoice;
  const flagged = new Set(
    unconfirmedNoLongerFitting(Number(invoice.total), invoice.payments as never),
  );
  return {
    ...invoice,
    payments: invoice.payments.map((p) => ({ ...p, noLongerFits: flagged.has(p.id) })),
  };
}
