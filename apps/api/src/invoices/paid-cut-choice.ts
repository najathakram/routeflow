import { ConflictException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { PaidCutChoice, PaidCutChoices } from "@routeflow/types";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { ORDER_CHANGED_DURING_EDIT_MESSAGE } from "../orders/delivered-line-copy";
import { onlinePaymentGroups } from "../payment-requests/online-payment-kind";
import type { PrismaService } from "../prisma/prisma.service";
import { outsideRows, type ExcessMoves, type PlannedExcessMove } from "./excess-to-credit";
import { receiptPaymentIds, receiptStillHoldsCredit } from "./payment-reopen-guard";

/**
 * W-3353: a save leaves an invoice paid past its new total, and the payment may have been typed wrong. The person says
 * which: the rest stays as credit, or the payment goes down to the new total. Reads only; `excess-to-credit.ts` writes.
 */

/** Why the payment's own amount stays, so credit is the only choice. */
export const WHY_PAYMENT_STAYS = {
  ONLINE: "This payment was made online, so its amount stays.",
  AT_BANK: "This check is at the bank, so its amount stays.",
  SPREAD: "This payment covers more than one invoice, so change it on the payment.",
  MORE: "There is more than one payment, so change the wrong one on the payment.",
  LEFT_CREDIT: "This payment already left credit, so its amount stays.",
  TO_ZERO: "A payment can't be changed to 0.00, so its amount stays.",
  NO_RIGHT: "You can leave credit. Changing a payment needs the Finance permission.",
} as const;

export type PaidCutAnswer = PaidCutChoice & { mayCorrect: boolean };

/** The answer an office person sent, with their FINANCE right (read before the transaction); a driver's is not taken. */
export async function paidCutAnswerOf(
  prisma: unknown,
  user: Partial<JwtPayload> | undefined,
  choice: PaidCutChoice | undefined,
): Promise<PaidCutAnswer | undefined> {
  if (!choice || (user?.role !== UserRole.TENANT_ADMIN && user?.role !== UserRole.OPERATOR)) return;
  const permissions = new OperatorPermissionsService(prisma as PrismaService);
  const mayCorrect =
    choice.answer === "PAYMENT" && (await permissions.hasAny(user as JwtPayload, ["FINANCE"]));
  return { ...choice, mayCorrect };
}

/** What can be done with the excess the judge collected. It already left out run, till, unconfirmed and walk-in money. */
export async function paidCutChoices(
  db: any,
  moves: ReadonlyArray<Pick<PlannedExcessMove, "invoiceId" | "excess">>,
  mayCorrect: boolean,
): Promise<PaidCutChoices> {
  const credit = roundMoney(moves.reduce((sum, m) => sum + m.excess, 0));
  const only = (why: keyof typeof WHY_PAYMENT_STAYS) => ({
    credit,
    whyNot: WHY_PAYMENT_STAYS[why],
  });
  const [{ invoiceId }] = moves;
  const [payment, ...others] = await outsideRows(db, invoiceId);
  if (moves.length > 1 || others.length > 0) return only("MORE");
  if ((await receiptPaymentIds(db, payment)).length > 1) return only("SPREAD");
  if ((await onlinePaymentGroups(db, [payment.paymentGroupId])).size > 0) return only("ONLINE");
  if ((payment.checkStatus ?? "RECORDED") !== "RECORDED") return only("AT_BANK");
  if (await receiptStillHoldsCredit(db, payment)) return only("LEFT_CREDIT");
  const from = roundMoney(Number(payment.amount));
  const to = roundMoney(from - credit);
  if (to < 0.01) return only("TO_ZERO");
  if (!mayCorrect) return only("NO_RIGHT");
  return { credit, correctPayment: { invoiceId, paymentId: payment.id, from, to } };
}

/**
 * Under the lock, just before the money moves: is the payment lowered with no credit made? Only when the answer names
 * the very payment and figures that still hold. Else nothing is saved and the person is asked again, never given credit.
 */
export async function correctsPayment(
  tx: any,
  { answer, pending }: Pick<ExcessMoves, "answer" | "pending">,
): Promise<boolean> {
  if (answer?.answer !== "PAYMENT") return false;
  if (pending.length === 0)
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message: ORDER_CHANGED_DURING_EDIT_MESSAGE,
    });
  const choices = await paidCutChoices(tx, pending, answer.mayCorrect);
  const now = choices.correctPayment;
  if (now?.paymentId === answer.paymentId && now?.from === answer.from && now?.to === answer.to)
    return true;
  throw new ConflictException({ ...pending[0].body, choices });
}
