"use client";

import { endTrialToast } from "./end-trial-toast";
import { usePageTitle } from "@/lib/page-title-context";
import { planMoney } from "@/lib/plan-money";
import * as React from "react";
import { useSearchParams } from "next/navigation";
import { CreditCard, Check, AlertTriangle, Loader2, Zap } from "lucide-react";
import { API_ERROR_CODES, type AddonBillingMode, type EnableAddonResult } from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import { Card, Button, Badge, Modal, useToast, cn } from "@routeflow/ui/web";
import { ReadOnlyBanner } from "@/components/ReadOnlyBanner";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { DIALOG_FIT, DIALOG_FOOTER_BUTTON } from "@/components/dialog-mobile-fit";
import { isAccountAdmin } from "@/lib/auth";
import { useAuth } from "@/lib/auth-context";
import { formatMoney } from "@/lib/format";
import { fmtDate } from "@/lib/formatting";
import { BillingExportButton } from "./BillingExportButton";
import { BillingStatusCard } from "./BillingStatusCard";
import { PaidReturnNotice, useConfirmWindow } from "./PaidReturnNotice";
import { StalePaymentLinkNotice } from "./StalePaymentLinkNotice";
import { ADDON_QTY_MAX, AddonQuantityStepper } from "./AddonQuantityStepper";
import { meterLabel } from "@/lib/billing-meter-label";
import { billingScope } from "@/lib/billing-paid-notice";
import {
  ASK_ADMIN_TO_PAY,
  addsCardInTrial,
  isTrialEndedView,
  ownsBillingBanner,
  payNowOffer,
} from "@/lib/subscription-banner-state";
import { formatChargeDate } from "@/lib/payment-due";
import { useTenantTimeZoneQuery } from "@/lib/tenant-timezone";
import { PayNowConfirm } from "@/components/billing/PayNowConfirm";
import { usePaymentDue } from "@/lib/api/payment-due";
import { checkoutErrorCopy } from "@/lib/checkout-error-copy";
import {
  useSubscription,
  useUsage,
  usePlans,
  useCancelSubscription,
  useResumeSubscription,
  useEnableAddon,
  useDisableAddon,
  useProrationPreview,
  useCreateCheckout,
  type MeterReading,
  type SubscriptionView,
  type AddonSkuDef,
} from "@/lib/api/billing";

// The one price format the hub's Business card also uses (lib/plan-money).
const money = planMoney;

// Tenant status display words (the Badge upper-cases, but READ_ONLY would show its underscore).
const TENANT_STATUS_LABEL: Record<string, string> = {
  TRIAL: "Trial",
  ACTIVE: "Active",
  READ_ONLY: "Read-only",
  SUSPENDED: "Suspended",
  CANCELLED: "Cancelled",
};

function MeterBar({ m }: { m: MeterReading }) {
  const unlimited = m.included == null;
  const pct = unlimited
    ? 0
    : Math.min(100, Math.round((m.used / Math.max(1, m.included as number)) * 100));
  const over = !unlimited && m.used > (m.included as number);
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-sm">
        <span className="font-medium text-slate-700">{meterLabel(m.meter)}</span>
        <span className={cn("tabular-nums", over ? "text-red-600" : "text-slate-500")}>
          {m.used}
          {unlimited ? " · Unlimited" : ` / ${m.included}`}
        </span>
      </div>
      {!unlimited && (
        <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
          <div
            className={cn("h-full rounded-full", over ? "bg-red-500" : "bg-indigo-500")}
            style={{ width: `${pct}%` }}
          />
        </div>
      )}
      {m.resetsAt && <p className="text-xs text-slate-400">Resets {fmtDate(m.resetsAt)}</p>}
    </div>
  );
}

/** W-2917 P3: the trial with its one next step. `?card=add` (the mails, and a plan picked in the trial) opens the confirm. */
function TrialCard({ sub, isAdmin }: { sub: SubscriptionView; isAdmin: boolean }) {
  const params = useSearchParams();
  const [open, setOpen] = React.useState(params?.get("card") === "add");
  const zone = useTenantTimeZoneQuery(sub.status === "TRIAL");
  const confirming = useConfirmWindow();
  // back from Stripe and its message not in yet: the return notice speaks, nothing asks for a plan or a card again
  if (sub.status === "TRIAL" && confirming) return null;
  if (!isAdmin || !addsCardInTrial(sub) || !sub.trialEndsAt) return <TrialBanner sub={sub} />;
  const until = formatChargeDate(sub.trialEndsAt, zone.zone ?? "UTC");
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 ring-1 ring-amber-200">
      <span>Your free trial runs until {until}.</span>
      <Button className="min-h-[44px] w-full sm:w-auto" onClick={() => setOpen(true)}>
        Add Your Card
      </Button>
      <PayNowConfirm open={open} onClose={() => setOpen(false)} selfPay={sub.selfPay} isAdmin />
    </div>
  );
}

