"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { API_ERROR_CODES } from "@routeflow/types";
import { Check, Loader2, Sparkles } from "lucide-react";
import { Card, Button, Badge, useToast, cn } from "@routeflow/ui/web";
import { checkoutPickConfirmCopy } from "@routeflow/types/plan-pick-copy";
import { fmt, fmtDate } from "@/lib/formatting";
import { checkoutAnchorWindowCopy } from "@/lib/checkout-anchor-window";
import { formatChargeDate } from "@/lib/payment-due";
import { addsCardInTrial } from "@/lib/subscription-banner-state";
import { useTenantTimeZoneQuery } from "@/lib/tenant-timezone";
import { usePageTitle } from "@/lib/page-title-context";
import { ownPriceOf } from "@/lib/plan-money";
import {
  usePlans,
  useRecommendation,
  useSubscription,
  useQuote,
  useSubscribe,
  useUpgrade,
  useDowngrade,
  useResumeSubscription,
  useCreateCheckout,
  dispatchPlanChange,
  type Cycle,
  type PlanDef,
  type QuoteResult,
} from "@/lib/api/billing";

// undefined is a price not read yet; null or empty is a plan with no list price. The catalog sends prices as text.
const money = (v: number | string | null | undefined) => {
  if (v === undefined) return "\u2014";
  if (v === null || v === "") return "Custom";
  const n = Number(v);
  if (Number.isNaN(n)) return "\u2014";
  return Number.isInteger(n) ? `$${n.toLocaleString()}` : fmt(n);
};

/** The sales hand-off already used elsewhere in the app — a CONTACT_SALES quote (a custom
 *  plan on either side) links here instead of posting a plan change. */
const SALES_CONTACT_HREF = "mailto:hello@routeflow.info?subject=Enterprise%20plan%20enquiry";

const ADD_CARD_HREF = "/settings/billing?card=add";

function planLine(p: PlanDef): string[] {
  // Only what is enforced: no plan limits seats, and routes and scans are not capped.
  return [
    p.customersIncluded == null
      ? "Unlimited customers"
      : `${p.customersIncluded} customers included`,
  ];
}

