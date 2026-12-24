import type { SelfPayReason, SelfPayView } from "@routeflow/types";
import { READ_ONLY_STATUS, paymentReinstatable } from "./dunning-config";
import { isPayingRow } from "./mrr.service";
import { LIVE_PAYMENTS_CLASS, livePaymentsAllowed, type StripeKeyMode } from "./live-payments-wall";
import {
  INVITE_ONLY_PLAN_SELF_SERVE_CHECKOUT,
  isInviteOnlyPlanKey,
} from "./plan-catalog.constants";
import { seesBillingMoney } from "./subscription-billing-extras";

/**
 * SA-1547 PR-3 (ruling 2026-11-26, section 2): WHO IS OFFERED "Pay now" - the one pure helper every surface and the
 * checkout route read. It returns a coded reason, never a bare boolean.
 *
 * Live: an invited LITE business that is not ACTIVE (today's behaviour), a trial-expired READ_ONLY business
 * (`trial_expired`, `trial_cancelled`), a TRIAL past its end whose expiry the rollout pause holds (AUTOPAY-1 PR-E,
 * the caller's `trialEnded` fact), and ACTIVE with no card while billing.activeNoCardPayNow is on and no RouteFlow
 * invoice is open (AUTOPAY-1 PR-A1), and a TRIAL with days left (W-2917 P3: its card is charged after the trial, trial-first-charge.ts).
 * Not live: a dunning READ_ONLY (keeps the Pay invoice strip), externalPayment (keeps the catch-up banner),
 * a full coupon, a $0 or unpriceable plan.
 *
 * Built from `paymentReinstatable`, `externalPayment`, "no Stripe subscription", `linkPending`, `isPayingRow` and a server
 * price above 0. No I/O and no clock: the caller reads the facts.
 */

/** Every reason, as a runtime list: the `Record` makes a reason added to the shared union fail to compile until it is named here. */
const REASON_SET: Record<SelfPayReason, true> = {
  trial_expired: true,
  lite_payment_due: true,
  trial_active: true,
  active_no_card: true,
  invoiced: true,
  not_self_pay_state: true,
  not_reinstatable: true,
  external_payment: true,
  live_subscription: true,
  link_pending: true,
  not_paying_row: true,
  live_payments_off: true,
  coupon_full: true,
  no_price: true,
  not_admin: true,
  support_session: true,
  unavailable: true,
};
export const SELF_PAY_REASONS = Object.keys(REASON_SET) as SelfPayReason[];

export interface SelfCheckoutFacts {
  status: string;
  readOnlyReason: string | null;
  /** The tenant's class: judged by the live-payments wall's own predicate (never a second copy of the rule). */
  class: string | null;
  /** The Stripe key mode the wall reads (a test key opens every class); defaults to the configured key. */
  keyMode?: StripeKeyMode;
  /** `deletedAt`: `isPayingRow` reads it. */
  deletedAt: Date | null;
  planKey: string | null;
  /** The stored Stripe subscription id (a stale id fails closed: no Pay now; the checkout re-reads Stripe itself). */
  stripeSubId: string | null;
  externalPayment: boolean;
  /** The subscription is billed $0 by a full coupon (`TenantSubscription.couponFull`): unbilled, never paying. */
  couponCoversAll: boolean;
  /** `isLinkPending`: a card or bank payment is still clearing. */
  linkPending: boolean;
  /** The server price (the quoted fee, else the catalog): null when it cannot be priced. */
  monthly: number | null;
  /** AUTOPAY-1 PR-E: `trialEndsAt <= now` on the caller's one captured `now`, billing-status's rule (no clock here). null: no end date. */
  trialEnded: boolean | null;
  /** AUTOPAY-1 PR-A1: billing.activeNoCardPayNow as the caller read it (unknown = false). */
  activeNoCardPayNow: boolean;
  /** AUTOPAY-1 PR-A1: the tenant has an OPEN RouteFlow invoice (the caller's one findFirst). */
  openRfInvoice: boolean;
}

export interface SelfCheckoutVerdict {
  eligible: boolean;
  reason: SelfPayReason;
}

const no = (reason: SelfPayReason): SelfCheckoutVerdict => ({ eligible: false, reason });
const yes = (reason: SelfPayReason): SelfCheckoutVerdict => ({ eligible: true, reason });

/** A trial lock a payment lifts into a paid plan (`trial_expired`, `trial_cancelled`); PR-N2's walk reads it too. */
export const isTrialLock = (status: string, reason: string | null) =>
  status === READ_ONLY_STATUS && (reason === "trial_expired" || reason === "trial_cancelled");

