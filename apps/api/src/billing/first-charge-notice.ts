import { TenantStatus } from "@prisma/client";
import { toCents } from "@routeflow/pricing";
import { BRAND } from "../common/brand";
import { routeflowNotice } from "../email/routeflow-mail";
import { type BillingEmailTemplate, billingSettingsUrl } from "./billing-notification.templates";
import { noticeDeadlineDay, usd } from "./payment-due-notice";

/** W-2917 P3 (pure, no IO): the mails of a card that is charged later: when it is saved, and 7 days and 1 day before. */
export type FirstChargeStage = "SAVED" | "7D" | "1D";

export interface FirstChargeFacts {
  stage: FirstChargeStage;
  stripeSubId: string;
  chargeAt: Date;
  /** Dollars, from Stripe's own preview of that invoice. */
  amount: number;
  /** null for a bank account, or when Stripe did not say. */
  last4: string | null;
  /** false when a month was already paid (with the card, or by hand): then it is the next charge, not the first. */
  first: boolean;
  /** The business's status: it decides who can stop the charge, and whether the Billing page opens at all. */
  status: string;
}

/** The saved mail goes once per card subscription, the two reminders once per charge date (a moved date warns again). */
export const firstChargeClaim = (f: FirstChargeFacts) => ({
  milestone: `CARD_CHARGE_${f.stage}`,
  key: f.stage === "SAVED" ? f.stripeSubId : f.chargeAt.toISOString(),
});

export function firstChargeEmail(
  f: FirstChargeFacts & { businessName: string; zone: string },
): BillingEmailTemplate {
  const day = noticeDeadlineDay(f.chargeAt, f.zone);
  const which = f.first ? "first" : "next";
  const heading = f.stage === "SAVED" ? "Card added" : `Your ${which} charge is on ${day}`;
  // the Billing page has no Cancel for a read-only business, and never opens for a suspended or cancelled one
  const refused = f.status === TenantStatus.SUSPENDED || f.status === TenantStatus.CANCELLED;
  const support = refused || f.status === TenantStatus.READ_ONLY;
  return routeflowNotice({
    subject: `${heading} — ${f.businessName}`,
    heading,
    lines: [
      [
        `Your ${which} charge is `,
        { b: usd(toCents(f.amount)) },
        " on ",
        { b: day },
        f.last4 ? `, to the card ending in ${f.last4}.` : ", to the payment method you saved.",
        " After that, you pay every month on the 1st.",
      ],
      support
        ? `To stop it, contact ${BRAND.name} support before that day.`
        : "To stop it, open Billing and cancel your plan before that day.",
    ],
    ...(!refused && { cta: { label: "Open Billing", url: billingSettingsUrl() } }),
    why: `You are getting this because you manage this ${BRAND.name} account's billing.`,
  });
}