export default function ChoosePlanPage() {
  const { toast } = useToast();
  const plans = usePlans();
  const rec = useRecommendation();
  const subscription = useSubscription();
  const quote = useQuote();
  const subscribe = useSubscribe();
  const upgrade = useUpgrade();
  const downgrade = useDowngrade();
  const resume = useResumeSubscription();
  const checkout = useCreateCheckout();
  // AUTOPAY-1 W2: the first charge day is printed on the business's clock, never the browser's (the payment-due banner's source)
  const tz = useTenantTimeZoneQuery();
  const zone = tz.zone ?? (tz.isError ? "UTC" : null);

  const qc = useQueryClient();
  const [wantedCycle, setCycle] = React.useState<Cycle>("MONTHLY");
  // OB-13: this page renders its own h1, so the top bar renders none.
  const { setTitle } = usePageTitle();
  React.useEffect(() => {
    setTitle("Choose your plan", { pageHasH1: true });
  }, [setTitle]);
  const [selected, setSelected] = React.useState<string | null>(null);
  const [preview, setPreview] = React.useState<QuoteResult | null>(null);
  // AUTOPAY-1 W2: once the server names CHECKOUT, the pick is paid at Stripe, which bills monthly only: the cycle toggle
  // goes, the live cycle reads Monthly, and the cycle effect re-quotes (a failed re-quote clears the preview).
  const [checkoutRoute, setCheckoutRoute] = React.useState(false);
  const applyPreview = React.useCallback((q: QuoteResult) => {
    if (q.change?.action === "CHECKOUT") setCheckoutRoute(true);
    setPreview(q);
  }, []);

  // A failed quote must leave NO preview behind: a stale one still carries the previous
  // plan and action while the cycle toggle has already moved, so the commit body could be
  // a {planKey, cycle} pair the server never quoted. No preview = no commit control.
  // A yearly refusal means the server cannot take a year: drop back to Monthly and refetch the plans, so the
  // offer closes if the server has closed it.
  const fallBackIfYearRefused = React.useCallback(
    (err?: unknown) => {
      const code = (err as { response?: { data?: { code?: string } } } | undefined)?.response?.data
        ?.code;
      if (
        code === API_ERROR_CODES.CHECKOUT_ANNUAL_NOT_SUPPORTED ||
        code === API_ERROR_CODES.ADDON_ANNUAL_NOT_SUPPORTED
      ) {
        setCycle("MONTHLY");
        void qc.invalidateQueries({ queryKey: ["billing", "plans"] });
      }
    },
    [qc],
  );
  const clearPreview = React.useCallback(
    (err?: unknown) => {
      setPreview(null);
      fallBackIfYearRefused(err);
    },
    [fallBackIfYearRefused],
  );

  const catalog = plans.data;
  // A yearly offer shows only when the server says it can take a yearly checkout. Today's API has no such
  // field, so it stays hidden (C1, SA-1304); the live cycle is Monthly whenever the offer is closed.
  const annualOffered = catalog?.annualCheckout === true && !checkoutRoute;
  const cycle: Cycle = annualOffered ? wantedCycle : "MONTHLY";
  const recommended = rec.data?.recommendedPlanKey;

  const pick = (planKey: string, isCustom: boolean) => {
    if (isCustom) {
      toast({ title: "Enterprise is custom", description: "Contact sales for a tailored quote." });
      return;
    }
    setSelected(planKey);
    // the special price may have changed since the page opened; the cards read it from here
    void qc.invalidateQueries({ queryKey: ["billing", "subscription"] });
    quote.mutate({ planKey, cycle }, { onSuccess: applyPreview, onError: clearPreview });
  };

  // Recompute the quote when the cycle toggles for the selected plan.
  React.useEffect(() => {
    if (selected)
      quote.mutate(
        { planKey: selected, cycle },
        { onSuccess: applyPreview, onError: clearPreview },
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cycle]);

  const changeAction = preview?.change?.action ?? "SUBSCRIBE";
  // W-2917 P3: with days left in the trial a pick keeps the trial; the card comes next, on the Billing page
  const keepsTrial = preview?.change?.keepsTrial === true;
  const addCard = addsCardInTrial(subscription.data);
  const isCommitting =
    subscribe.isPending ||
    upgrade.isPending ||
    downgrade.isPending ||
    resume.isPending ||
    checkout.isPending;
  // The plan the tenant is on right now, normalized past legacy aliases server-side.
  // UX guide B10: the server's own answer (the recommendation read) is known on load; the quote's
  // `fromPlanKey` only exists after a pick, so it is the fallback, not the source.
  const currentPlanKey =
    rec.data?.currentPlanKey ?? subscription.data?.planKey ?? preview?.change?.fromPlanKey ?? null;
  // Picking your own plan is NOT always a no-op. The server treats it as a real SUBSCRIBE (a conversion to paid)
  // unless the business is ACTIVE with a period end, so only then do the other cases apply: with a scheduled
  // downgrade or cancellation it is the way to call that off, and on the other billing cycle it is the cycle
  // switch. Everywhere else (a trial, an expired trial, no period end, or the read not loaded yet) the button
  // is the plain "Choose". It stops, as "Current plan", only for an ACTIVE business on this very cycle with
  // nothing scheduled.
  const sub = subscription.data;
  const ownPlanActive = sub != null && sub.status === "ACTIVE" && sub.renewalAt != null;
  // When it stays live, the label says what pressing it does.
  const ownPlanLiveLabel = !ownPlanActive
    ? "Choose"
    : sub.cancelAtPeriodEnd || sub.downgradeToPlanKey != null
      ? "Keep this plan"
      : cycle === "ANNUAL"
        ? "Switch to annual billing"
        : "Switch to monthly billing";
  const ownPlanIsNoChange =
    ownPlanActive &&
    sub.cycle === cycle &&
    !sub.cancelAtPeriodEnd &&
    sub.downgradeToPlanKey == null;
  // W-3058: a special price is for ONE plan (the server says which): that card reads it, every other card its list price
  const own = ownPriceOf(sub);
  // In the summary the server's own figure for the picked plan (null: the list price)
  const summaryPrice = (list: number) => {
    const quoted = preview?.change?.ownPrice;
    const older = sub?.ownPrice && !sub.ownPrice.planKey ? sub.ownPrice : null;
    if (quoted !== undefined || (sub && !older)) return quoted ?? list;
    // An older server quotes none; it still charges a monthly special price on any plan picked
    if (!older || !own) return undefined;
    if (preview?.planKey === own.planKey)
      return (cycle === "ANNUAL" ? own.annual : own.monthly) ?? list;
    const along = cycle === "MONTHLY" && changeAction !== "CONTACT_SALES";
    return (along ? older.monthly : null) ?? list;
  };
  // the sentence of the mail that follows, from the same figure
  const keepPrice = cycle === "ANNUAL" ? sub?.annualPrice : sub?.monthlyPrice;
  const keepsFrom = changeAction === "KEEP_CURRENT" ? preview?.change?.keepsRenewalAt : null;
  const keepLine =
    keepsFrom && keepPrice != null && zone
      ? `You keep ${sub?.planName}. From ${new Date(keepsFrom).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: zone })} it is ${fmt(keepPrice)} a ${cycle === "ANNUAL" ? "year" : "month"}.`
      : null;
  const commit = () => {
    // CONTACT_SALES commits nowhere: its control is a link to sales, so this is only
    // reached if something else calls commit() — post nothing.
    if (!selected || !preview || changeAction === "NOOP" || changeAction === "CONTACT_SALES") {
      return;
    }
    const planName = preview.planName;
    const successCopy =
      changeAction === "UPGRADE"
        ? { title: "Upgraded", description: `You're now on the ${planName} plan.` }
        : changeAction === "DOWNGRADE"
          ? {
              title: "Downgrade scheduled",
              description: `You'll move to the ${planName} plan at the end of your current cycle.`,
            }
          : changeAction === "KEEP_CURRENT"
            ? {
                title: "Plan kept",
                description: `Your scheduled change is cancelled — you stay on the ${planName} plan.`,
              }
            : keepsTrial
              ? { title: `${planName} chosen`, description: "Your free trial goes on." }
              : { title: "Subscribed", description: `You're now on the ${planName} plan.` };
    const errorCopy =
      changeAction === "UPGRADE"
        ? "Could not upgrade"
        : changeAction === "DOWNGRADE"
          ? "Could not schedule downgrade"
          : changeAction === "KEEP_CURRENT"
            ? "Could not keep your current plan"
            : "Could not subscribe";
    if (changeAction === "CHECKOUT") {
      // AUTOPAY-1 W2: the hook redirects to Stripe on success. Terms that moved (409 PAYMENT_TERMS_CHANGED; the app toast
      // says so) re-quote, so the confirm shows the new figure; the window before the 1st is worded from retryAt.
      dispatchPlanChange(
        preview,
        {
          cycle,
          upgrade: upgrade.mutate,
          downgrade: downgrade.mutate,
          subscribe: subscribe.mutate,
          checkout: checkout.mutate,
        },
        {
          onError: (err?: unknown) => {
            const reopens = checkoutAnchorWindowCopy(err);
            if (reopens) toast({ title: "Checkout isn't open yet", description: reopens });
            const code = (err as { response?: { data?: { code?: string } } } | undefined)?.response
              ?.data?.code;
            if (code === API_ERROR_CODES.PAYMENT_TERMS_CHANGED)
              quote.mutate(
                { planKey: selected, cycle: "MONTHLY" },
                { onSuccess: applyPreview, onError: clearPreview },
              );
          },
        },
      );
      return;
    }
    const handlers = {
      onSuccess: () => {
        toast(successCopy);
        window.location.href = keepsTrial ? ADD_CARD_HREF : "/settings/billing";
      },
      // Surface the server's own message (e.g. the B58 guard's "use upgrade or downgrade to
      // change plan") — a fixed "try again" reads as a transient glitch and the tenant retries
      // forever against a refusal that will never change (L-071).
      onError: (err?: unknown) => {
        fallBackIfYearRefused(err);
        const serverMessage = (err as { response?: { data?: { message?: string } } })?.response
          ?.data?.message;
        toast({
          title: errorCopy,
          description:
            typeof serverMessage === "string" && serverMessage
              ? serverMessage
              : "Please try again.",
        });
      },
    };
    // KEEP_CURRENT is the undo for a scheduled downgrade/cancellation, not a plan change —
    // the tenant is already on this plan/cycle, so it commits through resume(). subscribe()
    // (the historical undo) would reset periodStart/periodEnd and jump the renewal date.
    if (changeAction === "KEEP_CURRENT") {
      resume.mutate(undefined, handlers);
      return;
    }
    // `cycle` is the LIVE toggle, never `preview.cycle` (the last quote's echo): a commit
    // fired after a toggle but before — or after a failed — re-quote must not subscribe on
    // the cycle the tenant just moved away from.
    dispatchPlanChange(
      preview,
      {
        cycle,
        upgrade: upgrade.mutate,
        downgrade: downgrade.mutate,
        subscribe: subscribe.mutate,
        checkout: checkout.mutate,
      },
      handlers,
    );
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6 p-6">
      <div className="text-center">
        <h1 className="text-2xl font-bold text-slate-900">Choose your plan</h1>
        <p className="mt-1 text-sm text-slate-500">Start small. Add customers as you grow.</p>
        {annualOffered && (
          <div className="mt-4 inline-flex rounded-full bg-slate-100 p-1 text-sm">
            {(["MONTHLY", "ANNUAL"] as Cycle[]).map((c) => (
              <button
                key={c}
                onClick={() => setCycle(c)}
                // Locked while a commit is in flight: the request already carries a cycle,
                // and letting the toggle move under it only misreports what was bought.
                disabled={isCommitting}
                className={cn(
                  "rounded-full px-4 py-1.5 font-medium transition-colors",
                  cycle === c ? "bg-white text-slate-900 shadow-sm" : "text-slate-500",
                  isCommitting && "cursor-not-allowed opacity-50",
                )}
              >
                {/* No "2 months free" label: yearly Stripe checkout is refused
                  (CHECKOUT_ANNUAL_NOT_SUPPORTED), so the offer is not honored (B1392). */}
                {c === "MONTHLY" ? "Monthly" : "Annual"}
              </button>
            ))}
          </div>
        )}
      </div>

      {plans.isLoading && (
        <div className="flex justify-center p-8 text-slate-400">
          <Loader2 className="h-5 w-5 animate-spin" />
        </div>
      )}

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        {catalog?.plans
          .slice()
          .sort((a, b) => a.sortOrder - b.sortOrder)
          .map((p) => {
            const isRec = p.planKey === recommended;
            const isSel = p.planKey === selected;
            const isCurrent = currentPlanKey != null && p.planKey === currentPlanKey;
            const list = cycle === "ANNUAL" ? p.annualPrice : p.monthlyPrice;
            const ownHere = own?.planKey === p.planKey;
            // the own card while the price is unread: neither a zero nor the list price
            const price =
              isCurrent && !sub
                ? undefined
                : ownHere
                  ? cycle === "ANNUAL"
                    ? own.annual
                    : own.monthly
                  : list;
            // a custom plan is a talk with sales, except for the business that has left it with a price of its own
            const isCustom = p.isCustom && (isCurrent || !ownHere || own.monthly == null);
            return (
              <Card
                key={p.planKey}
                className={cn(
                  "flex flex-col p-5 ring-1 transition-shadow",
                  isSel ? "ring-2 ring-indigo-500" : "ring-slate-200",
                )}
              >
                <div className="mb-1 flex items-center justify-between gap-2">
                  <h3 className="font-semibold text-slate-900">{p.name}</h3>
                  {isCurrent && <Badge variant="info" label="Current plan" />}
                  {isRec && !isCurrent && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-xs font-medium text-emerald-700">
                      <Sparkles className="h-3 w-3" /> Fits your usage
                    </span>
                  )}
                </div>
                <div className="mb-3">
                  <span className="text-2xl font-bold text-slate-900">{money(price)}</span>
                  {price !== undefined && (!p.isCustom || price !== null) && (
                    <span className="text-sm text-slate-400">
                      /{cycle === "ANNUAL" ? "yr" : "mo"}
                    </span>
                  )}
                </div>
                <ul className="mb-4 flex-1 space-y-1.5 text-sm text-slate-600">
                  {planLine(p).map((l) => (
                    <li key={l} className="flex items-center gap-2">
                      <Check className="h-3.5 w-3.5 shrink-0 text-indigo-500" /> {l}
                    </li>
                  ))}
                </ul>
                <Button
                  variant={isSel ? "primary" : "secondary"}
                  // a custom plan is not picked here, but the business on it can still add its card
                  href={isCustom && isCurrent && addCard ? ADD_CARD_HREF : undefined}
                  onClick={() => pick(p.planKey, isCustom)}
                  disabled={(quote.isPending && isSel) || (isCurrent && ownPlanIsNoChange)}
                >
                  {isCustom
                    ? isCurrent && addCard
                      ? "Add Your Card"
                      : "Contact sales"
                    : isCurrent && ownPlanIsNoChange
                      ? "Current plan"
                      : isSel
                        ? "Selected"
                        : isCurrent
                          ? ownPlanLiveLabel
                          : "Choose"}
                </Button>
              </Card>
            );
          })}
      </div>

      {recommended && recommended !== currentPlanKey && (
        <p className="text-center text-xs text-slate-400">
          &ldquo;Fits your usage&rdquo; marks the cheapest plan that covers your current customers.
          It is a hint, not advice to change.
        </p>
      )}

      {/* AUTOPAY-1 W2: a pick paid at Stripe confirms the server's own terms only (no catalog subtotal, no due today,
          no renewal, no proration). */}
      {preview && changeAction === "CHECKOUT" && (
        <CheckoutConfirm
          planName={preview.planName}
          checkoutLines={preview.change?.checkoutLines ?? null}
          total={preview.change?.checkoutTotal ?? null}
          firstChargeAt={preview.change?.firstChargeAt ?? null}
          zone={zone}
          busy={isCommitting || quote.isPending}
          onConfirm={commit}
          onDismiss={() => {
            setPreview(null);
            setSelected(null);
          }}
        />
      )}

      {/* Quote summary */}
      {preview &&
        (!preview.isCustom || preview.change?.ownPrice != null) &&
        changeAction !== "CHECKOUT" && (
          <Card className="p-5">
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-slate-500">
              Summary
            </h2>
            <div className="space-y-1 text-sm">
              {preview.lines.map((l) => (
                <div key={l.key} className="flex justify-between">
                  <span className="text-slate-600">
                    {l.name}
                    {l.quantity > 1 ? ` ×${l.quantity}` : ""}
                    {l.included && <span className="ml-1 text-emerald-600">included</span>}
                  </span>
                  <span className="tabular-nums text-slate-800">
                    {money(l.key === preview.planKey ? summaryPrice(l.cyclePrice) : l.cyclePrice)}
                  </span>
                </div>
              ))}
              <div className="mt-2 flex justify-between border-t border-slate-100 pt-2 font-semibold">
                <span>Due today</span>
                <span className="tabular-nums">
                  {money(
                    changeAction === "DOWNGRADE" || changeAction === "KEEP_CURRENT" || keepsTrial
                      ? 0
                      : changeAction === "CONTACT_SALES"
                        ? null
                        : (preview.change?.proratedNow ?? summaryPrice(preview.dueToday)),
                  )}
                </span>
              </div>
              {/* No "You save $X a year" line: annualSaving is the 2-months-free offer, off while
                yearly checkout is refused (CHECKOUT_ANNUAL_NOT_SUPPORTED, B1392). */}
              {changeAction === "DOWNGRADE" && preview.change?.effectiveAt ? (
                <p className="text-xs text-slate-400">
                  Takes effect {fmtDate(preview.change.effectiveAt)}.
                </p>
              ) : (
                <p className="text-xs text-slate-400">
                  {keepsTrial
                    ? `Your free trial goes on.${addCard ? " Next, you can add your card." : ""}`
                    : (keepLine ?? `Renews ${fmtDate(preview.renewalAt)}.`)}
                </p>
              )}
              {preview.change?.warning && (
                <p className="text-xs text-amber-600">{preview.change.warning}</p>
              )}
            </div>
            <Button
              className="mt-4 w-full"
              // CONTACT_SALES is a hand-off, not a commit: the control becomes a link and
              // posts nothing (Button renders an <a> when `href` is set).
              href={changeAction === "CONTACT_SALES" ? SALES_CONTACT_HREF : undefined}
              onClick={changeAction === "CONTACT_SALES" ? undefined : commit}
              disabled={
                isCommitting ||
                // A quote in flight means `preview` (plan, cycle, action) is stale — committing
                // it would buy the previous selection.
                quote.isPending ||
                changeAction === "NOOP"
              }
            >
              {isCommitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : changeAction === "CONTACT_SALES" ? (
                "Contact sales"
              ) : changeAction === "UPGRADE" ? (
                `Upgrade to ${preview.planName}`
              ) : changeAction === "DOWNGRADE" ? (
                "Schedule downgrade"
              ) : changeAction === "KEEP_CURRENT" ? (
                "Keep current plan"
              ) : changeAction === "NOOP" ? (
                "Current plan"
              ) : (
                `${keepsTrial ? "Choose" : "Subscribe to"} ${preview.planName}`
              )}
            </Button>
          </Card>
        )}
    </div>
  );
}

