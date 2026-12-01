import { fromCents } from "@routeflow/pricing";
import { BRAND } from "../common/brand";
import { type BuiltEmail, routeflowNotice } from "../email/routeflow-mail";
import type { PaymentNoticeFacts } from "./payment-due.service";

/**
 * AUTOPAY-1 PR-N1 (pure): the stage, the claim and the words of the "pay / add your card" email. Every figure comes
 * from `PaymentDueService.noticeFacts()` at send time; the hold date is the plan's `termsHoldUntil`, never a fixed day.
 */
export const PAYMENT_NOTICE_REMINDER_LEAD_MS = 72 * 3600_000;
export const PAYMENT_NOTICE_BATCH = 200;

export type PaymentNoticeStage = "due" | "due_reminder" | "card_needed" | "card_needed_reminder";

/** One stage per read: the reminder inside the 72 h before the hold date, nothing once it has passed. */
export function noticeStage(f: PaymentNoticeFacts, now: Date): PaymentNoticeStage | null {
  const left = f.holdUntil.getTime() - now.getTime();
  if (left <= 0) return null;
  return left <= PAYMENT_NOTICE_REMINDER_LEAD_MS ? `${f.kind}_reminder` : f.kind;
}

/** Claim per tenant, stage, anchor and amount: a re-plan or a fee change is a new notice; a re-run is not. */
export function noticeClaim(stage: PaymentNoticeStage, f: PaymentNoticeFacts) {
  return {
    milestone: `PAYMENT_NOTICE:${stage}`,
    key: `${f.anchorAt.toISOString()}:${f.amountCents}`,
  };
}

const day = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone,
  }).format(d);
const usd = (cents: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(fromCents(cents));

export function paymentNoticeEmail(p: {
  stage: PaymentNoticeStage;
  facts: PaymentNoticeFacts;
  businessName: string;
  timeZone: string;
  billingUrl: string;
}): BuiltEmail {
  const { facts: f } = p;
  const holdOn = day(f.holdUntil, p.timeZone);
  const chargeOn = day(f.anchorAt, p.timeZone);
  const reminder = p.stage.endsWith("_reminder") ? "Reminder: " : "";
  const due = f.kind === "due";
  const heading = `${reminder}${due ? "your payment is due" : "add your card"}`;
  return routeflowNotice({
    subject: `${heading.charAt(0).toUpperCase()}${heading.slice(1)} — ${p.businessName}`,
    heading: `${heading.charAt(0).toUpperCase()}${heading.slice(1)}`,
    lines: due
      ? [
          [
            "Pay ",
            { b: usd(f.amountCents) },
            ` for your ${f.periodLabel} subscription by `,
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
