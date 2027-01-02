import { ConflictException } from "@nestjs/common";
import {
  BLOCKING_PAYMENT,
  CASH_METHOD_FILTER,
  roundMoney,
  sumSignedMoney,
} from "@routeflow/pricing";
import type { ExcessHold, InvoiceRestated, PaidCutChoices } from "@routeflow/types";
import { createAdvanceInTx } from "../customers/advance-balance-write";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { isCounterTenderRow } from "../orders/counter-sale/counter-tender-row";
import {
  EXCESS_HOLD_SENTENCES,
  UNPROJECTED_CUTTING_MESSAGE,
  fill,
} from "../orders/delivered-line-copy";
import { creditStands } from "../orders/delivered-line-projection";
import { statusFromPayments } from "./invoice-status";
import type { PaidCutAnswer } from "./paid-cut-choice";
import { paymentAuditActor } from "./payment-audit";
import { sumConfirmed } from "./payment-predicates";
import { lowerPaymentAmountInTx, recorderOf, type RecorderUser } from "./payment-row-writer";

/**
 * W-1900 / W-2591: an order cut that leaves an issued invoice paid past its new total lowers its PAID payment rows and
 * keeps each part as that payment's own sourced customer credit (a `sourcePaymentId` advance), in the cut's own
 * transaction. W-2600: an issued invoice with no order takes the same move from its own edit (`orderless-cut.ts`).
 * For an order cut the judge (`orders/edit-overpay-judge.ts`) plans each move under the billing lock and collects it; the
 * restate runs it after the invoice is rewritten (`restated-money.ts`). This module takes no lock and opens no
 * transaction, and writes through the two doors only (`lowerPaymentAmountInTx`, `createAdvanceInTx`).
 */

/** One planned move: the invoice, the first PAID row that gives, and the judge's own 409 body (thrown if never run). */
export interface PlannedExcessMove {
  invoiceId: string;
  rowId: string;
  excess: number;
  body: Record<string, unknown>;
}

/** What one attempt did with one invoice's money; a figure is absent when nothing moved. */
export type MovedMoney = Pick<
  InvoiceRestated,
  "creditCreated" | "creditReturned" | "creditUsed" | "memoUsed"
>;

/** The per-attempt collector: a retried edit starts with a new one. */
export interface ExcessMoves {
  user: RecorderUser;
  pending: PlannedExcessMove[];
  /** invoiceId -> what this attempt moved. */
  moved: Map<string, MovedMoney>;
  /** An undelivered order's draft: its save moves no money (W-3647). */
  draft?: boolean;
  /** W-3353: what the person chose for this excess; absent: credit, or the refusal, as before. */
  answer?: PaidCutAnswer;
  /** W-3353: with nothing chosen, the save is refused and the person is asked (an order page price, switch off). */
  asks?: boolean;
  /** W-3353: a dry run's question for the review, read before the money moves. */
  choices?: PaidCutChoices;
}

/** W-3353: what a save keeps as credit over all the invoices it restates, when it isn't this invoice's alone. */
export const creditAcross = (moved: ExcessMoves["moved"], invoiceId: string) => {
  const credit = sumSignedMoney([...moved.values()].map((m) => m.creditCreated ?? 0));
  return credit === (moved.get(invoiceId)?.creditCreated ?? 0) ? {} : { creditInAll: credit };
};

export const newExcessMoves = (user: RecorderUser): ExcessMoves => ({
  user,
  pending: [],
  moved: new Map(),
});

/** Never reword: stored with each credit of a cut with no order; `lowered-after-payment.ts` finds old rows by it (W-2600). */
export const LOWERED_CREDIT_REASON = "Kept as credit when a paid invoice was lowered";

const ORDER_SELECT = { id: true, routeRunId: true, counterSale: true } as const;
/** The invoice columns a money move reads. */
export const MONEY_SELECT = {
  id: true,
  total: true,
  status: true,
  dueDate: true,
  paidAt: true,
  orderId: true,
  customerId: true,
} as const;

export type ExcessPlan = { rowId: string } | { heldBy: ExcessHold };