/**
 * AUTOPAY-1 W2: the confirm before Stripe. Figures are the quote's own (every line the session bills, R-664); the day is
 * on the business's clock. Without the server's lines Continue stays off: it never confirms the plan line alone.
 */
function CheckoutConfirm(p: {
  planName: string;
  checkoutLines: { name: string; quantity: number; monthly: number }[] | null;
  total: number | null;
  firstChargeAt: string | null;
  zone: string | null;
  busy: boolean;
  onConfirm: () => void;
  onDismiss: () => void;
}) {
  const day = p.firstChargeAt && p.zone ? formatChargeDate(p.firstChargeAt, p.zone) : null;
  const lines = p.checkoutLines?.length ? p.checkoutLines : null;
  const ready = lines != null && p.total != null && day != null;
  // until the server's lines arrive the box shows a placeholder and Continue stays off
  const shown: { name: string; quantity: number; monthly: number | null }[] = lines ?? [
    { name: p.planName, quantity: 1, monthly: null },
  ];
  const copy = checkoutPickConfirmCopy({
    planName: p.planName,
    checkoutLines: shown.map((l) => ({
      name: l.name,
      quantity: l.quantity,
      monthly: l.monthly != null ? fmt(l.monthly) : "…",
    })),
    total: p.total != null ? fmt(p.total) : "…",
    firstChargeDay: day ?? "…",
  });
  return (
    <Card className="p-5">
      <h2 className="mb-2 text-base font-semibold text-slate-900">{copy.title}</h2>
      {copy.lines.map((line) => (
        <p key={line} className="text-sm text-slate-700">
          {line}
        </p>
      ))}
      <p className="mt-1 text-xs text-slate-500">{copy.note}</p>
      <div className="mt-4 flex gap-2">
        <Button className="flex-1" onClick={p.onConfirm} disabled={p.busy || !ready}>
          {p.busy ? <Loader2 className="h-4 w-4 animate-spin" /> : copy.confirm}
        </Button>
        <Button variant="secondary" onClick={p.onDismiss} disabled={p.busy}>
          {copy.dismiss}
        </Button>
      </div>
    </Card>
  );
}
