/**
 * AUTOPAY-1 W1 (items 1-2): who is offered Pay now, and the trial-ended banner. The server's verdict (`selfPay.eligible`)
 * decides; never a reason string alone, never the browser's clock.
 */
import type { PaymentDueView, SelfPayView, SubscriptionView } from "@routeflow/types";
import {
  addsCardInTrial,
  ASK_ADMIN_TO_PAY,
  isTrialEndedView,
  payNowOffer,
  paymentDueSlot,
  subscriptionBannerState,
} from "./subscription-banner-state";
import { checkoutShownOf } from "./payment-due";

const selfPay = (over: Partial<SelfPayView> = {}): SelfPayView => ({
  eligible: true,
  reason: "trial_expired",
  planKey: "STARTER",
  planName: "Starter",
  monthly: 99,
  addons: [],
  firstFullChargeAt: "2027-01-01T12:00:00.000Z",
  ...over,
});
/** What `selfPayForViewer` sends a non-admin for an eligible business (S5): masked, with the business's reason. */
const staffPay = (offerReason: SelfPayView["reason"]): SelfPayView =>
  selfPay({ eligible: false, reason: "not_admin", offerReason });

const view = (over: Partial<SubscriptionView> = {}): SubscriptionView =>
  ({
    planKey: "STARTER",
    planName: "Starter",
    status: "TRIAL",
    cycle: "MONTHLY",
    monthlyPrice: 99,
    annualPrice: null,
    isCustom: false,
    renewalAt: null,
    cancelAtPeriodEnd: false,
    downgradeToPlanKey: null,
    downgradeEffectiveAt: null,
    trialEndsAt: "2026-11-20T12:00:00.000Z",
    addons: [],
    flags: [],
    paymentRequired: false,
    ...over,
  }) as SubscriptionView;

describe("W1.1 payNowOffer keys on selfPay.eligible, never on the reason", () => {
  it.each(["trial_expired", "lite_payment_due", "active_no_card"] as const)(
    "eligible (%s): an admin gets pay-now; staff's server-shaped view gets ask-admin",
    (reason) => {
      expect(payNowOffer(view({ selfPay: selfPay({ reason }) }), true)).toBe("pay-now");
      expect(payNowOffer(view({ selfPay: staffPay(reason) }), false)).toBe("ask-admin");
    },
  );

  it("F9: the server's staff view (not_admin, offerReason) asks the admin; a support session is offered nothing", () => {
    const staff = view({ selfPay: staffPay("trial_expired") });
    expect(payNowOffer(staff, false)).toBe("ask-admin");
    expect(isTrialEndedView(staff)).toBe(true);
    expect(subscriptionBannerState(staff, "staff").copy).toBe(
      "Your trial has ended. Ask your account admin to pay.",
    );
    const support = view({
      selfPay: selfPay({
        eligible: false,
        reason: "support_session",
        offerReason: "trial_expired",
      }),
    });
    expect(payNowOffer(support, true)).toBeNull();
    expect(payNowOffer(support, false)).toBeNull();
    expect(isTrialEndedView(support)).toBe(false);
  });

  it("a cancelled trial the server offers Pay now is offered it (today's trial_expired-only check missed it)", () => {
    const v = view({
      status: "READ_ONLY",
      readOnlyReason: "trial_cancelled",
      selfPay: selfPay({ reason: "trial_expired" }),
    });
    expect(payNowOffer(v, true)).toBe("pay-now");
  });

  it("not eligible, even with the trial_expired reason: nobody is offered Pay now", () => {
    const v = view({ selfPay: selfPay({ eligible: false, reason: "trial_expired" }) });
    expect(payNowOffer(v, true)).toBeNull();
    expect(payNowOffer(v, false)).toBeNull();
  });

  it("no selfPay (an older server): null, so every caller keeps today's action", () => {
    expect(payNowOffer(view(), true)).toBeNull();
    expect(payNowOffer(null, true)).toBeNull();
  });
});

describe("W1.2 the trial-ended banner", () => {
  it("TRIAL, eligible, trial_expired: an amber strip with Pay now for an admin", () => {
    const v = view({ selfPay: selfPay() });
    expect(isTrialEndedView(v)).toBe(true);
    const s = subscriptionBannerState(v, "admin");
    expect(s.kind).toBe("trial-ended");
    expect(s.inShell).toBe(true);
    expect(s.action).toEqual({ label: "Pay now", intent: "pay-now" });
    expect(s.copy).toBe("Your trial has ended. Pay to keep using RouteFlow."); // S6, the record's copy
  });

  it("staff (the server's not_admin view) read the ask line and get no control", () => {
    const s = subscriptionBannerState(view({ selfPay: staffPay("trial_expired") }), "staff");
    expect(s.kind).toBe("trial-ended");
    expect(s.action).toBeNull();
    expect(s.copy).toContain(ASK_ADMIN_TO_PAY);
  });

  it("never the browser's clock: a past trialEndsAt with no eligible selfPay is no banner", () => {
    const past = view({ trialEndsAt: "2020-01-01T00:00:00.000Z" });
    expect(isTrialEndedView(past)).toBe(false);
    expect(subscriptionBannerState(past, "admin").kind).toBe("none");
    const notEligible = view({ selfPay: selfPay({ eligible: false }) });
    expect(subscriptionBannerState(notEligible, "admin").kind).toBe("none");
  });

  it("an eligible TRIAL with another reason (a trial still running) is no banner", () => {
    const running = view({ selfPay: selfPay({ reason: "trial_active" }) });
    expect(subscriptionBannerState(running, "admin").kind).toBe("none");
  });

  it("precedence: a payable catch-up owns the one slot; the trial-ended strip and it never both show", () => {
    const s = subscriptionBannerState(view({ selfPay: selfPay() }), "admin");
    const due = { due: true, amountCents: 9900 } as PaymentDueView;
    expect(paymentDueSlot(s, due)).toBe("payment-due");
    expect(paymentDueSlot(s, null)).toBe("strip");
  });
});

describe("W1.5 checkoutShownOf copies the shown fields verbatim (fix 1 S3: the lines too)", () => {
  const LINES = [
    { name: "Core", quantity: 1, monthly: 98.5 },
    { name: "Forecasting", quantity: 2, monthly: 25 },
  ];

  it("monthly, firstFullChargeAt and the lines as sent, no rounding, never rebuilt", () => {
    const shown = checkoutShownOf(selfPay({ monthly: 98.5, checkoutLines: LINES }));
    expect(shown).toEqual({
      monthly: 98.5,
      firstFullChargeAt: "2027-01-01T12:00:00.000Z",
      checkoutLines: LINES,
    });
  });

  it("nulls stay null; no lines post an empty list (the confirm showed none)", () => {
    expect(
      checkoutShownOf(selfPay({ monthly: null, firstFullChargeAt: null, checkoutLines: null })),
    ).toEqual({
      monthly: null,
      firstFullChargeAt: null,
      checkoutLines: [],
    });
  });
});

it("W-3011: an ended trial never offers the trial's card step, whatever a fresher read says", () => {
  const selfPay = { eligible: true, reason: "trial_expired", chargesToday: 0 };
  expect(addsCardInTrial({ selfPay } as never)).toBe(false);
});
