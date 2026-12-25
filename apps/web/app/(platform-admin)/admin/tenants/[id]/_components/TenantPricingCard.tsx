"use client";

import * as React from "react";
import { AdminCard } from "../../../../_components/AdminCard";
import { AdminModal } from "../../../../_components/AdminModal";
import { planLabel } from "../../../../_components/AdminBadge";
import { keptPrice, keptPriceNotUsed } from "./set-aside";
import {
  fetchTenantPricing,
  updateTenantPriceOverride,
  createTenantCheckout,
  fetchOpenPaymentLink,
  cancelOpenPaymentLink,
  tenantCheckoutErrorMessage,
  platformPricingErrorMessage,
  type TenantPricingResponse,
  type PriceOverrideEffective,
  type PriceSyncResult,
  type OpenPaymentLink,
} from "@/lib/api/platform-pricing";
import {
  fetchCatchupPlan,
  openCatchupCheckout,
  isCatchupAmountChanged,
  type CatchupReportView,
} from "@/lib/api/platform-catchup";
import { fetchPayRequest } from "@/lib/api/pay-request";
import { API_ERROR_CODES } from "@routeflow/types";
import { annualFromMonthly, fromCents } from "@routeflow/pricing";
import { formatMoney } from "@/lib/format";
import { fmtCalendarDate } from "@/lib/formatting";
import { codedToastCopy, genericToastCopy } from "@/lib/generic-toast-copy";
import { CopyButton } from "@/components/CopyButton";