function TrialBanner({ sub }: { sub: SubscriptionView }) {
  // an ended trial is the shell strip's sentence; never "0 days" beside it
  if (sub.status !== "TRIAL" || !sub.trialEndsAt || isTrialEndedView(sub)) return null;
  const days = Math.max(
    0,
    Math.ceil((new Date(sub.trialEndsAt).getTime() - Date.now()) / 86_400_000),
  );
  return (
    <div className="flex items-center gap-2 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 ring-1 ring-amber-200">
      <Zap className="h-4 w-4 shrink-0" />
      <span>
        Trial ends in{" "}
        <strong>
          {days} day{days === 1 ? "" : "s"}
        </strong>{" "}
        — pick a plan to keep full access.
        {/* SA-775 / PR-D: no read-only threat while the rollout pause holds the trial-expiry lock. */}
        {(sub.trialLockHeld ?? sub.autoLockHeld) === true
          ? null
          : " After it expires your workspace goes read-only (exports still work)."}
      </span>
    </div>
  );
}

const ANNUAL_ADDON_COPY =
  "Add-ons can't be added to an annual plan online yet. Please contact support.";
const ENABLE_FAILED_COPY =
  "We couldn't turn this add-on on. Nothing was changed. Please try again.";
const ADDON_REFUSED_COPY =
  "This add-on can't be turned on online right now. Please contact support.";
// SA-690 option A: a trial's add-on is billed at the card checkout (no refusal, nothing to turn off),
// so the TRIAL enable sheet says WHEN it starts costing money. The retired interim gate's advice
// ("Turn it off before adding your card...") is gone from the sheet.
const TRIAL_BILLED_COPY = "It is billed from your first paid month, once you add your card.";
const addonIncludedCopy = (name: string) => `${name} is already included in your plan.`;
// SA-1099 WP5: the workspace already has what this add-on grants (a courtesy or an override), so a purchase adds nothing.
const addonAlreadyHaveCopy = (name: string) =>
  `You already have ${name}, so there is nothing to buy.`;
// M11: the quantity moved under this page (409 ADDON_QUANTITY_CHANGED), and a row no Stripe item bills.
const ADDON_CHANGED_COPY =
  "Your add-on changed since this page loaded. Check the new total and try again.";
const ADDON_UNBILLED_COPY =
  "This add-on isn't billed on your subscription yet, so its quantity can't be raised here. Please contact support.";

/** Why an add-on enable failed, read from the server body `code` (never the status alone):
 *  "annual" (annual Stripe plan), "included" (the plan already bundles it), "refused" (a 409 whose
 *  code this page does not know: BLOCKED like an unknown refusal on the preview), or "failed"
 *  (anything else: retryable). */
export type EnableAddonError =
  "annual" | "included" | "have" | "unbilled" | "changed" | "refused" | "failed" | null;

/** Maps a refusal `code` (the preview's `refusal.code` or the enable call's `response.data.code`)
 *  to the fixed block reason; a code this page does not know is the generic "other" block. */
function blockReasonOf(
  code: string | undefined,
): "annual" | "included" | "have" | "unbilled" | "other" {
  if (code === API_ERROR_CODES.ADDON_ANNUAL_NOT_SUPPORTED) return "annual";
  if (code === API_ERROR_CODES.ADDON_INCLUDED_IN_PLAN) return "included";
  if (code === API_ERROR_CODES.ADDON_ALREADY_INCLUDED) return "have";
  if (code === API_ERROR_CODES.ADDON_RAISE_UNBILLED_ROW) return "unbilled";
  return "other";
}

/**
 * Confirm sheet for turning an add-on ON. It words what REALLY happens, from the preview's
 * `billing` mode (`GET /billing/proration-preview`):
 *  - STRIPE:   "About $X this cycle" (an estimate; the success toast shows Stripe's actual figure),
 *              added to the next bill;
 *  - MANUAL:   an invoiced-by-hand tenant — "will appear on your next invoice from us", no card wording;
 *  - UNBILLED: no Stripe subscription. A TRIAL tenant (the preview's `trial` flag) reads "Free during
 *              your trial, then $X/mo" ($X from the FRESH preview) and that it is billed from the first
 *              paid month once a card is added; anyone else reads the neutral "Not billed online yet" copy.
 * BLOCKED: a REFUSED preview (`billing === "REFUSED"` or a `refusal`), a server refusal on enable, or an
 * annual Stripe plan (a monthly add-on can't be added online). No price and no charge line, Confirm
 * disabled, and fixed copy chosen by the refusal `code` (annual: contact support; included: "<Name> is
 * already included in your plan."; any other code: generic contact-support copy).
 * Confirm also stays disabled until a FRESH preview is on screen (not a cached one still being re-checked).
 */