/** The hold's 409 body: today's refusal plus `heldBy` and its sentence. */
export const heldBody = (body: Record<string, unknown>, heldBy: ExcessHold) => ({
  ...body,
  message: EXCESS_HOLD_SENTENCES[heldBy],
  heldBy,
});

/** A row a run or a till already counts (a driver's cash or check on a run order, or a counter tender): never lowered here. */
export function isCountedByRunOrTill(
  order: { id: string; routeRunId: string | null; counterSale: boolean | null } | null,
  row: {
    method: string;
    status: string;
    paymentGroupId?: string | null;
    checkStatus?: string | null;
  },
): boolean {
  if (!order) return false; // W-2600: no order, so no run and no till
  if (order.routeRunId != null && (row.method === "CASH" || row.method === "CHECK")) return true;
  return isCounterTenderRow(order.id, row, { counterSale: order.counterSale });
}

/** Outside money: the judge's own set, PAID plus the in-flight DRAFT / PENDING, external methods only. */
export const outsideRows = (tx: any, invoiceId: string): Promise<any[]> =>
  tx.invoicePayment.findMany({
    where: { invoiceId, ...BLOCKING_PAYMENT, method: CASH_METHOD_FILTER },
    orderBy: [{ paidAt: "desc" }, { id: "desc" }],
  });

type RunOrTillOrder = Parameters<typeof isCountedByRunOrTill>[0];

/**
 * Which rows give the excess (`rows` newest first), or why they can't. Only PAID money no run or till counts is free. The
 * newest payment that can give it all and keep a cent gives it alone; otherwise the free ones give newest first, each down
 * to 0.00 if need be. Only a real shortfall holds: a check still to clear when it would cover the rest, else the run or till.
 */
export function sharesOfExcess<R extends { method: string; status: string; amount: unknown }>(
  order: RunOrTillOrder,
  rows: readonly R[],
  excess: number,
): { shares: Array<{ row: R; amount: number }> } | { heldBy: ExcessHold } {
  const amountOf = (r: R) => roundMoney(Number(r.amount));
  const open = rows.filter((r) => !isCountedByRunOrTill(order, r));
  const free = open.filter((r) => r.status === "PAID");
  const alone = free.find((r) => roundMoney(amountOf(r) - excess) >= 0.01);
  if (alone) return { shares: [{ row: alone, amount: excess }] };
  const shares: Array<{ row: R; amount: number }> = [];
  let left = excess;
  for (const row of free) {
    const amount = Math.min(left, amountOf(row));
    if (!(amount >= 0.01)) continue;
    shares.push({ row, amount });
    left = roundMoney(left - amount);
  }
  if (left < 0.01) return { shares };
  const uncleared = open
    .filter((r) => r.status !== "PAID")
    .reduce((sum, r) => roundMoney(sum + amountOf(r)), 0);
  return { heldBy: uncleared >= left ? "UNCONFIRMED" : "PAYMENT_ON_RUN_OR_TILL" };
}

/** Plans one invoice's move, or the first hold that applies. Null: no such invoice. Reads only. */
export async function planExcessMoveInTx(
  tx: any,
  c: { invoiceId: string; paid: number; projectedTotal: number },
): Promise<ExcessPlan | null> {
  const inv = await tx.invoice.findUnique({
    where: { id: c.invoiceId },
    select: { orderId: true, customerId: true, order: { select: ORDER_SELECT } },
  });
  if (!inv) return null;
  if (inv.order && (await creditStands(tx, inv.orderId))) return { heldBy: "CREDIT_ON_ORDER" };
  const customer = await tx.customer.findFirst({
    where: { id: inv.customerId },
    select: { isWalkIn: true },
  });
  if (customer?.isWalkIn === true) return { heldBy: "WALK_IN" };
  const plan = sharesOfExcess(
    inv.order,
    await outsideRows(tx, c.invoiceId),
    roundMoney(c.paid - c.projectedTotal),
  );
  return "heldBy" in plan ? plan : { rowId: plan.shares[0].row.id };
}

