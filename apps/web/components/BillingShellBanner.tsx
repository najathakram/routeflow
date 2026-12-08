"use client";

import * as React from "react";
import { usePathname, useSearchParams } from "next/navigation";
import { Info } from "lucide-react";
import type { SubscriptionView } from "@routeflow/types";
import { Button, cn } from "@routeflow/ui/web";
import { PayNowConfirm } from "@/components/billing/PayNowConfirm";
import { ReadOnlyBanner } from "@/components/ReadOnlyBanner";
import { SubscriptionStrip } from "@/components/SubscriptionStrip";
import { PaymentDueBanner } from "@/components/PaymentDueBanner";
import { usePaymentDue } from "@/lib/api/payment-due";
import { usePaidTransition } from "@/lib/billing-paid-notice";
import { isStripeReturn } from "@/lib/checkout-return";
import {
  bannerRoleOf,
  isTrialEndedView,
  ownsBillingBanner,
  payNowOffer,
  paymentDueSlot,
  subscriptionBannerState,
  type BannerState,
} from "@/lib/subscription-banner-state";

/**
 * The dashboard shell's one billing slot (SA-733r6 / B4). A workspace that owes an invoice (grace, last day,
 * paused) or whose card is about to expire gets the billing strip; every other read-only reason (trial ended,
 * cancelled) keeps the existing ReadOnlyBanner. Buyers and drivers never reach this (the shell only reads the
 * subscription for staff) and `bannerRoleOf` returns null for them anyway.
 */
const SHOWN_KEY = "rf.billing.strip-shown";
const shownKey = (scope: string | null) => `${SHOWN_KEY}.${scope ?? "unknown"}`;

/**
 * Reserves the strip's height while the subscription read is still loading, but ONLY for a viewer who had a strip
 * on their previous load (a per-viewer hint in storage): a content jump when the strip appears late is a layout
 * shift, and a permanent blank gap for every healthy workspace would be worse. Same minimum heights as the strip (which now wraps).
 */
export function BillingStripReserve({ scope }: { scope: string | null }) {
  const [reserve] = React.useState(() => {
    try {
      return !!scope && window.localStorage.getItem(shownKey(scope)) === "1";
    } catch {
      return false;
    }
  });
  if (!reserve) return null;
  return (
    <div
      data-testid="subscription-strip-reserve"
      aria-hidden="true"
      className="min-h-8 shrink-0 md:min-h-9"
    />
  );
}

/**
 * AUTOPAY-1 W1 (item 2): a trial past its end, offered Pay now. The admin's Pay now opens the confirm (the server's terms);
 * staff read the ask line and get no control.
 */
function TrialEndedStrip({
  view,
  state,
  hideAction,
}: {
  view: SubscriptionView;
  state: BannerState;
  /** On the Billing page, which has its own Pay now: the strip says the sentence only (one Pay now on screen). */
  hideAction: boolean;
}) {
  const [open, setOpen] = React.useState(false);
  const admin = state.action?.intent === "pay-now" && !hideAction;
  return (
    <div
      data-testid="subscription-strip"
      data-state={state.kind}
      role="status"
      className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-2 gap-y-1 bg-amber-50 px-3 py-1.5 text-[13px] text-amber-900 ring-1 ring-amber-200 md:min-h-9 md:px-4 md:text-sm"
    >
      <Info className="mt-0.5 h-4 w-4 shrink-0 self-start" aria-hidden="true" />
      <p className="min-w-0 flex-1 basis-[12rem] break-words">{state.copy}</p>
      {admin && view.selfPay && (
        <>
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <Button
              size="sm"
              variant="secondary"
              className={cn("min-h-[44px] min-w-[44px] flex-1 sm:flex-none")}
              onClick={() => setOpen(true)}
            >
              {state.action?.label}
            </Button>
          </div>
          <PayNowConfirm
            open={open}
            onClose={() => setOpen(false)}
            selfPay={view.selfPay}
            isAdmin
          />
        </>
      )}
    </div>
  );
}

function rememberStrip(scope: string | null, shown: boolean) {
  if (!scope) return;
  try {
    if (shown) window.localStorage.setItem(shownKey(scope), "1");
    else window.localStorage.removeItem(shownKey(scope));
  } catch {
    /* storage unavailable: no reservation next time */
  }
}

export function BillingShellBanner({
  view,
  userRole,
  scope,
}: {
  view: SubscriptionView;
  userRole: string | undefined;
  /** The workspace this viewer is in (tenant slug): scopes every per-viewer memory so a switch never leaks. */
  scope: string | null;
}) {
  usePaidTransition(view, scope);
  const onBillingPage = usePathname()?.startsWith("/settings/billing") ?? false;
  const role = bannerRoleOf(userRole);
  // Row 542: the server's "payment due" read; staff only (the endpoint's own role gate).
  const { data: serverDue } = usePaymentDue({ enabled: role !== null });
  // Back from Stripe (`?paid=1`): an ACH payment is "processing" and the server can still say due for a while, so
  // the banner stays out of the way until the param is gone.
  const justPaid = isStripeReturn(useSearchParams());
  const paymentDue = justPaid ? undefined : serverDue;
  const state =
    role && (ownsBillingBanner(view) || view.status === "ACTIVE" || isTrialEndedView(view))
      ? subscriptionBannerState(view, role)
      : null;
  const showing =
    !!state?.inShell ||
    (!!state && ["payment-due", "card-reminder"].includes(paymentDueSlot(state, paymentDue)));
  React.useEffect(() => rememberStrip(scope, showing), [scope, showing]);
  if (role && state) {
    const slot = paymentDueSlot(state, paymentDue);
    if (slot === "payment-due") {
      return (
        <PaymentDueBanner
          mode="payment-due"
          due={paymentDue}
          role={role}
          hideBillingLink={onBillingPage}
        />
      );
    }
    if (slot === "card-reminder") {
      return (
        <PaymentDueBanner
          mode="card-reminder"
          due={paymentDue}
          role={role}
          hideBillingLink={onBillingPage}
        />
      );
    }
    if (slot === "failed-renewal") {
      return (
        <PaymentDueBanner
          mode="failed-renewal"
          role={role}
          view={view}
          dismiss={state.dismiss}
          // the Billing page's own card keeps the one Pay button (W-1812)
          payAction={onBillingPage ? null : state.cardPay}
          hideBillingLink={onBillingPage}
        />
      );
    }
    // W1: the catch-up banner above owns the slot when it shows (the two never render together)
    if (state.kind === "trial-ended")
      return <TrialEndedStrip view={view} state={state} hideAction={onBillingPage} />;
    return state.inShell ? (
      <SubscriptionStrip view={view} role={role} state={state} hideBillingLink={onBillingPage} />
    ) : null;
  }
  if (ownsBillingBanner(view)) return null; // never "Choose a plan" while an invoice is owed
  return (
    <ReadOnlyBanner
      status={view.status}
      readOnlyReason={view.readOnlyReason}
      overdueAmount={view.openInvoiceAmount}
      billingContactEmail={view.billingContactEmail}
      isAdmin={userRole === "TENANT_ADMIN"}
      // fix 1 S8: the Billing page's own Pay now is the one on screen
      hideAction={
        onBillingPage &&
        (view.readOnlyReason !== "trial_expired" ||
          payNowOffer(view, userRole === "TENANT_ADMIN") === "pay-now")
      }
      selfPay={view.selfPay}
      compact
    />
  );
}