function EnableAddonSheet({
  addon,
  owned,
  annual,
  trial,
  busy,
  syncing,
  error,
  chargeAhead,
  onConfirm,
  onClose,
}: {
  addon: AddonSkuDef | null;
  /** How many of this add-on the workspace already has (0 = not on). Only a STACKABLE add-on can be
   *  bought again, so `owned > 0` there turns the sheet into "Buy more". */
  owned: number;
  /** The tenant is on an annual plan (a monthly Stripe add-on can't be added online). */
  annual: boolean;
  /** The tenant is on a trial (`status === "TRIAL"`): an unbilled add-on is free until it ends. Only the
   *  fallback for an API whose preview predates `trial`; the preview's own flag wins when present. */
  trial: boolean;
  busy: boolean;
  /** The page is re-reading the subscription after a stale-quantity 409: Confirm waits for the new total. */
  syncing: boolean;
  error: EnableAddonError;
  /** While Stripe takes nothing for the rest of this month: the day of the saved card's first or next charge. */
  chargeAhead: { which: "first" | "next"; day: string } | null;
  /** Confirmed; `monthly` is the fresh preview figure the sheet showed (for the success toast).
   *  `quantity` is the TOTAL the workspace will have (the server sets the quantity, it does not add
   *  to it) and is sent for a STACKABLE add-on only. */
  onConfirm: (monthly?: number, quantity?: number) => void;
  onClose: () => void;
}) {
  const preview = useProrationPreview(addon?.sku ?? null);
  const p = preview.data;
  // M11: a stackable add-on (e.g. a Customer pack) is bought in units. `add` is how many units this
  // confirm adds (min 1); the call sends owned + add, because the server's `quantity` is the new total.
  const stackable = addon?.stackable === true;
  const buyMore = stackable && owned > 0;
  const [add, setAdd] = React.useState(1);
  // A new owned total (after a stale-quantity 409 refetch) starts the stepper over, so "add 1" is always
  // relative to the total the sheet is showing.
  React.useEffect(() => setAdd(1), [addon?.sku, owned]);
  const total = owned + add;
  const unit = p?.monthly ?? addon?.monthlyPrice ?? 0;
  // The preview carries no quantity: its prorated figure is for ONE unit, so the estimate scales with
  // the units being added now (Stripe's own figure comes back from the enable call).
  const proratedEstimate = roundMoney((p?.proratedToday ?? 0) * (stackable ? add : 1));
  const fresh = !!p && !preview.isFetching && !preview.isError;
  // A REFUSED preview is BLOCKED, never a billed mode: `billing === "REFUSED"` and a `refusal`
  // each mean the enable call would 409. An older API without `billing` is worded as the cautious
  // STRIPE estimate, never as "free".
  const billing = p?.billing;
  const refusal = p?.refusal ?? null;
  const refused = billing === "REFUSED" || refusal != null;
  const mode: AddonBillingMode | "BLOCKED" =
    billing === "REFUSED" || refusal != null ? "BLOCKED" : (billing ?? "STRIPE");
  // The server's latest answer (the enable call's refusal) wins, then the preview's refusal, then
  // the client-side annual check for an API that predates `refusal`.
  const blockReason: "annual" | "included" | "have" | "unbilled" | "other" | null =
    error === "annual" || error === "included" || error === "have" || error === "unbilled"
      ? error
      : error === "refused"
        ? "other"
        : refused
          ? blockReasonOf(refusal?.code)
          : annual && mode === "STRIPE"
            ? "annual"
            : null;
  const blocked = blockReason != null;
  const ready = fresh && !blocked && !syncing;
  // The server says whether this tenant is on its trial (the preview's `trial`); an older API that
  // does not send it falls back to the subscription status.
  const onTrial = p?.trial ?? trial;
  return (
    <Modal
      open={addon != null}
      onClose={onClose}
      title={addon ? `${buyMore ? "Buy more" : "Enable"} ${addon.name}?` : "Enable add-on"}
      className={DIALOG_FIT}
      footer={
        <>
          <Button
            variant="secondary"
            className={DIALOG_FOOTER_BUTTON}
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </Button>
          <Button
            className={DIALOG_FOOTER_BUTTON}
            onClick={() =>
              onConfirm(
                p?.monthly != null && stackable ? roundMoney(p.monthly * total) : p?.monthly,
                stackable ? total : undefined,
              )
            }
            loading={busy}
            disabled={!ready || busy}
          >
            {buyMore ? "Buy more" : "Enable add-on"}
          </Button>
        </>
      }
    >
      {addon && (
        <div className="space-y-3 text-sm text-slate-600">
          <div className="rounded-lg bg-slate-50 px-4 py-3 ring-1 ring-slate-200">
            <div className="flex flex-wrap justify-between gap-x-3">
              <span className="font-medium text-slate-800">{addon.name}</span>
              {fresh && !blocked && mode !== "UNBILLED" && (
                <span className="whitespace-nowrap tabular-nums text-slate-800">
                  {stackable
                    ? `${buyMore ? "+" : ""}${add} × ${formatMoney(p.monthly)} = ${formatMoney(roundMoney(p.monthly * add))}/mo`
                    : `${formatMoney(p.monthly)}/mo`}
                </span>
              )}
            </div>
            {fresh && buyMore && !blocked && mode !== "UNBILLED" && (
              <div className="mt-1 flex justify-between gap-2 tabular-nums text-slate-600">
                <span>
                  New total: {total} × {formatMoney(p.monthly)} ={" "}
                  {formatMoney(roundMoney(p.monthly * total))}/mo
                </span>
              </div>
            )}
            {fresh && mode === "STRIPE" && !blocked && !chargeAhead && (
              <div className="mt-2 border-t border-slate-200 pt-2 font-medium tabular-nums text-slate-900">
                About {formatMoney(proratedEstimate)} this cycle
              </div>
            )}
          </div>
          {stackable && (
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="font-medium text-slate-800">
                  {buyMore ? "How many more?" : "How many?"}
                </div>
                {buyMore && <div className="text-xs text-slate-500">You have {owned} now</div>}
              </div>
              <AddonQuantityStepper
                value={add}
                onChange={setAdd}
                max={ADDON_QTY_MAX - owned}
                disabled={busy}
              />
            </div>
          )}
          {preview.isFetching && !preview.isError && (
            <p className="flex items-center gap-2 text-slate-500">
              <Loader2 className="h-4 w-4 animate-spin" /> Working out the cost…
            </p>
          )}
          {preview.isError && (
            <p className="text-red-700">
              We couldn&apos;t work out the cost. Close this and try again.
            </p>
          )}
          {fresh && blockReason && (
            <p className="text-red-700">
              {blockReason === "annual"
                ? ANNUAL_ADDON_COPY
                : blockReason === "included"
                  ? addonIncludedCopy(addon.name)
                  : blockReason === "have"
                    ? addonAlreadyHaveCopy(addon.name)
                    : blockReason === "unbilled"
                      ? ADDON_UNBILLED_COPY
                      : ADDON_REFUSED_COPY}
            </p>
          )}
          {fresh && !blocked && mode === "STRIPE" && chargeAhead && (
            <p>
              Turns on right away. Nothing is charged now. Your {chargeAhead.which} charge on{" "}
              {chargeAhead.day} includes it, then{" "}
              {formatMoney(stackable ? roundMoney(unit * total) : p.monthly)}/mo.
            </p>
          )}
          {fresh && !blocked && mode === "STRIPE" && !chargeAhead && (
            <p>
              Turns on right away. Prorated for the {p.daysRemaining} of {p.daysInCycle} days left
              in this cycle; the exact amount is confirmed when you turn it on and is added to your
              next bill, then {formatMoney(stackable ? roundMoney(unit * total) : p.monthly)}/mo.
            </p>
          )}
          {fresh && !blocked && mode === "MANUAL" && (
            <p>Added to your plan. It will appear on your next invoice from us.</p>
          )}
          {fresh && !blocked && mode === "UNBILLED" && (
            <>
              {/* B1142 (AUTOPAY-1 W1.7): an ACTIVE business's unbilled add-on is billed on its Pay now checkout; no
                  "account manager" line. A trial still says when it starts costing money. */}
              {onTrial && (
                <p>
                  {`Free during your trial, then ${formatMoney(stackable ? roundMoney(p.monthly * total) : p.monthly)}/mo`}
                </p>
              )}
              {onTrial && <p>{TRIAL_BILLED_COPY}</p>}
            </>
          )}
          {error === "changed" && (
            <p role="alert" className="text-red-700">
              {ADDON_CHANGED_COPY}
            </p>
          )}
          {error === "failed" && (
            <p role="alert" className="text-red-700">
              {ENABLE_FAILED_COPY}
            </p>
          )}
        </div>
      )}
    </Modal>
  );
}

