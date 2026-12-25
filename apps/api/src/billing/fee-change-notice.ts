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
  /** W-3090: null = not known, or not to be named: the mail gives the new price alone. */
  oldAmount: number | null;
  newAmount: number;
  interval: "month" | "year" | null;
  /** Stripe sent `create_prorations`: the change applies today, with a part-month difference. */
  prorated: boolean;
  onDay: string | null;
  /** W-3090: how many coupons still count on the day the new price is charged: the card pays less than `newAmount`. */
  coupons?: number;
}

export const FEE_CHANGE_SUBJECT = `Your ${BRAND.name} price is changing`;

export function feeChangeEmail(p: FeeChangeEmailInput): BillingEmailTemplate {
  const price = p.interval === "year" ? "yearly price" : "monthly price";
  const to = usd(toCents(p.newAmount));
  const beforeCoupon = ` That is the price before your coupon${p.coupons! > 1 ? "s" : ""}.`;
  const from = p.oldAmount == null ? [" "] : [" from ", { b: usd(toCents(p.oldAmount)) }, " "];
  const lines: NoticeLine[] = p.prorated
    ? [
        [
          `Your ${price} `,
          ...(p.oldAmount == null ? ["is now "] : ["changes today", ...from, "to "]),
          { b: to },
          ".",
          p.coupons ? beforeCoupon : "",
        ],
        "Your next invoice includes a part-month difference.",
      ]
    : [
        [
          `Your ${price} changes`,
          ...from,
          "to ",
          { b: to },
          ...(p.onDay ? [" on ", { b: p.onDay }, "."] : [" from your next bill."]),
          p.coupons ? beforeCoupon : " Your card is charged the new price automatically.",
        ],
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
