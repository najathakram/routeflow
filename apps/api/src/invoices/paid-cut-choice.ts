import { ConflictException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { BLOCKING_PAYMENT, roundMoney, sumSignedMoney } from "@routeflow/pricing";
import type { PaidCutChoice, PaidCutChoices } from "@routeflow/types";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { onlinePaymentGroups } from "../payment-requests/online-payment-kind";
import type { PrismaService } from "../prisma/prisma.service";
import { outsideRows, type ExcessMoves, type PlannedExcessMove } from "./excess-to-credit";
import { receiptPaymentIds, receiptStillHoldsCredit } from "./payment-reopen-guard";

/**
 * W-3353: a save leaves an invoice paid past its new total, and the payment may have been typed wrong. The person says
 * which: the rest stays as credit, or the payment goes down to the new total. Reads only; `excess-to-credit.ts` writes.
 */

/** The same words as in `@routeflow/types`, which the built API cannot load (pinned by paid-cut-choice.spec.ts). */
const PAYMENTS_CHANGED =
  "The payments on this invoice changed, so nothing was saved. Choose again.";

/** Why the payment's own amount stays, so credit is the only choice. */
export const WHY_PAYMENT_STAYS = {
  ONLINE: "This payment was made online, so its amount stays.",
  AT_BANK: "This check is at the bank, so its amount stays.",
  SPREAD: "This payment covers more than one invoice, so change it on the payment.",
  MORE: "There is more than one payment, so change the wrong one on the payment.",
  SPREAD_NO_RIGHT:
    "This payment covers more than one invoice. If it is wrong, ask someone who can change payments.",
  MORE_NO_RIGHT:
    "There is more than one payment. If one is wrong, ask someone who can change payments.",
  LEFT_CREDIT: "This payment already left credit, so its amount stays.",
  TO_ZERO: "A payment can't be changed to 0.00, so its amount stays.",
  NO_RIGHT: "You can leave credit. Changing a payment needs the Finance permission.",
} as const;

/** With no `answer` nothing was chosen; the right still says what the person may be offered. */
export type PaidCutAnswer = Partial<PaidCutChoice> & { mayCorrect: boolean };

/** The answer an office person sent, with their FINANCE right (read before the transaction); a driver's is not taken. */
export async function paidCutAnswerOf(
  prisma: unknown,
  user: Partial<JwtPayload> | undefined,
  choice: Partial<PaidCutChoice> | undefined,
): Promise<PaidCutAnswer | undefined> {
  if (!choice || (user?.role !== UserRole.TENANT_ADMIN && user?.role !== UserRole.OPERATOR)) return;
  const permissions = new OperatorPermissionsService(prisma as PrismaService);
  // credit with no amount is never asked again, so its right isn't read
  const mayCorrect =
    (choice.answer !== "CREDIT" || choice.credit != null) &&
    (await permissions.hasAny(user as JwtPayload, ["FINANCE"]));
  return { ...choice, mayCorrect };
}

const creditOf = (moves: ReadonlyArray<Pick<PlannedExcessMove, "excess">>) =>
  roundMoney(moves.reduce((sum, m) => sum + m.excess, 0));

/** What can be done with the excess the judge collected. It already left out run, till, unconfirmed and walk-in money. */
export async function paidCutChoices(
  db: any,
  moves: ReadonlyArray<Pick<PlannedExcessMove, "invoiceId" | "excess">>,
  mayCorrect: boolean,
): Promise<PaidCutChoices> {
  const credit = creditOf(moves);
  const only = (why: keyof typeof WHY_PAYMENT_STAYS) => ({
    credit,
    whyNot: WHY_PAYMENT_STAYS[why],
  });
  const [{ invoiceId }] = moves;
  const [payment, ...others] = await outsideRows(db, invoiceId);
  if (moves.length > 1 || others.length > 0) return only(mayCorrect ? "MORE" : "MORE_NO_RIGHT");
  const live = await receiptPaymentIds(db, payment, BLOCKING_PAYMENT); // a voided part no longer counts
  if (live.length > 1) return only(mayCorrect ? "SPREAD" : "SPREAD_NO_RIGHT");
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
 * the very payment and figures that still hold; credit that names its amount must still be that amount. Else nothing is
 * saved and the person is asked again, never given other credit.
 * A save that `asks` and has no answer is asked here for the first time. With nothing over, no payment moves and nothing
 * is refused.
 */
export async function correctsPayment(
  tx: any,
  {
    answer,
    pending,
    asks,
    moved,
  }: Pick<ExcessMoves, "answer" | "pending" | "asks"> & Partial<Pick<ExcessMoves, "moved">>,
): Promise<boolean> {
  const first = asks && !answer?.answer;
  const credit = answer?.answer === "CREDIT";
  if (pending.length === 0 || (!answer?.answer && !first)) return false;
  if (credit && (answer.credit == null || answer.credit === creditOf(pending))) return false;
  const choices = await paidCutChoices(tx, pending, !!answer?.mayCorrect);
  const now = choices.correctPayment;
  const same = (key: "paymentId" | "from" | "to") => now?.[key] === answer?.[key];
  if (!first && !credit && same("paymentId") && same("from") && same("to")) return true;
  const back = sumSignedMoney([...(moved?.values() ?? [])].map((m) => m.creditReturned ?? 0));
  if (back) choices.creditReturned = back;
  const message = (!credit && choices.whyNot) || PAYMENTS_CHANGED;
  if (!first && message === PAYMENTS_CHANGED) choices.changed = true;
  const body = { ...pending[0].body };
  // over on more than one invoice: the sentence and the credit are about all of them
  if (pending.length > 1)
    for (const k of ["paid", "projectedTotal", "excess"])
      body[k] = sumSignedMoney(pending.map((m) => Number(m.body[k] ?? 0)));
  throw new ConflictException({ ...body, ...(first ? {} : { message }), choices });
}