/**
 * R-1483: the tenants a rollout-pause self-cancel claim can apply to. A TRIAL, or the `trial_expired` lock the
 * ordinary expiry gives that same trial once auto-locks are unpaused (the pause leaves `trialEndsAt` alone).
 */
export const pauseCancelCanApply = (status: string, reason: string | null) =>
  status === "TRIAL" || (status === READ_ONLY_STATUS && reason === "trial_expired");

/**
 * #4963 M1 (owner: "Don't email them"): a trial the business cancelled itself, for the plan-notice pre-filter only
 * (Pay and `isTrialLock` are unchanged). Either its own lock, or a trial cancelled while auto-locks were paused:
 * a `pauseCancelCanApply` tenant whose `AUTO_LOCK_PAUSED:trial_cancelled` claim is keyed by its current trial end
 * (`pauseClaimForTrialEnd`, read in a batch).
 */
export const isSelfCancelledTrial = (
  status: string,
  reason: string | null,
  pauseClaimForTrialEnd: boolean,
) =>
  (status === READ_ONLY_STATUS && reason === "trial_cancelled") ||
  (pauseClaimForTrialEnd && pauseCancelCanApply(status, reason));

export function selfCheckoutEligibility(f: SelfCheckoutFacts): SelfCheckoutVerdict {
  // A lock an admin set (or any state a payment may not lift) never takes money we cannot honour (SA-832).
  if (!paymentReinstatable(f.status, f.readOnlyReason)) return no("not_reinstatable");
  if (f.externalPayment) return no("external_payment");
  if (f.linkPending) return no("link_pending");
  if (f.stripeSubId) return no("live_subscription");
  // The class is the wall's call (ruling 7203127751 item 1): never offer Pay now where the wall would refuse the session.
  if (!livePaymentsAllowed(f.class, f.keyMode)) return no("live_payments_off");
  // `isPayingRow` also wants status ACTIVE, which is what the payment will make it, and a PRODUCTION class, which the
  // wall has just judged: judge the other conditions (deleted, plan, full coupon).
  if (
    !isPayingRow(
      { status: "ACTIVE", deletedAt: f.deletedAt, class: LIVE_PAYMENTS_CLASS },
      f.planKey,
      f.couponCoversAll,
    )
  ) {
    return no(f.couponCoversAll ? "coupon_full" : "not_paying_row");
  }
  if (f.monthly == null || !(f.monthly > 0)) return no("no_price");

  // An invited LITE business has no trial: it pays whenever it is not ACTIVE (today's `paymentRequired`).
  if (isInviteOnlyPlanKey(f.planKey) && f.status !== "ACTIVE") {
    return INVITE_ONLY_PLAN_SELF_SERVE_CHECKOUT
      ? yes("lite_payment_due")
      : no("not_self_pay_state");
  }
  // A TRIAL past its end (the expiry held by the rollout pause) pays like a trial-expired lock.
  if (f.status === "TRIAL" && f.trialEnded) return yes("trial_expired");
  // W-2917 P3: with days left the card is added now and charged after the trial; no end date, no first charge to name.
  if (f.status === "TRIAL") return f.trialEnded === null ? no("trial_active") : yes("trial_active");
  if (isTrialLock(f.status, f.readOnlyReason)) return yes("trial_expired");
  // AUTOPAY-1 PR-A1: ACTIVE with no card pays the plan it holds, behind its dark switch; an open RouteFlow invoice is
  // paid as that invoice, never by a second charge here. Every reason above keeps its order (B1517).
  if (f.status === "ACTIVE") {
    if (!f.activeNoCardPayNow) return no("active_no_card");
    if (f.openRfInvoice) return no("invoiced");
    return yes("active_no_card");
  }
  return no("not_self_pay_state");
}

/**
 * What one VIEWER may see of the verdict: only a workspace admin is offered Pay now, and never from a support session
 * (the route is `@NoImpersonation("billing")`, so the button is hidden rather than left to fail with a 403). The plan,
 * price and anchor stay: they are the business's own figures and an operator already reads the plan.
 */
export function selfPayForViewer<T extends SelfPayView<unknown>>(
  view: T,
  viewer: { role: string | null | undefined; impersonated: boolean },
): T {
  if (!view.eligible) return view;
  // W1 fix 1 (S5): a masked verdict keeps the business's reason, so staff are told who can pay (never offered it).
  const offerReason = view.reason;
  if (viewer.impersonated)
    return { ...view, eligible: false, reason: "support_session", offerReason };
  if (!seesBillingMoney(viewer.role))
    return { ...view, eligible: false, reason: "not_admin", offerReason };
  return view;
}
