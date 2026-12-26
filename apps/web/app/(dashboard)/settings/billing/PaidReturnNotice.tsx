"use client";

import * as React from "react";
import { CheckCircle2, Clock } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { Button } from "@routeflow/ui/web";
import { useFinishCheckout, useSubscription } from "@/lib/api/billing";
import { isCheckoutCancelled, isStripeReturn } from "@/lib/checkout-return";
import { formatChargeDate } from "@/lib/payment-due";
import { useTenantTimeZoneQuery } from "@/lib/tenant-timezone";

type Outcome = "processing" | "received" | "failed" | "checking";

/** B1256: only the server's own billing state decides the wording; a bank debit still settling is never "received". */
function outcomeOf(
  sub:
    | { billingState?: string; paymentProcessing?: boolean; pastDueInvoiceId?: string | null }
    | undefined,
): Outcome {
  if (!sub) return "checking";
  if (sub.paymentProcessing === true || sub.billingState === "processing") return "processing";
  if (sub.billingState === "current") return "received";
  if (sub.billingState === "overdue" && sub.pastDueInvoiceId) return "failed";
  return "checking";
}

const POLL_MS = 15_000;
const POLL_CAP_MS = 5 * 60_000;

const COPY: Record<Outcome, string> = {
  processing: "Your payment is processing. Your bank hasn't cleared it yet.",
  received: "Payment received.",
  failed: "Your last payment didn't go through.",
  checking: "Checking your payment. This can take a few minutes.",
};

/**
 * Row 542: Stripe sends an admin back to `/settings/billing?paid=1` after paying the amount due. A plain, dismissible
 * notice; the shell hides the payment-due banner while `?paid=1` is present (the payment can still be processing).
 * SA-801: a card add (nothing charged) returns with `&card=1` and must never say "Payment received".
 * B1256 / Row 623: the wording follows the subscription's server-derived billing state (processing, received, failed,
 * or neutral while it loads), re-read every 15 s until it settles, for at most 5 minutes.
 * SA-1154: the embedded form returns with a same-route push, so navigation does not remount the notice. It is keyed on
 * the return query, so each return starts fresh: its own 5-minute window and a dismissal that does not carry over.
 */
export function PaidReturnNotice() {
  const params = useSearchParams();
  const returnKey = ["paid", "card", "checkout"]
    .map((k) => `${k}=${params?.get(k) ?? ""}`)
    .join("&");
  return <PaidReturnNoticeBody key={returnKey} />;
}

/**
 * True on a return from Stripe for the 5 minutes we wait for its message. A timer redraws a page nobody touches, so
 * "saving" ends and whatever it hid comes back.
 */
export function useConfirmWindow(): boolean {
  const params = useSearchParams();
  const key = isStripeReturn(params) ? String(params) : null;
  const [over, setOver] = React.useState<string | null>(null);
  React.useEffect(() => {
    if (!key) return;
    setOver(null);
    const timer = setTimeout(() => setOver(key), POLL_CAP_MS);
    return () => clearTimeout(timer);
  }, [key]);
  return key != null && over !== key;
}

function PaidReturnNoticeBody() {
  const params = useSearchParams();
  const [hidden, setHidden] = React.useState(false);
  const paid = isStripeReturn(params);
  const cancelled = isCheckoutCancelled(params);
  const cardAdded = params?.get("card") === "1";
  const startedAt = React.useRef(Date.now());
  const { mutate: finishCheckout } = useFinishCheckout();
  // W-2917: once per return (the body is keyed on the return query). The server finds the payment; nothing is sent.
  React.useEffect(() => {
    if (paid) finishCheckout();
  }, [paid, finishCheckout]);
  // 706: poll only on the Stripe return (`?paid=1`, not a card add) and give up after POLL_CAP_MS, so an unknown
  // state cannot refetch the subscription forever; past the cap the neutral "checking" wording stays.
  const { data } = useSubscription({
    refetchInterval: (q) => {
      if (!paid || Date.now() - startedAt.current > POLL_CAP_MS) return false;
      // W-2917 P3: a card added in the trial is confirmed when the trial becomes the plan
      if (q.state.data?.status === "TRIAL") return POLL_MS;
      if (cardAdded) return false;
      const o = outcomeOf(q.state.data);
      return o === "processing" || o === "checking" ? POLL_MS : false;
    },
  });
  const tz = useTenantTimeZoneQuery(cardAdded);
  const confirming = useConfirmWindow();
  if (hidden || (!paid && !cancelled)) return null;
  const firstCharge = data?.firstChargeAt && formatChargeDate(data.firstChargeAt, tz.zone ?? "UTC");
  const cardCopy = firstCharge
    ? `Card added. First charge ${firstCharge}.`
    : "Card added. It can take a few minutes to confirm.";
  if (!paid) {
    // `?checkout=cancelled`: nothing was charged. One neutral line; the Pay control stays ready.
    return (
      <div
        role="status"
        className="flex items-center justify-between gap-2 rounded-lg bg-slate-50 px-4 py-3 text-sm text-slate-700 ring-1 ring-slate-200"
      >
        <span>No payment was made.</span>
        <Button size="sm" variant="ghost" onClick={() => setHidden(true)}>
          OK
        </Button>
      </div>
    );
  }
  const outcome = outcomeOf(data);
  // still TRIAL after a return: Stripe's message about the card is not in yet
  const saving =
    confirming && data?.status === "TRIAL" && outcome !== "processing" && outcome !== "failed";
  const bad = !cardAdded && outcome === "failed";
  const wait = saving || (!cardAdded && (outcome === "processing" || outcome === "checking"));
  const Icon = wait ? Clock : CheckCircle2;
  return (
    <div
      role="status"
      className={
        bad
          ? "flex items-center justify-between gap-2 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 ring-1 ring-red-200"
          : "flex items-center justify-between gap-2 rounded-lg bg-emerald-50 px-4 py-3 text-sm text-emerald-900 ring-1 ring-emerald-200"
      }
    >
      <span className="flex items-center gap-2">
        <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
        {saving
          ? cardAdded
            ? "Saving your card..."
            : "Finishing your payment..."
          : cardAdded
            ? cardCopy
            : COPY[outcome]}
      </span>
      <Button size="sm" variant="ghost" onClick={() => setHidden(true)}>
        OK
      </Button>
    </div>
  );
}
