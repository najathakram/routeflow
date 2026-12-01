import { fromCents } from "@routeflow/pricing";
import { BRAND } from "../common/brand";
import { routeflowNotice } from "../email/routeflow-mail";
import type { BillingEmailTemplate } from "./billing-notification.templates";
import type { PaymentNoticeFacts } from "./payment-due.service";

/**
 * AUTOPAY-1 PR-N1 (pure): the stage, the claim and the words of the "pay / add your card" email. Every figure comes
 * from `PaymentDueService.noticeFacts()` at send time; the hold date is the plan's `termsHoldUntil`, never a fixed day.
 */
export const PAYMENT_NOTICE_REMINDER_LEAD_MS = 72 * 3600_000;
export const PAYMENT_NOTICE_BATCH = 200;

export interface PaymentNotice {
  stage: "due" | "card_needed";
  /** Inside the 72 h before the hold date: its own claim, so it goes once after the first email. */
  reminder: boolean;
}

/** One notice per read: the reminder inside the 72 h before the hold date, nothing once it has passed. */
export function noticeStage(f: PaymentNoticeFacts, now: Date): PaymentNotice | null {
  const left = f.termsHoldUntil.getTime() - now.getTime();
  if (left <= 0) return null;
  return {
    stage: f.view.due ? "due" : "card_needed",
    reminder: left <= PAYMENT_NOTICE_REMINDER_LEAD_MS,
  };
}

/** `PAYMENT_NOTICE:<stage>[:reminder]` per anchor and amount: a re-plan or a fee change is a new notice. */
export function noticeClaim(n: PaymentNotice, f: PaymentNoticeFacts) {
  return {
    milestone: `PAYMENT_NOTICE:${n.stage}${n.reminder ? ":reminder" : ""}`,
    key: `${f.anchorAt.toISOString()}:${f.view.due ? f.view.amountCents : 0}`,
  };
}

const usd = (cents: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(fromCents(cents));

export function paymentNoticeEmail(p: {
  notice: PaymentNotice;
  facts: PaymentNoticeFacts;
  businessName: string;
  dateFor: (d: Date) => string;
  billingUrl: string;
}): BillingEmailTemplate {
  const { view } = p.facts;
  const holdOn = p.dateFor(p.facts.termsHoldUntil);
  const chargeOn = p.dateFor(p.facts.anchorAt);
  const due = p.notice.stage === "due";
  const heading = `${p.notice.reminder ? "Reminder: y" : "Y"}our ${due ? "payment is due" : "card is needed"}`;
  return routeflowNotice({
    subject: `${heading} — ${p.businessName}`,
    heading,
    lines: due
      ? [
          [
            "Pay ",
            { b: usd(view.amountCents) },
            ` for your ${view.periodLabel} subscription by `,
            { b: holdOn },
            ` to keep using ${BRAND.name}.`,
          ],
          `Add your card when you pay. ${BRAND.name} then charges it monthly from ${chargeOn}.`,
        ]
      : [
          [
            "Add your card by ",
            { b: holdOn },
            ` to keep ${BRAND.name} running for ${p.businessName}.`,
          ],
          `You won't be charged until ${chargeOn}.`,
        ],
    cta: { label: due ? "Pay now" : "Add card", url: p.billingUrl },
    why: `You are getting this because you manage this ${BRAND.name} account's billing.`,
  });
}