/**
 * The move, after the restate, in the same transaction and under the same locks. Re-reads the invoice and its rows
 * (L-426): the excess must still be the one the judge collected and the rows must still cover it, else 409
 * ORDER_INVOICES_NEED_REVIEW. Returns the credit made in all.
 * W-2588: `wholePayment` (the take-back void only) moves the planned row alone and WHOLE: the excess must equal its amount.
 * W-3353: `noCredit` lowers the payment and makes no credit: the person said it was typed wrong (`correctsPayment`).
 */
export async function moveInvoiceExcessToCreditInTx(
  tx: any,
  ctx: { user: RecorderUser; tenantId: string | null; timeZone: string | null },
  move: PlannedExcessMove,
  opts: { wholePayment?: boolean; noCredit?: boolean; confirmedOnly?: boolean } = {},
): Promise<{ credit: number; status: string; creditId?: string }> {
  const inv = await tx.invoice.findUnique({
    where: { id: move.invoiceId },
    select: { ...MONEY_SELECT, invoiceNumber: true, order: { select: ORDER_SELECT } },
  });
  const rows = await outsideRows(tx, move.invoiceId);
  const counted = opts.confirmedOnly
    ? await tx.invoicePayment.findMany({ where: { invoiceId: move.invoiceId, status: "PAID" } })
    : rows;
  const paid = roundMoney(counted.reduce((sum: number, r: any) => sum + Number(r.amount), 0));
  const planned = rows.find((r) => r.id === move.rowId);
  const expected = opts.wholePayment
    ? Number(planned?.amount ?? 0)
    : paid - Number(inv?.total ?? 0);
  const plan =
    !inv || roundMoney(expected) !== move.excess
      ? null
      : opts.wholePayment
        ? planned.status === "PAID" && { shares: [{ row: planned, amount: move.excess }] }
        : sharesOfExcess(inv.order, rows, move.excess);
  if (!plan || "heldBy" in plan)
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
      message: fill(UNPROJECTED_CUTTING_MESSAGE, { invoiceNumber: inv?.invoiceNumber }),
    });
  let creditId: string | undefined; // the last share's: the only one with `wholePayment`
  for (const { row, amount } of plan.shares) {
    const left = roundMoney(Number(row.amount) - amount);
    await lowerPaymentAmountInTx(tx, ctx.tenantId, paymentAuditActor(ctx.user), row, left, {
      wholePayment: left === 0,
    });
    if (opts.noCredit) continue;
    creditId = (
      await createAdvanceInTx(
        tx,
        {
          customerId: inv.customerId,
          amount,
          balance: amount,
          method: row.method,
          reference: row.reference,
          notes: null,
          receivedAt: row.paidAt, // the money arrived then, not when the order was cut
          sourcePaymentId: row.id,
        },
        recorderOf(ctx.user, "STAFF"),
        {
          refs: [
            { type: "InvoicePayment", id: row.id },
            { type: "Invoice", id: inv.id },
            // only an order cut names the order: `own-credit.ts` reads it
            ...(inv.orderId ? [{ type: "Order", id: inv.orderId }] : []),
          ],
          ...(inv.orderId ? {} : { reason: LOWERED_CREDIT_REASON }),
        },
      )
    )?.id;
  }
  const credit = opts.noCredit ? 0 : move.excess;
  return { creditId, credit, status: await restatusInTx(tx, inv, ctx.timeZone) };
}

/** The invoice's status and paid day from its confirmed rows, after its money moved. */
export async function restatusInTx(
  tx: any,
  inv: { id: string; total: unknown; status: any; dueDate: Date | null; paidAt: Date | null },
  timeZone: string | null,
): Promise<string> {
  const all = await tx.invoicePayment.findMany({ where: { invoiceId: inv.id } });
  const total = roundMoney(Number(inv.total));
  const status = statusFromPayments(
    sumConfirmed(all),
    total,
    inv.dueDate,
    inv.status,
    timeZone,
    "NOT_PAID",
  );
  const paidAt = status === "PAID" ? (inv.paidAt ?? new Date()) : null; // PARTIAL: no longer fully paid
  await tx.invoice.update({ where: { id: inv.id }, data: { status, paidAt } });
  return status;
}
