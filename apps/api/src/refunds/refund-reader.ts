/**
 * SA-1552 PR1: the ONE reader of `CustomerRefund` (the writer reads its own rows under its locks). Money-out readers
 * (refund history, cash flow, the day-close fold) move here in PR2; net sales, tax and stock never import it. Every read
 * is scoped by `tenantId`, a required parameter with no default.
 */
import { roundMoney } from "@routeflow/pricing";
import type { CustomerRefundSourceKind } from "@routeflow/types";

/** A refund row of this tenant, or null (another tenant's id reads as missing). */
export async function readRefundById(db: any, tenantId: string, id: string): Promise<any> {
  return db.customerRefund.findFirst({ where: { id, tenantId } });
}

/** The row a retry's key claimed (a replay), or null. */
export async function readRefundByKey(
  db: any,
  tenantId: string,
  idempotencyKey: string,
): Promise<any> {
  return db.customerRefund.findFirst({ where: { tenantId, idempotencyKey } });
}

/**
 * The PAID refunds drawn from these advances, as ids in id order. Only PAID rows moved money: a REQUESTED row reserves
 * nothing. The kept-credit set reader lists them so a receipt's undo sees every spend of its credit (W-1899).
 */
export async function paidRefundIdsOfAdvances(
  db: any,
  tenantId: string,
  advanceIds: ReadonlyArray<string>,
): Promise<string[]> {
  if (advanceIds.length === 0) return [];
  return (await paidRefundsOfAdvances(db, tenantId, advanceIds)).map((r) => r.id);
}

/** The same rows with the advance each drew from and how much: the frozen-credit figure subtracts them (W-2034). */
export async function paidRefundsOfAdvances(
  db: any,
  tenantId: string,
  advanceIds: ReadonlyArray<string>,
): Promise<Array<{ id: string; advancePaymentId: string; amount: unknown }>> {
  return db.customerRefund.findMany({
    where: { tenantId, advancePaymentId: { in: [...advanceIds] }, status: "PAID" },
    select: { id: true, advancePaymentId: true, amount: true },
    orderBy: { id: "asc" },
  });
}

/** A PAID payout as the money-out readers see it (R1). `tender` is set on every ADVANCE and CREDIT_NOTE payout. */
export interface PaidPayout {
  id: string;
  sourceKind: CustomerRefundSourceKind;
  tender: string | null;
  amount: unknown;
  reference: string | null;
  refundedAt: Date;
  registerKey: string | null;
  creditNoteId: string | null;
  customer: { id: string; businessName: string };
}

const PAYOUT_SELECT = {
  id: true,
  sourceKind: true,
  tender: true,
  amount: true,
  reference: true,
  refundedAt: true,
  registerKey: true,
  creditNoteId: true,
  customer: { select: { id: true, businessName: true } },
} as const;

/**
 * Credit payouts (ADVANCE and CREDIT_NOTE; a RETURN refund is read from the Return row as before) that were PAID with
 * `refundedAt` in `[from, to)`, newest first. `registerKey` keeps one drawer's rows. REQUESTED, REJECTED and CANCELLED
 * moved no money and are never read.
 */
export async function paidPayoutsInWindow(
  db: any,
  tenantId: string,
  w: { from: Date; to: Date; registerKey?: string },
): Promise<PaidPayout[]> {
  return db.customerRefund.findMany({
    where: {
      tenantId,
      status: "PAID",
      sourceKind: { in: ["ADVANCE", "CREDIT_NOTE"] },
      refundedAt: { gte: w.from, lt: w.to },
      ...(w.registerKey ? { registerKey: w.registerKey } : {}),
    },
    select: PAYOUT_SELECT,
    orderBy: [{ refundedAt: "desc" }, { id: "asc" }],
  });
}

/** Every PAID payout of these credit notes, any date: a note's row in refund history is netted by what left as money. */
export async function paidPayoutsOfNotes(
  db: any,
  tenantId: string,
  creditNoteIds: ReadonlyArray<string>,
): Promise<PaidPayout[]> {
  if (creditNoteIds.length === 0) return [];
  return db.customerRefund.findMany({
    where: { tenantId, status: "PAID", creditNoteId: { in: [...creditNoteIds] } },
    select: PAYOUT_SELECT,
  });
}

/** Sum of payouts, to the cent. */
export const payoutTotal = (rows: ReadonlyArray<Pick<PaidPayout, "amount">>): number =>
  rows.reduce((t, r) => roundMoney(t + Number(r.amount)), 0);

/** CASH that left a drawer: a CASH payout stamped with a register (null = office payout, never till cash). */
export const tillCashPayoutTotal = (rows: ReadonlyArray<PaidPayout>): number =>
  payoutTotal(rows.filter((r) => r.tender === "CASH" && r.registerKey != null));