export default function BillingSettingsPage() {
  const { toast } = useToast();
  const { user } = useAuth();
  const isAdmin = isAccountAdmin(user);
  const sub = useSubscription();
  const { setTitle } = usePageTitle();
  React.useEffect(() => {
    setTitle("Plan & billing", { pageHasH1: !sub.isLoading });
  }, [setTitle, sub.isLoading]);
  const usage = useUsage();
  const plans = usePlans();
  // Cancel / End trial / Disable toast their own fixed failure copy for every error, so the global
  // generic toast would only stack a second one on top.
  const cancel = useCancelSubscription({ localErrorToast: true });
  const resume = useResumeSubscription();
  const enable = useEnableAddon();
  const disable = useDisableAddon({ localErrorToast: true });
  const checkout = useCreateCheckout();
  const due = usePaymentDue({ enabled: !!sub.data }).data;
  const freeUntil = sub.data?.firstChargeAt ?? sub.data?.freeDaysEndAt;
  const zone = useTenantTimeZoneQuery(!!freeUntil).zone ?? "UTC";
  const day = freeUntil && !sub.data?.cancelAtPeriodEnd ? formatChargeDate(freeUntil, zone) : null;
  const chargeAhead = day
    ? { which: sub.data?.firstChargeAt ? ("first" as const) : ("next" as const), day }
    : null;
  const [endTrialOpen, setEndTrialOpen] = React.useState(false);
  const [cancelOpen, setCancelOpen] = React.useState(false);
  // An add-on awaiting confirmation. Enabling bills at once and disabling stops a paid feature,
  // so a click only OPENS the matching confirm — the mutation fires from the confirm, never here.
  const [enableTarget, setEnableTarget] = React.useState<AddonSkuDef | null>(null);
  const [enableError, setEnableError] = React.useState<EnableAddonError>(null);
  const [syncing, setSyncing] = React.useState(false);
  const [disableTarget, setDisableTarget] = React.useState<AddonSkuDef | null>(null);
  // A trial tenant's checkout can be refused because of add-ons it switched on; show why.
  const [checkoutError, setCheckoutError] = React.useState<string | null>(null);
  // AUTOPAY-1 W1.9: the Pay now confirm (the server's terms) before any checkout starts.
  const [payNowOpen, setPayNowOpen] = React.useState(false);

  const activeSkus = new Set(
    (sub.data?.addons ?? []).map((a) => a.sku).filter(Boolean) as string[],
  );

  // How many of each add-on the workspace has (a stackable pack can be more than 1).
  const ownedQty = (sku: string) =>
    (sub.data?.addons ?? []).find((a) => a.sku === sku)?.quantity ?? 0;

  const openEnable = (addon: AddonSkuDef) => {
    setEnableError(null);
    setEnableTarget(addon);
  };

  const toggleAddon = (addon: AddonSkuDef) => {
    if (activeSkus.has(addon.sku)) setDisableTarget(addon);
    else openEnable(addon);
  };

  const confirmEnable = (shownMonthly?: number, quantity?: number) => {
    const addon = enableTarget;
    if (!addon) return;
    const buyMore = addon.stackable && ownedQty(addon.sku) > 0;
    setEnableError(null);
    enable.mutate(
      // `quantity` only for a stackable add-on (the new total); every other add-on is the boolean grant.
      // `expectedQuantity` = the owned count this page showed: the server refuses (409) rather than cut a pack
      // whose quantity changed since (the body's `quantity` is the target TOTAL).
      {
        sku: addon.sku,
        ...(quantity != null ? { quantity, expectedQuantity: ownedQty(addon.sku) } : {}),
      },
      {
        onSuccess: (res) => {
          // The server returns what actually happened: Stripe's prorated figure (STRIPE), nothing to
          // show for an invoiced-by-hand tenant (MANUAL) or a tenant with no Stripe subscription
          // (UNBILLED: free during a trial, otherwise the neutral "not billed online" copy).
          const out: Partial<EnableAddonResult> | undefined = res;
          const description =
            out?.billing === "STRIPE" && chargeAhead
              ? `Nothing is charged now. It is part of your ${chargeAhead.which} charge on ${chargeAhead.day}.`
              : out?.billing === "MANUAL"
                ? "It will appear on your next invoice from us."
                : out?.billing === "UNBILLED"
                  ? sub.data?.status === "TRIAL"
                    ? shownMonthly != null
                      ? `Free during your trial, then ${formatMoney(shownMonthly)}/mo.`
                      : "Free during your trial."
                    : undefined // B1142: no "account manager" line
                  : out?.proratedNow != null
                    ? `Prorated ${formatMoney(out.proratedNow)} this cycle.`
                    : "The prorated amount will show on your next bill.";
          toast({ title: `${addon.name} ${buyMore ? "updated" : "enabled"}`, description });
          setEnableTarget(null);
        },
        // Stay open so nothing is lost; fixed copy only (never the server's text). The known
        // refusals are keyed on the body's `code`, never the status alone; any OTHER 409 is still a
        // refusal (BLOCKED, same as an unknown refusal on the preview), and the rest are retryable.
        onError: (err) => {
          const res = (
            err as { response?: { status?: number; data?: { code?: string } } } | undefined
          )?.response;
          const code = res?.data?.code;
          if (code === API_ERROR_CODES.ADDON_QUANTITY_CHANGED) {
            // Nothing was changed. Re-read the subscription so the sheet re-shows the REAL total.
            setSyncing(true);
            void Promise.resolve(sub.refetch()).finally(() => setSyncing(false));
          }
          setEnableError(
            code === API_ERROR_CODES.ADDON_ANNUAL_NOT_SUPPORTED
              ? "annual"
              : code === API_ERROR_CODES.ADDON_INCLUDED_IN_PLAN
                ? "included"
                : code === API_ERROR_CODES.ADDON_ALREADY_INCLUDED
                  ? "have"
                  : code === API_ERROR_CODES.ADDON_RAISE_UNBILLED_ROW
                    ? "unbilled"
                    : code === API_ERROR_CODES.ADDON_QUANTITY_CHANGED
                      ? "changed"
                      : res?.status === 409
                        ? "refused"
                        : "failed",
          );
        },
      },
    );
  };

  const confirmDisable = () => {
    const addon = disableTarget;
    if (!addon) return;
    disable.mutate(
      { sku: addon.sku },
      {
        onSuccess: () =>
          toast({ title: `${addon.name} disabled`, description: "History kept read-only." }),
        // Fixed copy only, never the server's text.
        onError: () =>
          toast({
            title: `${addon.name} not disabled`,
            description: "We couldn't turn this add-on off. Nothing was changed.",
            variant: "error",
          }),
      },
    );
    setDisableTarget(null);
  };

  const startCheckout = () => {
    setCheckoutError(null);
    checkout.mutate(undefined, { onError: (err) => setCheckoutError(checkoutErrorCopy(err)) });
  };

  if (sub.isLoading) {
    return (
      <div className="flex items-center justify-center p-12 text-slate-500">
        <Loader2 className="h-5 w-5 animate-spin" />
      </div>
    );
  }
  if (sub.isError || !sub.data) {
    return (
      <div className="p-6">
        <h1 className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 ring-1 ring-red-200">
          Could not load your billing details. Please retry.
        </h1>
      </div>
    );
  }

  const s = sub.data;
  const priceForCycle = s.cycle === "ANNUAL" ? s.annualPrice : s.monthlyPrice;
  const payNow = payNowOffer(s, isAdmin); // fix 1 S7/S8: one offer rule for the block and the page's banner
  const priceLine = (
    <span className="text-sm font-medium text-slate-700">
      {s.planName} · {money(s.monthlyPrice)}/mo
    </span>
  );
  // B1371 K5: the scheduled plan's name, and the customer sentence only when the page can prove the
  // workspace is over that plan's allowance (a null allowance is unlimited, so never over).
  const downgradeTarget = plans.data?.plans?.find((p) => p.planKey === s.downgradeToPlanKey);
  const downgradeTargetName = downgradeTarget?.name ?? s.downgradeToPlanKey;
  const customersUsed = usage.data?.find((m) => m.meter === "CUSTOMERS")?.used;
  const targetCap = downgradeTarget?.customersIncluded;
  const overCustomerCap =
    s.downgradeToPlanKey && customersUsed != null && targetCap != null && customersUsed > targetCap
      ? { used: customersUsed, cap: targetCap }
      : null;
  // À-la-carte add-ons the tenant can toggle (skip ones bundled into the plan).
  const addonCatalog = (plans.data?.addons ?? []).filter((a) => a.sku !== "SEAT_EXTRA");
  const catalogSkus = new Set(addonCatalog.map((a) => a.sku));
  // Add-ons RouteFlow enabled for this workspace ("ships dark" SKUs like MSRP or
  // Regulated items): absent from the self-service catalog but still active and still
  // billed, so list them read-only — hiding them would hide the charge. Enable/Disable
  // is a 403 on these, hence no button. Rows with no canonical SKU (client-only legacy
  // keys such as developer_mode) are not billing lines and stay out.
  const managedAddons = s.addons.filter((a) => a.sku && !catalogSkus.has(a.sku));
  // Row 350 / SA-693: an add-on RouteFlow granted free on purpose. It is never billed, so its row reads
  // "Included" with no price anywhere (the catalog price is what it WOULD cost, which the tenant never pays).
  const compSkus = new Set(s.addons.filter((a) => a.comp === true && a.sku).map((a) => a.sku));
  // SA-1099 A-4: what the workspace already has the effect of (the server decides). Shown as "You already have this."
  // with no price and no button, so it is never offered and then refused at the confirm sheet.
  const alreadyHaveSkus = new Set(s.alreadyHaveAddonSkus ?? []);

  return (
    <div className="mx-auto max-w-4xl space-y-6 p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-slate-900">Plan &amp; billing</h1>
          <p className="mt-1 text-sm text-slate-500">
            Manage your subscription, add-ons and usage.
          </p>
        </div>
        <BillingExportButton />
      </div>

      {/* SA-733r6 (B4): Pay $X primary at the top while an invoice is owed, the autopay / expiring-card line, and the
          one-time "all set". While an invoice is owed the old read-only banner (and its "Choose a plan") steps aside. */}
      <React.Suspense fallback={null}>
        <PaidReturnNotice />
        <StalePaymentLinkNotice />
      </React.Suspense>
      <BillingStatusCard sub={s} userRole={user?.role} scope={billingScope(user)} />
      <React.Suspense fallback={null}>
        <TrialCard sub={s} isAdmin={isAdmin} />
      </React.Suspense>
      {!ownsBillingBanner(s) && (
        <ReadOnlyBanner
          status={s.status}
          readOnlyReason={s.readOnlyReason}
          hideAction={s.readOnlyReason !== "trial_expired" || payNow === "pay-now"}
          overdueAmount={s.openInvoiceAmount}
          billingContactEmail={s.billingContactEmail}
          isAdmin={isAdmin}
          selfPay={s.selfPay}
        />
      )}

      {s.cancelAtPeriodEnd && s.status !== "READ_ONLY" && (
        <div className="flex items-center justify-between gap-2 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 ring-1 ring-red-200">
          <span className="flex items-center gap-2">
            <AlertTriangle className="h-4 w-4" />{" "}
            {s.firstChargeAt ? "Your plan ends on" : "Cancellation scheduled for"}{" "}
            {s.renewalAt ? fmtDate(s.renewalAt) : "period end"}.
            {s.firstChargeAt && " Nothing is charged."}
          </span>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => resume.mutate()}
            disabled={resume.isPending}
          >
            Keep current plan
          </Button>
        </div>
      )}

      {s.downgradeToPlanKey && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800 ring-1 ring-amber-200">
          <span>
            Changes to <strong>{downgradeTargetName}</strong> on{" "}
            {s.downgradeEffectiveAt ? fmtDate(s.downgradeEffectiveAt) : "period end"}. Your team,
            customers and data stay as they are.
            {overCustomerCap != null && (
              <>
                {" "}
                You have {overCustomerCap.used} customers and {downgradeTargetName} includes{" "}
                {overCustomerCap.cap}. After 7 days over, new customers need a Customer pack or a
                bigger plan.
              </>
            )}
            {!s.isCustom &&
              !s.couponCoversAll &&
              priceForCycle != null &&
              s.renewalAt &&
              ` If you keep ${s.planName}, from ${fmtDate(s.renewalAt)} it is ${formatMoney(priceForCycle)} a ${s.cycle === "ANNUAL" ? "year" : "month"}.`}
          </span>
          {/* The only self-service undo: resume() clears downgradeToPlanKey without touching
              the plan or the period (re-subscribing would reset periodStart/periodEnd). */}
          <Button
            size="sm"
            variant="secondary"
            onClick={() => resume.mutate()}
            disabled={resume.isPending}
          >
            Keep current plan
          </Button>
        </div>
      )}

      {/* Current plan */}
      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="rounded-lg bg-indigo-50 p-2 text-indigo-600">
              <CreditCard className="h-5 w-5" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-lg font-semibold text-slate-900">{s.planName}</span>
                <Badge label={TENANT_STATUS_LABEL[s.status] ?? s.status} />
                <Badge variant="neutral" label={s.cycle === "ANNUAL" ? "Annual" : "Monthly"} />
              </div>
              <p className="mt-0.5 text-sm text-slate-500">
                {s.isCustom
                  ? "Custom pricing"
                  : `${money(priceForCycle)}/${s.cycle === "ANNUAL" ? "yr" : "mo"}`}
                {s.firstChargeAt && !s.cancelAtPeriodEnd
                  ? ` · first charge ${s.nextCharge ? `${formatMoney(s.nextCharge.amount)} on ` : ""}${fmtDate(s.firstChargeAt)}`
                  : s.renewalAt &&
                    // unpaid by hand: the payment banner says what is due and what follows, nothing "renews"
                    !(due?.due || due?.cardNeeded) &&
                    ` · ${s.cancelAtPeriodEnd ? "ends" : "renews"} ${fmtDate(s.renewalAt)}`}
              </p>
            </div>
          </div>
          {/* AUTOPAY-1 W1.9 + fix 1 S7, one rule (`payNowOffer`): an admin offered Pay now gets the plan/price line and Pay
              now (the confirm, with the server's terms, first); staff get the line and who can pay. Not offered: an older
              server (no `selfPay`) keeps today's control; otherwise the line alone while payment is required. */}
          {addsCardInTrial(s) ? null : payNow === "pay-now" && s.selfPay ? (
            <div className="flex items-center gap-3">
              {priceLine}
              <Button onClick={() => setPayNowOpen(true)}>Pay now</Button>
              <PayNowConfirm
                open={payNowOpen}
                onClose={() => setPayNowOpen(false)}
                selfPay={s.selfPay}
                isAdmin
              />
            </div>
          ) : payNow === "ask-admin" ? (
            <div className="flex items-center gap-3">
              {priceLine}
              <span className="text-xs text-slate-500">{ASK_ADMIN_TO_PAY}</span>
            </div>
          ) : s.selfPay ? (
            s.paymentRequired && <div className="flex items-center gap-3">{priceLine}</div>
          ) : (
            s.paymentRequired && (
              <div className="flex items-center gap-3">
                {priceLine}
                {isAdmin ? (
                  <Button loading={checkout.isPending} onClick={startCheckout}>
                    Complete payment
                  </Button>
                ) : (
                  <span className="text-xs text-slate-500">
                    Only a workspace admin can complete payment.
                  </span>
                )}
              </div>
            )
          )}
          <div className="flex items-center gap-2">
            {/* Never a plan purchase path while an invoice is owed (the server answers 409 PAYMENT_OVERDUE). */}
            {!ownsBillingBanner(s) && (
              <a href="/choose-plan">
                <Button size="sm">Change plan</Button>
              </a>
            )}
            {s.status === "TRIAL" && isAdmin && (
              <Button size="sm" variant="ghost" onClick={() => setEndTrialOpen(true)}>
                End trial
              </Button>
            )}
            {!s.cancelAtPeriodEnd &&
              s.status !== "TRIAL" &&
              s.status !== "READ_ONLY" &&
              (isAdmin ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setCancelOpen(true)}
                  disabled={cancel.isPending}
                >
                  Cancel subscription
                </Button>
              ) : (
                <span className="text-xs text-slate-500">
                  Only a workspace admin can cancel the subscription.
                </span>
              ))}
          </div>
        </div>
        {checkoutError && (
          <p role="alert" className="mt-3 text-sm text-red-700">
            {checkoutError}
          </p>
        )}
      </Card>

      <ConfirmDialog
        open={endTrialOpen}
        onClose={() => setEndTrialOpen(false)}
        onConfirm={() => {
          cancel.mutate(undefined, {
            onSuccess: (data) => toast(endTrialToast(data)),
            onError: () =>
              toast({
                title: "Trial not ended",
                description: "We couldn't end your trial. Nothing was changed.",
                variant: "error",
              }),
          });
          setEndTrialOpen(false);
        }}
        title="End your trial now?"
        description="Your workspace becomes read-only; exports still work."
        confirmLabel="End trial"
        variant="danger"
        loading={cancel.isPending}
      />

      <ConfirmDialog
        open={cancelOpen}
        onClose={() => setCancelOpen(false)}
        onConfirm={() => {
          cancel.mutate(undefined, {
            onSuccess: () =>
              toast({
                title: "Cancellation scheduled",
                ...(s.firstChargeAt && { description: "Your card will not be charged." }),
              }),
            // Fixed copy only, never the server's text.
            onError: () =>
              toast({
                title: "Cancellation failed",
                description: "We couldn't cancel your subscription. Nothing was changed.",
                variant: "error",
              }),
          });
          setCancelOpen(false);
        }}
        title="Cancel your subscription?"
        description={`${s.firstChargeAt ? "Your card will not be charged. " : ""}Your plan stays active until the end of the current period, then your workspace becomes read-only (exports still work). You can keep your plan any time before then.`}
        confirmLabel="Cancel subscription"
        cancelLabel="Keep my plan"
        variant="danger"
        loading={cancel.isPending}
      />

      <EnableAddonSheet
        addon={enableTarget}
        owned={enableTarget ? ownedQty(enableTarget.sku) : 0}
        annual={s.cycle === "ANNUAL"}
        trial={s.status === "TRIAL"}
        busy={enable.isPending}
        syncing={syncing}
        error={enableError}
        chargeAhead={chargeAhead}
        onConfirm={confirmEnable}
        onClose={() => setEnableTarget(null)}
      />

      <ConfirmDialog
        open={disableTarget != null}
        onClose={() => setDisableTarget(null)}
        onConfirm={confirmDisable}
        title={disableTarget ? `Disable ${disableTarget.name}?` : "Disable add-on?"}
        description="Turns this add-on off for your whole workspace. Your history is kept read-only."
        confirmLabel="Disable add-on"
        variant="danger"
        loading={disable.isPending}
      />

      {/* Usage */}
      <Card className="p-5">
        <h2 className="mb-4 text-sm font-semibold uppercase tracking-wide text-slate-500">
          Usage this cycle
        </h2>
        <div className="grid gap-4 sm:grid-cols-2">
          {usage.data?.map((m) => (
            <MeterBar key={m.meter} m={m} />
          ))}
          {usage.isLoading && <p className="text-sm text-slate-400">Loading usage…</p>}
        </div>
      </Card>

      {/* Add-ons */}
      <Card className="p-5">
        <h2 className="mb-4 text-sm font-semibold uppercase tracking-wide text-slate-500">
          Add-ons
        </h2>
        {!isAdmin && addonCatalog.length > 0 && (
          <p className="mb-2 text-sm text-slate-500">
            Only a workspace admin can turn add-ons on or off.
          </p>
        )}
        <div className="divide-y divide-slate-100">
          {addonCatalog.map((a) => {
            const on = activeSkus.has(a.sku);
            const comp = on && compSkus.has(a.sku);
            // M11: a stackable pack can be owned many times over; an admin can buy more of it (not
            // while it is a RouteFlow-managed comp, whose quantity is support's to change).
            const qty = on ? ownedQty(a.sku) : 0;
            const canBuyMore = isAdmin && a.stackable && on && !comp && qty < ADDON_QTY_MAX;
            const busy =
              (enable.isPending || disable.isPending) &&
              (enable.variables?.sku === a.sku || disable.variables?.sku === a.sku);
            // A capacity SKU is more of something, never "already had", even from a bad payload; an active row
            // keeps its Active state and Disable button.
            const alreadyHave =
              !on &&
              alreadyHaveSkus.has(a.sku) &&
              a.meteredKey == null &&
              a.capacityPerUnit == null;
            if (alreadyHave) {
              return (
                <div
                  key={a.sku}
                  data-addon-row={a.sku}
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3"
                >
                  <div className="min-w-0 flex-1 basis-40">
                    <span className="font-medium text-slate-800">{a.name}</span>
                    <p className="text-sm text-slate-500">You already have this.</p>
                  </div>
                </div>
              );
            }
            return (
              <div
                key={a.sku}
                data-addon-row={a.sku}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3"
              >
                <div className="min-w-0 flex-1 basis-40">
                  <div className="flex flex-wrap items-center gap-x-2">
                    <span className="font-medium text-slate-800">{a.name}</span>
                    {on && (
                      <span className="inline-flex items-center gap-1 whitespace-nowrap text-xs font-medium text-emerald-600">
                        <Check className="h-3 w-3" /> Active
                      </span>
                    )}
                    {on && a.stackable && qty > 1 && (
                      <span className="whitespace-nowrap text-xs font-medium tabular-nums text-slate-500">
                        × {qty}
                      </span>
                    )}
                  </div>
                  <p className="text-sm text-slate-500">
                    {comp ? (
                      "Included"
                    ) : (
                      <>
                        {money(a.monthlyPrice)}/mo
                        {a.stackable && qty > 1
                          ? ` each · ${money(roundMoney(a.monthlyPrice * qty))}/mo total`
                          : ""}
                        {a.includedAtPlan ? ` · included on ${a.includedAtPlan}+` : ""}
                      </>
                    )}
                  </p>
                </div>
                {isAdmin && (
                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                    {canBuyMore && (
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => openEnable(a)}
                        disabled={busy}
                      >
                        Buy more
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant={on ? "ghost" : "secondary"}
                      onClick={() => toggleAddon(a)}
                      disabled={busy}
                    >
                      {busy ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : on ? (
                        "Disable"
                      ) : (
                        "Enable"
                      )}
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
          {managedAddons.map((a) => (
            <div key={a.sku ?? a.name} className="flex items-center justify-between gap-4 py-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-medium text-slate-800">{a.name}</span>
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-emerald-600">
                    <Check className="h-3 w-3" /> Active
                  </span>
                </div>
                <p className="text-sm text-slate-500">
                  {a.comp === true
                    ? "Included · "
                    : a.monthly != null
                      ? `${money(a.monthly)}/mo · `
                      : ""}
                  Managed by RouteFlow
                </p>
              </div>
              <span className="shrink-0 text-xs text-slate-400">Contact support to change</span>
            </div>
          ))}
          {addonCatalog.length === 0 && managedAddons.length === 0 && (
            <p className="py-2 text-sm text-slate-400">No add-ons available.</p>
          )}
        </div>
      </Card>
    </div>
  );
}
