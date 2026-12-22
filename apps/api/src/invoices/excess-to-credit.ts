import { ConflictException } from "@nestjs/common";
import {
  BLOCKING_PAYMENT,
  CASH_METHOD_FILTER,
  OVERPAID_EPSILON,
  roundMoney,
} from "@routeflow/pricing";
import type { ExcessHold } from "@routeflow/types";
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
import { paymentAuditActor } from "./payment-audit";
import { sumConfirmed } from "./payment-predicates";
import { lowerPaymentAmountInTx, recorderOf, type RecorderUser } from "./payment-row-writer";

/**
 * W-1900: an order cut that leaves an issued invoice paid past its new total lowers ONE PAID payment row and keeps the
 * difference as one sourced customer credit (a `sourcePaymentId` advance), in the cut's own transaction. The judge
 * (`orders/edit-overpay-judge.ts`) plans each move under the billing lock and collects it; the restate runs it after the
 * invoice is rewritten (`delivered-line-correction.ts`). This module takes no lock and opens no transaction, and writes
 * through the two doors only (`lowerPaymentAmountInTx`, `createAdvanceInTx`).
 */

/** One planned move: the invoice, the PAID row that gives the excess, and the judge's own 409 body (thrown if never run). */
export interface PlannedExcessMove {
  invoiceId: string;
  rowId: string;
  excess: number;
  body: Record<string, unknown>;
}

/** The per-attempt collector: a retried edit starts with a new one. */
export interface ExcessMoves {
  user: RecorderUser;
  pending: PlannedExcessMove[];
  /** invoiceId -> the credit created by this attempt. */
  created: Map<string, number>;
}

export const newExcessMoves = (user: RecorderUser): ExcessMoves => ({
  user,
  pending: [],
  created: new Map(),
});

export type ExcessPlan = { rowId: string } | { heldBy: ExcessHold };

/** The hold's 409 body: today's refusal plus `heldBy` and its sentence. */
export const heldBody = (body: Record<string, unknown>, heldBy: ExcessHold) => ({
  ...body,
  message: EXCESS_HOLD_SENTENCES[heldBy],
  heldBy,
});

/** A row a run or a till already counts (a driver's cash or check on a run order, or a counter tender): never lowered here. */
export function isCountedByRunOrTill(
  order: { id: string; routeRunId: string | null; counterSale: boolean | null },
  row: {
    method: string;
    status: string;
    paymentGroupId?: string | null;
    checkStatus?: string | null;
  },
): boolean {
  if (order.routeRunId != null && (row.method === "CASH" || row.method === "CHECK")) return true;
  return isCounterTenderRow(order.id, row, { counterSale: order.counterSale });
}

/** Outside money: the judge's own set, PAID plus the in-flight DRAFT / PENDING, external methods only. */
export const outsideRows = (tx: any, invoiceId: string): Promise<any[]> =>
  tx.invoicePayment.findMany({
    where: { invoiceId, ...BLOCKING_PAYMENT, method: CASH_METHOD_FILTER },
    orderBy: [{ paidAt: "desc" }, { id: "desc" }],
  });

/** Plans one invoice's move, or the first hold that applies (H1, H2, H3, H4, H6, H5). Reads only. */
export async function planExcessMoveInTx(
  tx: any,
  c: { invoiceId: string; paid: number; projectedTotal: number },
): Promise<ExcessPlan> {
  const inv = await tx.invoice.findUnique({
    where: { id: c.invoiceId },
    select: {
      total: true,
      orderId: true,
      customerId: true,
      order: { select: { id: true, routeRunId: true, counterSale: true } },
    },
  });
  if (!inv?.order) return { heldBy: "WHOLE_PAYMENT" };
  const excess = roundMoney(c.paid - c.projectedTotal);
  if (c.paid > roundMoney(Number(inv.total)) + OVERPAID_EPSILON)
    return { heldBy: "ALREADY_OVERPAID" };
  if (await creditStands(tx, inv.orderId)) return { heldBy: "CREDIT_ON_ORDER" };
  const customer = await tx.customer.findFirst({
    where: { id: inv.customerId },
    select: { isWalkIn: true },
  });
  if (customer?.isWalkIn === true) return { heldBy: "WALK_IN" };
  const open = (await outsideRows(tx, c.invoiceId)).filter(
    (r) => !isCountedByRunOrTill(inv.order, r),
  );
  if (open.length === 0) return { heldBy: "PAYMENT_ON_RUN_OR_TILL" };
  const paidRows = open.filter((r) => r.status === "PAID");
  if (paidRows.length === 0) return { heldBy: "UNCONFIRMED" };
  const row = paidRows.find((r) => roundMoney(Number(r.amount) - excess) >= 0.01);
  return row ? { rowId: row.id } : { heldBy: "WHOLE_PAYMENT" };
}

/**
 * The move, after the restate, in the same transaction and under the same locks. Re-reads the invoice and the planned row
 * (L-426): the excess must still be the one the judge collected, else 409 ORDER_INVOICES_NEED_REVIEW. Returns the credit.
 * W-2588: `wholePayment` (the take-back void only) moves the WHOLE row: the excess must equal the row's own amount.
 */
export async function moveInvoiceExcessToCreditInTx(
  tx: any,
  ctx: { user: RecorderUser; tenantId: string | null; timeZone: string | null },
  move: PlannedExcessMove,
  opts: { wholePayment?: boolean } = {},
): Promise<{ credit: number; status: string }> {
  const inv = await tx.invoice.findUnique({
    where: { id: move.invoiceId },
    select: {
      id: true,
      invoiceNumber: true,
      total: true,
      status: true,
      dueDate: true,
      orderId: true,
      customerId: true,
      paidAt: true,
    },
  });
  const rows = await outsideRows(tx, move.invoiceId);
  const row = rows.find((r) => r.id === move.rowId);
  const paid = roundMoney(rows.reduce((sum, r) => sum + Number(r.amount), 0));
  const total = roundMoney(Number(inv?.total ?? 0));
  const expected = opts.wholePayment
    ? roundMoney(Number(row?.amount ?? 0))
    : roundMoney(paid - total);
  if (!inv || !row || row.status !== "PAID" || expected !== move.excess)
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
      message: fill(UNPROJECTED_CUTTING_MESSAGE, { invoiceNumber: inv?.invoiceNumber }),
    });
  const excess = move.excess;
  await lowerPaymentAmountInTx(
    tx,
    ctx.tenantId,
    paymentAuditActor(ctx.user),
    row,
    roundMoney(Number(row.amount) - excess),
    opts,
  );
  await createAdvanceInTx(
    tx,
    {
      customerId: inv.customerId,
      amount: excess,
      balance: excess,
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
        { type: "Order", id: inv.orderId },
      ],
    },
  );
  const all = await tx.invoicePayment.findMany({ where: { invoiceId: inv.id } });
  const status = statusFromPayments(
    sumConfirmed(all),
    total,
    inv.dueDate,
    inv.status,
    ctx.timeZone,
    "NOT_PAID",
  );
  const paidAt = status === "PAID" ? (inv.paidAt ?? new Date()) : null; // PARTIAL: no longer fully paid
  await tx.invoice.update({ where: { id: inv.id }, data: { status, paidAt } });
  return { credit: excess, status };
}