const usd = (n: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(n);

/**
 * The confirm text's yearly clause for a typed monthly fee with no annual fee: ten months of it. Empty for a blank or
 * non-finite input, never a $0.00 figure (that reads as "free"; SA-1304 Y2, SA-B 7252502073).
 */
export function derivedYearlyClause(monthlyInput: string): string {
  if (monthlyInput.trim() === "" || !Number.isFinite(Number(monthlyInput))) return "";
  return ` and ${usd(annualFromMonthly(Number(monthlyInput)))}/yr (10× monthly — the annual custom fee is cleared)`;
}

/** W-2917: the Get Paid card sends staff here to set or change the price. */
export const PRICE_INPUT_ID = "tenant-price-monthly";
/** W-2917: and here, for a link to copy by hand, when the mail could not go out. */
export const PAYMENT_LINK_ID = "tenant-payment-link";

/** Whole cents from the plan JSON, printed through the one money formatter. No arithmetic on the figure. */
const usdCents = (cents: number) => formatMoney(fromCents(cents));

const CLAIM_HELD_COPY =
  "A payment link is already open for this business. Wait for it to be paid or to expire.";
const NOT_ELIGIBLE_COPY = "This business can't be moved to card payment yet.";
const PLAN_READ_FAILED_COPY = "Couldn't check how this business pays. Try again.";
const CANCEL_FAILED_COPY = "Couldn't cancel the link. Try again.";
/** The planner reads paid coverage from invoices and activation markers. A bank payment recorded on neither is the super admin's to catch before sending (SA-1210 G1). */
const PAID_THROUGH_CHECK_COPY =
  "Check that 'Paid through' matches what this business has paid. If they paid by bank and it isn't shown, record it first with Activate manually.";
const LINK_EXPIRED_COPY = "This link expired. Create a new one.";
const AMOUNT_CHANGED_COPY = "The amount changed. Check the new amount and try again.";

/** True when the plan read says this business is invoiced by hand with no Stripe subscription: the card-link path. */
const isInvoicedByHand = (r: CatchupReportView) => r.externalPayment && !r.hasStripeSubscription;

/** One plain sentence per refusal: a held claim by its own sentence, every code by the web's code-to-copy map. */
function refusalSentences(r: CatchupReportView): string[] {
  const out: string[] = [];
  const claimOnly = r.ineligible.length === 1 && r.ineligible[0] === "claim_held";
  if (r.ineligible.includes("claim_held")) out.push(CLAIM_HELD_COPY);
  for (const code of r.refusals) {
    if (code === API_ERROR_CODES.CATCHUP_NOT_ELIGIBLE && claimOnly) continue;
    out.push(codedToastCopy({ response: { status: 409, data: { code } } }) ?? NOT_ELIGIBLE_COPY);
  }
  if (out.length === 0) out.push(NOT_ELIGIBLE_COPY);
  return [...new Set(out)];
}

/** What the plan charges and when, in plain words, from the plan JSON only. */
function previewLines(r: CatchupReportView): string[] {
  const p = r.plan;
  if (!p.ok) return [];
  const lines = [`Paid through ${fmtCalendarDate(p.paidThrough)}`];
  const nothingToday = p.shape === "trial" || p.stub.belowStripeMinimum;
  lines.push(
    nothingToday
      ? "Nothing is charged today"
      : `When they pay, they're charged ${usdCents(p.stub.totalCents)} for the ${p.stub.label}`,
  );
  if (r.recurringCents != null) {
    lines.push(`${usdCents(r.recurringCents)}/month from ${fmtCalendarDate(p.trialEndAt)}`);
  }
  const n = p.voidInvoiceIds.length;
  if (n > 0) {
    lines.push(
      n === 1
        ? "1 open RouteFlow invoice is closed when they pay"
        : `${n} open RouteFlow invoices are closed when they pay`,
    );
  }
  return lines;
}

/**
 * SA-1206 R2: creating the card payment link for a business invoiced by hand. Everything shown is the plan JSON from
 * `GET …/billing/catchup-plan`; the confirm posts the plan's own `stub.totalCents`, exactly as read. The link
 * is shown by `OpenLinkPanel` and is never logged, toasted or sent anywhere else.
 */
function CatchupCreate({
  tenantId,
  report,
  onLink,
  onReread,
}: {
  tenantId: string;
  report: CatchupReportView | null;
  onLink: (url: string) => void;
  onReread: () => void;
}) {
  const [confirming, setConfirming] = React.useState(false);
  const [creating, setCreating] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const plan = report?.plan;
  const eligible = !!report && report.eligible && !!plan?.ok;

  const create = async () => {
    if (!plan || !plan.ok) return;
    setCreating(true);
    setError(null);
    try {
      const res = await openCatchupCheckout(tenantId, plan.stub.totalCents);
      setConfirming(false);
      if (res.checkoutUrl) onLink(res.checkoutUrl);
      else
        setError(
          "A payment link was created but could not be shown. Wait for it to expire, then try again.",
        );
    } catch (err) {
      setConfirming(false);
      if (isCatchupAmountChanged(err)) {
        // Never retried on its own: the admin reads the new amount first.
        setError(AMOUNT_CHANGED_COPY);
        onReread();
      } else {
        setError(genericToastCopy(err));
      }
    } finally {
      setCreating(false);
    }
  };

  return (
    <div>
      {error && (
        <div
          role="alert"
          className="mb-3 rounded-lg bg-red-900/30 px-4 py-3 text-sm text-red-300 ring-1 ring-red-700/50"
        >
          {error}
        </div>
      )}
      {eligible ? (
        <>
          <ul className="mb-3 flex list-none flex-col gap-1 text-sm text-slate-200">
            {(report ? previewLines(report) : []).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <button
            type="button"
            disabled={creating}
            onClick={() => setConfirming(true)}
            className="rounded-lg bg-indigo-700 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-indigo-600 disabled:opacity-50"
          >
            Create payment link
          </button>
        </>
      ) : (
        <ul className="flex list-none flex-col gap-1 text-sm text-amber-300">
          {(report ? refusalSentences(report) : []).map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      )}
      <AdminModal
        open={confirming && !!plan?.ok}
        onClose={() => setConfirming(false)}
        title="Create payment link?"
        footer={
          <>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              className="rounded-lg px-4 py-2 text-sm font-medium text-slate-400 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={creating}
              onClick={() => void create()}
              className="rounded-lg bg-indigo-700 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-600 disabled:opacity-50"
            >
              {creating ? "Creating…" : "Create payment link"}
            </button>
          </>
        }
      >
        <ul className="flex list-none flex-col gap-1 text-sm text-slate-300">
          {(report ? previewLines(report) : []).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        <p className="mt-3 text-sm text-slate-300">{PAID_THROUGH_CHECK_COPY}</p>
        <p className="mt-3 text-sm text-slate-300">
          The link opens Stripe&apos;s payment page. You can copy it again until it expires.
        </p>
      </AdminModal>
    </div>
  );
}

/** Local time of Stripe's own `expires_at` (the date too when it is not today); null when unreadable. */
function worksUntil(expiresAt: string, now: number): string | null {
  const t = new Date(expiresAt);
  if (Number.isNaN(t.getTime())) return null;
  const sameDay = t.toDateString() === new Date(now).toDateString();
  return t.toLocaleString(
    [],
    sameDay
      ? { hour: "numeric", minute: "2-digit" }
      : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" },
  );
}

/**
 * W-1338 PR-2 (SA-1267 rule 4): the one open payment link, both kinds. It comes from `GET …/billing/open-link`, so it is
 * shown again after a reload. The URL is held in this component's state only: never logged, toasted or stored.
 */
function OpenLinkPanel({
  link,
  cancelling,
  onCancel,
}: {
  link: OpenPaymentLink;
  cancelling: boolean;
  onCancel: () => void;
}) {
  const linkRef = React.useRef<HTMLElement | null>(null);
  const until = worksUntil(link.expiresAt, Date.now());
  return (
    <div className="rounded-lg bg-slate-700/30 p-3" data-testid="open-payment-link">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium text-white">Payment link ready</p>
        <CopyButton
          value={link.url}
          label="Copy payment link"
          failedText="Copy failed. Select the link"
          selectOnFail={linkRef}
          className="admin-tap inline-flex shrink-0 items-center gap-1 rounded px-2 py-1 text-xs font-medium text-indigo-300 hover:bg-indigo-900/40"
        />
      </div>
      <code
        ref={linkRef}
        className="mt-2 block break-all font-mono text-xs text-indigo-300"
        data-testid="card-payment-link-url"
      >
        {link.url}
      </code>
      {until && <p className="mt-2 text-xs text-slate-300">Works until {until}</p>}
      <button
        type="button"
        disabled={cancelling}
        onClick={onCancel}
        className="mt-3 rounded-lg bg-slate-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-slate-500 disabled:opacity-50"
      >
        Cancel link
      </button>
    </div>
  );
}

/** W-3058: the price that counts from the day of a waiting move. */
const movesLine = (m: TenantPricingResponse["moves"]) =>
  m ? `Moves to ${m.planName} on ${m.day} at ${usd(m.monthly)} a month.` : null;

/** What the admin is told after a save: the chosen mode, and what Stripe actually did with it. */
function savedMessage(
  sync: PriceSyncResult,
  asked: PriceOverrideEffective,
  moves: boolean,
): string {
  if (!sync.synced) return `Saved (${sync.reason ?? "no live subscription to sync"}).`;
  if (sync.unchanged)
    return "Saved - Stripe already billed this amount, so nothing was sent to it.";
  if (moves && sync.proration !== "create_prorations") return "Saved.";
  if (asked === "now_prorated" && sync.proration === "none") {
    return "Saved - this subscription isn't active (trial, past due or unpaid), so the change was not prorated: it applies from the next invoice.";
  }
  if (sync.proration === "create_prorations") {
    return "Saved - the live Stripe subscription was repriced now; the prorated adjustment lands on the next invoice.";
  }
  return "Saved - the live Stripe subscription will bill the new price at the next billing date.";
}

/**
 * Resolved tenant pricing (catalog vs custom fee) + Stripe checkout, mounted on the
 * tenant detail page's Billing & Subscription tab. This is the SOLE checkout entry
 * point for a tenant — it absorbs the page's former plain "Create Checkout Session"
 * button, which had no interval and used the retired env-price path.
 */
export function TenantPricingCard({
  tenantId,
  readAgainOn,
  onPricing,
  askInstead = false,
  plans = [],
}: {
  tenantId: string;
  /** Each pricing read, or null while the price is not known (just saved, or a failed read). Pass a stable function. */
  onPricing?: (p: TenantPricingResponse | null) => void;
  /** The business as the page last read it: a new read (a payment recorded) reads the pricing, link and pay plan again. */
  readAgainOn?: unknown;
  /** W-2917: Ask to Pay works for this business, so no new link is offered; one already open can still be canceled. */
  askInstead?: boolean;
  /** W-3058: the plans a special price may be saved for. None: only the plan the business is on. */
  plans?: readonly string[];
}) {
  const [pricing, setPricing] = React.useState<TenantPricingResponse | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [loadError, setLoadError] = React.useState<string | null>(null);

  const [monthlyInput, setMonthlyInput] = React.useState("");
  const [annualInput, setAnnualInput] = React.useState("");
  // W-3058: a special price is for one plan; null = the plan the business is on
  const [otherPlan, setOtherPlan] = React.useState<string | null>(null);
  const [effective, setEffective] = React.useState<PriceOverrideEffective>("next_cycle");
  // AUTOPAY-1 PR-A4: email the business's admins about a fee change (on by default; sent only when unticked).
  const [notify, setNotify] = React.useState(true);
  const [saving, setSaving] = React.useState(false);
  const [confirmAction, setConfirmAction] = React.useState<"set" | "clear" | null>(null);
  // W-3058: the business is on another plan than this form showed when the button was pressed
  const [movedMeanwhile, setMovedMeanwhile] = React.useState(false);
  const asking = React.useRef(false);
  const [msg, setMsg] = React.useState<{ type: "success" | "error"; text: string } | null>(null);

  const [confirmingLink, setConfirmingLink] = React.useState(false);
  const [linkTerms, setLinkTerms] = React.useState<string | null>(null);
  const [checkoutLoading, setCheckoutLoading] = React.useState(false);

  // W-1338 PR-2: the one open link of this business (either kind), read from the API; null when none is open.
  const [openLink, setOpenLink] = React.useState<OpenPaymentLink | null>(null);
  const [cancelling, setCancelling] = React.useState(false);
  const [linkError, setLinkError] = React.useState<string | null>(null);
  const [linkExpired, setLinkExpired] = React.useState(false);
  const [clockTick, setClockTick] = React.useState(0);

  // SA-1206 R2: how this business pays, from GET catchup-plan alone. Until it is read, neither block shows.
  const [payReport, setPayReport] = React.useState<CatchupReportView | null>(null);
  const [payReadFailed, setPayReadFailed] = React.useState(false);
  const [payReadError, setPayReadError] = React.useState(PLAN_READ_FAILED_COPY);

  const loadOpenLink = React.useCallback(
    (keepIfNone = false) => {
      fetchOpenPaymentLink(tenantId)
        .then((l) => setOpenLink((cur) => l ?? (keepIfNone ? cur : null)))
        .catch(() => {
          // Keep what is shown: the API itself refuses a second open link, so a failed read can't make a duplicate.
        });
    },
    [tenantId],
  );

  React.useEffect(() => {
    loadOpenLink();
  }, [loadOpenLink, readAgainOn]);

  const loadPayReport = React.useCallback(() => {
    setPayReadFailed(false);
    fetchCatchupPlan(tenantId)
      .then((r) => setPayReport(r))
      .catch((err) => {
        setPayReadError(codedToastCopy(err) ?? PLAN_READ_FAILED_COPY);
        // Never fall back to the ordinary Checkout: a business invoiced by hand would be refused there.
        setPayReport(null);
        setPayReadFailed(true);
      });
  }, [tenantId]);

  React.useEffect(() => {
    loadPayReport();
  }, [loadPayReport, readAgainOn]);

  /** W-2917: a card added in the free days is charged later, or a whole month at once: read now, said before the link. */
  const askForLink = () => {
    setLinkTerms(null);
    setConfirmingLink(true);
    fetchPayRequest(tenantId)
      .then((v) => setLinkTerms(v.cardLater))
      .catch(() => undefined); // the payment page itself still shows the amount
  };

  // The link expires at its own `expiresAt`: a timer, plus a re-check when the tab wakes or regains focus (timers
  // are delayed across sleep), plus the check below for a link already past its expiry when read. An expired link is
  // dropped so Create or Retry shows, and the plan is read again so a held-claim line never sits under it.
  React.useEffect(() => {
    const bump = () => setClockTick((n) => n + 1);
    document.addEventListener("visibilitychange", bump);
    window.addEventListener("focus", bump);
    return () => {
      document.removeEventListener("visibilitychange", bump);
      window.removeEventListener("focus", bump);
    };
  }, []);
  React.useEffect(() => {
    if (!openLink) return;
    const wait = Date.parse(openLink.expiresAt) - Date.now();
    if (Number.isNaN(wait)) return;
    if (wait <= 0) {
      setOpenLink(null);
      setLinkExpired(true);
      loadPayReport();
      return;
    }
    const id = setTimeout(() => setClockTick((n) => n + 1), Math.min(wait, 2_000_000_000));
    return () => clearTimeout(id);
  }, [openLink, clockTick, loadPayReport]);

  // The plan the fee boxes were filled for, undefined until pricing was read: only a read-again of the same plan leaves
  // the boxes (and any failure) alone.
  const filledFor = React.useRef<string | null | undefined>(undefined);
  const load = React.useCallback(
    (again = false) => {
      if (!again) {
        setLoading(true);
        setLoadError(null);
        onPricing?.(null);
      }
      fetchTenantPricing(tenantId)
        .then((data) => {
          setPricing(data);
          onPricing?.(data);
          setLoadError(null);
          const keepTyped = again && filledFor.current === data.planKey;
          filledFor.current = data.planKey;
          if (keepTyped) return;
          setOtherPlan(null);
          // Prefill from the RAW override columns the endpoint returns — never from the
          // resolved figures. Blanking the annual input here would make the next save
          // send `annual: null` and silently destroy a negotiated annual price (the
          // resolver would then re-derive it as 10× monthly and push that to Stripe).
          setMonthlyInput(data.override.monthly == null ? "" : String(data.override.monthly));
          setAnnualInput(data.override.annual == null ? "" : String(data.override.annual));
        })
        .catch((err) => {
          onPricing?.(null);
          if (again && filledFor.current !== undefined) return; // keep what is shown
          setLoadError(platformPricingErrorMessage(err, "Failed to load pricing"));
        })
        .finally(() => setLoading(false));
    },
    [tenantId, onPricing],
  );

  React.useEffect(() => {
    load(true); // the first read starts from the loading state above
  }, [load, readAgainOn]);

  const setAside = pricing?.setAside;
  const thisPlan = pricing?.planKey ?? null;
  // An older server doesn't answer `setAside` and refuses a price for a named plan
  const namesPlans = setAside !== undefined;
  const forOther = namesPlans && otherPlan !== null && otherPlan !== thisPlan;
  // W-3058: the price that counts from the day of a waiting move, unless the price typed here is for that very plan
  const move = forOther && otherPlan === pricing?.moves?.planKey ? null : pricing?.moves;
  const movesOn = movesLine(move);
  const forThisPlan = thisPlan ? ` for ${planLabel(thisPlan)}` : "";
  const typedPrice = (plan = "") =>
    `${monthlyInput.trim() === "" ? "the catalog price" : usd(Number(monthlyInput))}/mo${plan}${
      annualInput.trim() !== ""
        ? ` and ${usd(Number(annualInput))}/yr`
        : derivedYearlyClause(monthlyInput)
    }`;

  /** W-3058: the confirm speaks from a fresh read (another tab may have moved the business); what is typed stays. */
  const askToConfirm = async (action: "set" | "clear") => {
    if (asking.current) return;
    asking.current = true;
    const now = await fetchTenantPricing(tenantId, 5000).catch(() => null); // a failed or stuck read never stops the save
    asking.current = false;
    if (now) {
      filledFor.current = now.planKey;
      setPricing(now);
      onPricing?.(now);
    }
    setMovedMeanwhile(!!now && now.planKey !== thisPlan);
    setConfirmAction(action);
  };

  const applyOverride = async (clear: boolean) => {
    setSaving(true);
    setMsg(null);
    try {
      // Without a live subscription there is nothing to prorate: always the default.
      const asked: PriceOverrideEffective = hasLiveSubscription ? effective : "next_cycle";
      // A missing notify means yes on the API: send it only to opt out.
      const optOut = hasLiveSubscription && !notify ? { notify: false } : {};
      // W-3058: a plan is named only when the person picked it; else the server gets the plan this form shows, and
      // finds the right one if the business moved meanwhile
      const planKey = clear ? setAside?.planKey : forOther ? otherPlan : null;
      const forPlan = planKey ? { planKey } : namesPlans && thisPlan ? { shownOn: thisPlan } : {};
      const body = clear
        ? { monthly: null, annual: null, effective: asked, ...forPlan, ...optOut }
        : {
            monthly: monthlyInput.trim() === "" ? null : Number(monthlyInput),
            annual: annualInput.trim() === "" ? null : Number(annualInput),
            effective: asked,
            ...forPlan,
            ...optOut,
          };
      const result = await updateTenantPriceOverride(tenantId, body);
      // W-3058: what the server answered, never the figure typed: the business may have moved meanwhile
      const pays =
        pricing?.subscription.billingInterval === "year"
          ? `${usd(result.annual)} a year`
          : `${usd(result.monthly)} a month`;
      const done =
        !clear && result.setAside
          ? `Saved: ${keptPrice(result.setAside)}.`
          : clear && setAside
            ? "Removed."
            : savedMessage(result.sync, asked, !!result.moves);
      const moving = movesLine(result.moves);
      setMsg({
        type: "success",
        text: `${done} On ${planLabel(result.planKey)} the price is ${pays}.${moving ? ` ${moving}` : ""}`,
      });
      load();
      // the card link's amounts follow the price just saved, and a fee save closes the open link (SA-1267 rule 3)
      loadOpenLink();
      loadPayReport();
    } catch (err) {
      setMsg({
        type: "error",
        text: platformPricingErrorMessage(err, "Failed to save the custom fee"),
      });
    } finally {
      setSaving(false);
      setConfirmAction(null);
    }
  };

  /** A link just created: show it now, then read its expiry from the API. */
  const showCreated = (kind: OpenPaymentLink["kind"], url: string) => {
    setLinkError(null);
    setLinkExpired(false);
    setOpenLink({ kind, url, expiresAt: "" });
    loadOpenLink(true); // the link just made stays shown if this read comes back empty
  };

  const cancelLink = async () => {
    setCancelling(true);
    setLinkError(null);
    try {
      await cancelOpenPaymentLink(tenantId);
      setOpenLink(null);
      setLinkExpired(false);
      loadPayReport();
    } catch {
      setLinkError(CANCEL_FAILED_COPY);
    } finally {
      setCancelling(false);
    }
  };

  const doCheckout = async () => {
    setConfirmingLink(false);
    setCheckoutLoading(true);
    setMsg(null);
    try {
      // Monthly only: the API refuses Annual (SA-733 D6), so no interval is offered or sent.
      const res = await createTenantCheckout(tenantId);
      showCreated("card", res.checkoutUrl);
    } catch (err) {
      setMsg({
        type: "error",
        text: tenantCheckoutErrorMessage(err),
      });
    } finally {
      setCheckoutLoading(false);
    }
  };

  const hasLiveSubscription = pricing != null && pricing.subscription.status !== "none";
  const hasOverride =
    pricing != null && (pricing.override.monthly != null || pricing.override.annual != null);
  // W-3058: a save or a removal for a plan the business is not on, with no special price on this one
  const paysTheSame = confirmAction === "clear" ? !!setAside : forOther && !hasOverride;
  // A plan the catalog can't price (ENTERPRISE / isCustom, no custom fee yet) has no
  // resolved figures — the custom-fee editor below still renders, because those are
  // exactly the tenants that need it.
  const resolved =
    pricing != null && pricing.resolvable && pricing.monthly != null && pricing.annual != null;

  return (
    <AdminCard title="Pricing" className="lg:col-span-2">
      {loading ? (
        <p className="text-sm text-slate-400">Loading pricing…</p>
      ) : (
        <div className="flex flex-col gap-5">
          {loadError && (
            <div className="rounded-lg bg-red-900/30 px-4 py-3 text-sm text-red-300 ring-1 ring-red-700/50">
              {loadError}
            </div>
          )}

          {pricing && !pricing.resolvable && (
            <div className="rounded-lg bg-amber-900/20 px-4 py-3 text-sm text-amber-300 ring-1 ring-amber-700/40">
              This plan{pricing.planKey ? ` (${planLabel(pricing.planKey)})` : ""} has no catalog
              price — it is billed at a negotiated custom fee. Set one below before you ask this
              business to pay.
            </div>
          )}

          {/* Resolved price */}
          {resolved && pricing && (
            <div className="flex flex-wrap items-center gap-3">
              <div>
                <div className="flex items-baseline gap-2">
                  <span className="text-2xl font-bold text-white">{usd(pricing.monthly ?? 0)}</span>
                  <span className="text-sm text-slate-400">/mo</span>
                  <span className="text-sm text-slate-400">·</span>
                  <span className="text-sm text-slate-300">{usd(pricing.annual ?? 0)}/yr</span>
                </div>
                <p className="mt-0.5 text-xs text-slate-400">
                  {pricing.planName} ({pricing.planKey})
                </p>
              </div>
              <span
                className={`inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium ring-1 ${
                  hasOverride
                    ? "bg-amber-900/30 text-amber-400 ring-amber-600/30"
                    : "bg-slate-700 text-slate-300 ring-slate-600/30"
                }`}
              >
                {hasOverride ? "Custom fee" : "Catalog"}
              </span>
            </div>
          )}

          {pricing && setAside && (
            <p className="text-sm text-amber-300">
              {keptPriceNotUsed(setAside, planLabel(thisPlan ?? ""))}.
            </p>
          )}

          {/* Live subscription state */}
          {pricing && (
            <div className="rounded-lg bg-slate-700/30 px-3 py-2 text-xs text-slate-400">
              {pricing.subscription.status !== "none" ? (
                <>
                  Live Stripe subscription{" "}
                  <span className="font-mono text-slate-300">
                    {pricing.subscription.stripeSubId}
                  </span>
                  {" — "}
                  {pricing.subscription.status}. Choose below when a price change takes effect.
                </>
              ) : (
                "No live Stripe subscription yet — changes below only update the resolved price shown here."
              )}
            </div>
          )}

          {msg && (
            <div
              className={`rounded-lg px-4 py-3 text-sm ring-1 [overflow-wrap:anywhere] ${
                msg.type === "success"
                  ? "bg-green-900/30 text-green-300 ring-green-700/50"
                  : "bg-red-900/30 text-red-300 ring-red-700/50"
              }`}
            >
              {msg.text}
            </div>
          )}

          {/* Custom fee editor */}
          <div className="border-t border-slate-700 pt-4">
            <p className="mb-3 text-xs font-medium uppercase tracking-wider text-slate-400">
              Custom fee override
            </p>
            {namesPlans && thisPlan && plans.length > 1 && (
              <div className="mb-3">
                <label
                  htmlFor="tenant-price-plan"
                  className="mb-1 block text-xs font-medium text-slate-400"
                >
                  Plan this price is for
                </label>
                <select
                  id="tenant-price-plan"
                  value={otherPlan ?? thisPlan}
                  onChange={(e) =>
                    setOtherPlan(e.target.value === thisPlan ? null : e.target.value)
                  }
                  className="h-9 w-full rounded-lg border border-slate-600 bg-slate-700 px-3 text-sm text-white focus:border-indigo-500 focus:outline-none sm:w-auto"
                >
                  {plans.map((p) => (
                    <option key={p} value={p}>
                      {planLabel(p)}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-400">
                  Monthly (USD)
                </label>
                <input
                  id={PRICE_INPUT_ID}
                  aria-label="Monthly (USD)"
                  type="number"
                  min={0}
                  max={100000}
                  step="0.01"
                  value={monthlyInput}
                  onChange={(e) => setMonthlyInput(e.target.value)}
                  placeholder="Catalog price"
                  className="h-9 w-full rounded-lg border border-slate-600 bg-slate-700 px-3 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-slate-400">
                  Annual (USD){" "}
                  <span className="text-slate-400">(optional — defaults to 10× monthly)</span>
                </label>
                <input
                  aria-label="Annual (USD)"
                  type="number"
                  min={0}
                  max={100000}
                  step="0.01"
                  value={annualInput}
                  onChange={(e) => setAnnualInput(e.target.value)}
                  placeholder="10× monthly"
                  className="h-9 w-full rounded-lg border border-slate-600 bg-slate-700 px-3 text-sm text-white placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>
            {hasLiveSubscription && (
              <fieldset className="mt-3">
                <legend className="mb-1 text-xs font-medium text-slate-400">
                  When should the new price apply?
                </legend>
                <div className="flex flex-col gap-1.5 sm:flex-row sm:gap-5">
                  <label className="flex items-center gap-2 text-sm text-slate-200">
                    <input
                      type="radio"
                      name="price-override-effective"
                      checked={effective === "next_cycle"}
                      onChange={() => setEffective("next_cycle")}
                    />
                    Next billing date
                  </label>
                  <label className="flex items-center gap-2 text-sm text-slate-200">
                    <input
                      type="radio"
                      name="price-override-effective"
                      checked={effective === "now_prorated"}
                      onChange={() => setEffective("now_prorated")}
                    />
                    Now, prorated
                  </label>
                </div>
                <label className="mt-2 flex items-center gap-2 text-sm text-slate-200">
                  <input
                    type="checkbox"
                    checked={notify}
                    onChange={(e) => setNotify(e.target.checked)}
                  />
                  Email the business&apos;s admins about this change
                </label>
              </fieldset>
            )}
            <div className="mt-3 flex items-center gap-3">
              <button
                type="button"
                disabled={saving || monthlyInput.trim() === ""}
                onClick={() => void askToConfirm("set")}
                className="rounded-lg bg-indigo-700 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-indigo-600 disabled:opacity-50"
              >
                Save custom fee
              </button>
              {(hasOverride || setAside) && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void askToConfirm("clear")}
                  className="rounded-lg bg-slate-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-slate-500 disabled:opacity-50"
                >
                  {setAside
                    ? `Remove the ${planLabel(setAside.planKey)} price`
                    : "Clear (revert to catalog)"}
                </button>
              )}
            </div>
          </div>

          {/* How this business pays is read once (catchup-plan). Until then, and if the read fails, neither
              the card payment link nor the ordinary Checkout shows. */}
          {!askInstead && payReport == null && !payReadFailed && !openLink && (
            <p className="border-t border-slate-700 pt-4 text-sm text-slate-400">
              Checking how this business pays…
            </p>
          )}
          {!askInstead && payReport == null && payReadFailed && !openLink && (
            <div className="flex flex-wrap items-center gap-3 border-t border-slate-700 pt-4">
              <p role="alert" className="text-sm text-amber-300">
                {payReadError}
              </p>
              <button
                type="button"
                onClick={loadPayReport}
                className="rounded-lg bg-slate-600 px-3 py-1.5 text-sm font-semibold text-white transition-colors hover:bg-slate-500"
              >
                Retry
              </button>
            </div>
          )}

          {/* One "Payment link" section for both kinds (SA-1267 rule 4). An open link wins; otherwise a business
              invoiced by hand creates the catch-up link, and any other business with a price creates the ordinary
              one (the ordinary checkout refuses an invoiced-by-hand business: EXTERNAL_PAYMENT_USE_CATCHUP). */}
          {askInstead && !openLink && payReport?.plan?.ok && isInvoicedByHand(payReport) && (
            <p className="border-t border-slate-700 pt-4 text-sm text-slate-300">
              {previewLines(payReport)[0]}. {PAID_THROUGH_CHECK_COPY}
            </p>
          )}

          {(openLink || (!askInstead && (payReport || linkExpired))) && (
            <div
              id={PAYMENT_LINK_ID}
              tabIndex={-1}
              className="border-t border-slate-700 pt-4"
              data-testid="payment-link"
            >
              <p className="mb-3 text-xs font-medium uppercase tracking-wider text-slate-400">
                Payment link
              </p>
              {linkError && (
                <div
                  role="alert"
                  className="mb-3 rounded-lg bg-red-900/30 px-4 py-3 text-sm text-red-300 ring-1 ring-red-700/50"
                >
                  {linkError}
                </div>
              )}
              {openLink ? (
                <OpenLinkPanel
                  link={openLink}
                  cancelling={cancelling}
                  onCancel={() => void cancelLink()}
                />
              ) : (
                <>
                  {linkExpired && (
                    <p role="status" className="mb-3 text-sm text-amber-300">
                      {LINK_EXPIRED_COPY}
                    </p>
                  )}
                  {payReport && isInvoicedByHand(payReport) ? (
                    <div data-testid="card-payment-link">
                      <CatchupCreate
                        tenantId={tenantId}
                        report={payReport}
                        onLink={(url) => showCreated("catch_up", url)}
                        onReread={loadPayReport}
                      />
                    </div>
                  ) : (
                    payReport &&
                    resolved &&
                    pricing && (
                      <button
                        type="button"
                        disabled={checkoutLoading}
                        onClick={askForLink}
                        className="rounded-lg bg-slate-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-slate-500 disabled:opacity-50"
                      >
                        {checkoutLoading ? "Creating…" : "Create link"}
                      </button>
                    )
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      <AdminModal
        open={confirmingLink}
        onClose={() => setConfirmingLink(false)}
        title="Create a payment link?"
        footer={
          <>
            <button
              type="button"
              onClick={() => setConfirmingLink(false)}
              className="rounded-lg px-4 py-2 text-sm font-medium text-slate-400 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={checkoutLoading}
              onClick={() => void doCheckout()}
              className="rounded-lg bg-indigo-700 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-600 disabled:opacity-50"
            >
              Create link
            </button>
          </>
        }
      >
        <p className="text-sm text-slate-300">
          It opens Stripe&apos;s payment page. The link stops working within 24 hours.
        </p>
        {linkTerms && <p className="mt-3 text-sm text-slate-200">Tell them: “{linkTerms}”</p>}
      </AdminModal>

      <AdminModal
        open={confirmAction !== null}
        onClose={() => setConfirmAction(null)}
        title={confirmAction === "clear" ? "Clear custom fee?" : "Save custom fee?"}
        footer={
          <>
            <button
              type="button"
              onClick={() => setConfirmAction(null)}
              className="rounded-lg px-4 py-2 text-sm font-medium text-slate-400 hover:text-white"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => applyOverride(confirmAction === "clear")}
              className="rounded-lg bg-indigo-700 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-600 disabled:opacity-50"
            >
              {saving ? "Saving…" : "Confirm"}
            </button>
          </>
        }
      >
        <p className="text-sm text-slate-300">
          {movedMeanwhile && thisPlan && `This business is on ${planLabel(thisPlan)} now. `}
          {confirmAction === "clear"
            ? setAside
              ? `The ${keptPrice(setAside)} is removed.`
              : `This tenant will revert to the catalog price${forThisPlan} — both the monthly and the annual custom fee are cleared.`
            : forOther || movesOn
              ? `This price counts only on ${planLabel(forOther ? otherPlan : (thisPlan ?? ""))}: ${typedPrice()}.`
              : `This tenant will be billed ${typedPrice(forThisPlan)}.`}{" "}
          {confirmAction === "set" && setAside && `It replaces the ${keptPrice(setAside)}. `}
          {confirmAction === "set" &&
            forOther &&
            hasOverride &&
            `The price on ${planLabel(thisPlan ?? "")} goes back to the catalog price. `}
          {paysTheSame ? (
            `What this business pays on ${planLabel(thisPlan ?? "")} does not change.`
          ) : hasLiveSubscription && effective === "now_prorated" ? (
            <>
              It applies <strong className="text-white">now</strong>, prorated for the rest of the
              current period (the adjustment lands on the next invoice).
            </>
          ) : movesOn ? null : (
            <>
              It applies from the <strong className="text-white">next billing date</strong> - the
              current period is never prorated.
            </>
          )}{" "}
          {movesOn}
        </p>
      </AdminModal>
    </AdminCard>
  );
}
