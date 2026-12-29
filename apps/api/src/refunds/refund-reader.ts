/**
 * SA-1552 PR1: the ONE reader of `CustomerRefund` (the writer reads its own rows under its locks). Money-out readers
 * (refund history, cash flow, the day-close fold) move here in PR2; net sales, tax and stock never import it. Every read
 * is scoped by `tenantId`, a required parameter with no default.
 */
import { roundMoney } from "@routeflow/pricing";
import type { CustomerRefundSourceKind, RefundHistoryLine } from "@routeflow/types";

/** A refund row of this tenant, or null (another tenant's id reads as missing). */
export async function readRefundById(db: any, tenantId: string, id: string): Promise<any> {
  return db.customerRefund.findFirst({ where: { id, tenantId } });
}

/** When a payout was paid and by whom (W-1495 N1): the notice reports the payout's own time and payer, not a retry's. */
export async function readRefundPaidStamp(
  db: any,
  tenantId: string,
  id: string,
): Promise<{ refundedAt: Date | null; paidById: string | null } | null> {
  return db.customerRefund.findFirst({
    where: { id, tenantId },
    select: { refundedAt: true, paidById: true },
  });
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
  /** W-2567: an ADVANCE payout of a linked credit (`sourcePaymentId` set) is money out in cash flow. */
  advancePayment?: { sourcePaymentId: string | null } | null;
}

const WITH_CUSTOMER = { customer: { select: { id: true, businessName: true } } } as const;

/**
 * Credit payouts (ADVANCE and CREDIT_NOTE; a RETURN refund is read from the Return row as before) that were PAID with
 * `refundedAt` in `[from, to)`, newest first. `registerKey` keeps one drawer's rows. REQUESTED, REJECTED and CANCELLED
 * moved no money and are never read.
 */
export async function paidPayoutsInWindow(
  db: any,
  tenantId: string,
  w: { from: Date; to: Date; registerKey?: string; customerId?: string },
): Promise<PaidPayout[]> {
  return db.customerRefund.findMany({
    where: {
      tenantId,
      status: "PAID",
      sourceKind: { in: ["ADVANCE", "CREDIT_NOTE"] },
      refundedAt: { gte: w.from, lt: w.to },
      ...(w.registerKey ? { registerKey: w.registerKey } : {}),
      ...(w.customerId ? { customerId: w.customerId } : {}),
    },
    include: { ...WITH_CUSTOMER, advancePayment: { select: { sourcePaymentId: true } } },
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
    include: WITH_CUSTOMER,
  });
}

/** The key of the cash part of a return's refund (W-3198): one per return and sale. */
export const returnCashKey = (returnId: string, orderId = ""): string =>
  `return-cash:${returnId}:${orderId}`;

/** W-3198: the cash paid out of a return's own memo in the refund's press; 0 when none was, or an undo billed it (then the row names no sale). */
export const returnCashPaid = async (db: any, tenantId: string, returnId: string) =>
  payoutTotal(
    await db.customerRefund.findMany({
      where: {
        tenantId,
        status: "PAID",
        orderId: { not: null },
        idempotencyKey: { startsWith: returnCashKey(returnId) },
      },
      select: { amount: true },
    }),
  );

/** W-3198: the cash payouts that name one of these sales: they use up the cash the sale can still give back. */
export const cashPayoutsOfSales = (db: any, tenantId: string, orderIds: string[]): Promise<any[]> =>
  db.customerRefund.findMany({
    where: { tenantId, status: "PAID", tender: "CASH", orderId: { in: orderIds } },
    select: { orderId: true, amount: true },
  });

/** Sum of payouts, to the cent. */
export const payoutTotal = (rows: ReadonlyArray<Pick<PaidPayout, "amount">>): number =>
  rows.reduce((t, r) => roundMoney(t + Number(r.amount)), 0);

/** CASH that left a drawer: a CASH payout stamped with a register (null = office payout, never till cash). */
export const tillCashPayoutTotal = (rows: ReadonlyArray<PaidPayout>): number =>
  payoutTotal(rows.filter((r) => r.tender === "CASH" && r.registerKey != null));

/**
 * PR5: the history lines of these credits, keyed by the advance or credit-note id, newest first. PAID and CANCELLED only
 * (REQUESTED and REJECTED are never shown: no approval step). `staff` adds the user's name; a customer-facing read leaves it out.
 */
export async function refundHistoryOf(
  db: any,
  tenantId: string,
  src: { advanceIds?: ReadonlyArray<string>; creditNoteIds?: ReadonlyArray<string> },
  staff: boolean,
): Promise<Map<string, RefundHistoryLine[]>> {
  const advanceIds = [...(src.advanceIds ?? [])];
  const creditNoteIds = [...(src.creditNoteIds ?? [])];
  const out = new Map<string, RefundHistoryLine[]>();
  if (advanceIds.length + creditNoteIds.length === 0) return out;
  const rows: any[] = await db.customerRefund.findMany({
    where: {
      tenantId,
      status: { in: ["PAID", "CANCELLED"] },
      OR: [{ advancePaymentId: { in: advanceIds } }, { creditNoteId: { in: creditNoteIds } }],
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
  });
  const whoId = (r: any) => (r.status === "PAID" ? r.paidById : r.decidedById);
  const ids = staff ? [...new Set(rows.map(whoId).filter(Boolean))] : [];
  const users: Array<{ id: string; username: string }> = ids.length
    ? await db.user.findMany({ where: { id: { in: ids } }, select: { id: true, username: true } })
    : [];
  const nameOf = new Map(users.map((u) => [u.id, u.username]));
  for (const r of rows) {
    const at: Date =
      r.status === "PAID" ? (r.refundedAt ?? r.createdAt) : (r.decidedAt ?? r.createdAt);
    const key = r.advancePaymentId ?? r.creditNoteId;
    out.set(key, [
      ...(out.get(key) ?? []),
      {
        id: r.id,
        status: r.status,
        amount: roundMoney(Number(r.amount)),
        tender: r.tender ?? null,
        reference: r.reference ?? null,
        at: at.toISOString(),
        ...(staff ? { by: nameOf.get(whoId(r)) ?? null } : {}),
      },
    ]);
  }
  return out;
}

/** PAID payouts of one credit, to the cent: the memo's "Paid out" figure. */
export const paidOutOf = (lines: ReadonlyArray<RefundHistoryLine> | undefined): number =>
  (lines ?? []).filter((l) => l.status === "PAID").reduce((t, l) => roundMoney(t + l.amount), 0);
