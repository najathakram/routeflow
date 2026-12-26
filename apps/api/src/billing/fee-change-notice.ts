import { toCents } from "@routeflow/pricing";
import { BRAND } from "../common/brand";
import { type NoticeLine, routeflowNotice } from "../email/routeflow-mail";
import type { BillingEmailTemplate } from "./billing-notification.templates";
import { usd } from "./payment-due-notice";

/**
 * AUTOPAY-1 PR-A4 (pure, no IO): the email a card payer's admins get when the super admin changes the business's fee.
 * The words are the owner's (decision row 14); the figures are what Stripe bills (the push's old and new amount, in
 * dollars). `onDay` is the next-cycle day already printed in the business's zone (`noticeDeadlineDay`), or null.
 */
export interface FeeChangeEmailInput {
  businessName: string;
  /** W-3090: the price now; null = it did not change, or is not known. */
  now: number | null;
  /** The price from the next renewal on. */
  due: number;
  interval: "month" | "year" | null;
  /** Stripe was sent a part-month amount for the plan's price. */
  partMonth: boolean;
  /** The card is known to be live, so the mail may say that it is charged. */
  charged: boolean;
  onDay: string | null;
  /** W-3090: how many coupons still count on the day the new price is charged: the card pays less than that. */
  coupons?: number;
}

export const FEE_CHANGE_SUBJECT = `Your ${BRAND.name} price is changing`;

export function feeChangeEmail(p: FeeChangeEmailInput): BillingEmailTemplate {
  const price = p.interval === "year" ? "yearly price" : "monthly price";
  const figure = (amount: number) => ({ b: usd(toCents(amount)) });
  const from = `From ${p.onDay ?? "your next bill on"}`;
  const statement: NoticeLine =
    p.now == null
      ? [`${from} your ${price} is `, figure(p.due), "."]
      : [
          `Your ${price} is `,
          figure(p.now),
          " now.",
          ...(p.now === p.due ? [] : [` ${from} it's `, figure(p.due), "."]),
        ];
  if (p.coupons)
    statement.push(` That is the price before your coupon${p.coupons > 1 ? "s" : ""}.`);
  else if (p.charged && !p.partMonth)
    statement.push(" Your card is charged the new price automatically.");
  const lines: NoticeLine[] = [
    statement,
    ...(p.partMonth ? ["Your next invoice includes a part-month difference."] : []),
  ];
  return routeflowNotice({
    subject: FEE_CHANGE_SUBJECT,
    heading: FEE_CHANGE_SUBJECT,
    lines,
    why: `You are getting this because ${BRAND.name} changed the fee for ${p.businessName} and you manage its billing.`,
  });
}

/** W-3058: the business undid a scheduled move or cancellation. `line` is the sentence the keep window shows too. */
export function planKeptEmail(
  businessName: string,
  planName: string,
  line: string,
): BillingEmailTemplate {
  return routeflowNotice({
    subject: `You keep ${planName}`,
    heading: `You keep ${planName}`,
    lines: [[line]],
    why: `You are getting this because you manage the billing for ${businessName}.`,
  });
}
