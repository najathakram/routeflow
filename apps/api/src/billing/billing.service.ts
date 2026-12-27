import { TX_CONFLICT_MAX_ATTEMPTS } from "../common/tx-retry";
import { BRAND } from "../common/brand";
import { sellerDisplayName } from "../common/seller-display-name";
import {
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  BadRequestException,
  ConflictException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { randomUUID } from "crypto";
import { CronExpression } from "@nestjs/schedule";
import { LeaderCron } from "../common/cron-lock";
import { withAdvisoryLock, LockTimeoutError, LockUnavailableError } from "../common/db-locks";
import { BillingCycle, Prisma, TenantPlan } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import {
  appliedFrom,
  cancelOpenLink,
  listFinishedCheckouts,
  openCheckoutSession,
  ownFinishedCheckouts,
  readOpenLink,
  unhandledCheckouts,
  type SlotOffer,
  endedSubscriptions,
} from "./open-checkout-session";
import {
  PAY_NOW_META,
  PICK_META,
  type PayNowReason,
  isActiveNoCardPayNowSession,
  readPickSession,
  readPickTerms,
  type PickTerms,
  type CheckoutPick,
} from "./self-checkout-plan-pick";
import { EmailService } from "../email/email.service";
import { routeflowNotice } from "../email/routeflow-mail";
import { escapeHtml } from "../common/html-escape";
import {
  PAYMENT_FAILED_EMAIL_DEDUPE_STATUSES,
  PAYMENT_FAILED_EMAIL_ENTITY_TYPE,
  PAYMENT_FAILED_EMAIL_KIND,
  PAYMENT_FAILED_EMAIL_DEDUPE_DAYS,
  billingPauseMode,
  dunningEmailsFor,
  paymentReinstatable,
  paymentReinstatableWhere,
  STRIPE_CANCELLED_REASON,
  READ_ONLY_STATUS,
  TRIAL_REASON_PREFIX,
} from "./dunning-config";
import { adminLockedRefusal } from "./admin-lock-refusal";
import { isLinkPending, writeUnlinkedMarker } from "./link-pending";
import { TenantStatusGuard } from "../tenant/tenant-status.guard";
import { fromCents, roundMoney, toCents } from "@routeflow/pricing";
import {
  type PricePushOptions,
  type PricePushResult,
  afterOwnMove,
  hasCustomFee,
  priceOverrideIdempotencyKey,
  priceOverrideOf,
  sameOverride,
  prorationAllowedFor,
  isPermanentPricePushReason,
  prorationBehaviorFor,
  itemUnitAmount,
} from "./price-override";
import { accountAdminsOf } from "./account-admins";
import { StripeService } from "./stripe.service";
import { BillingEventService } from "./billing-event.service";
import { PlatformPricingService, type PricingSource } from "./platform-pricing.service";
import { PlanCatalogService } from "./plan-catalog.service";
import { pinPlanVersionTx } from "./plan-version-pin";
import { isPayingRow } from "./mrr.service";
import { cycleOfInterval } from "./subscribe-cycle-guard";
import {
  applyCouponStateTx,
  resetCouponState,
  syncCouponFromStripe,
  type CouponSyncOutcome,
} from "./coupon-state";
import { NO_COUPON } from "./coupon-unbilled";
import {
  BILLING_EVENTS,
  BillingEventType,
  planKeyToEnum,
  normalizePlanKey,
  planKeyFromEnum,
} from "./plan-catalog.constants";
import { BillingNotificationService } from "./billing-notification.service";
import { FirstChargeNoticeService } from "./first-charge-notice.service";
import { SubscriptionBillingExtras } from "./subscription-billing-extras";
import { paymentServiceUnreachable } from "./payment-service-unreachable";
import { PlanTransitionConfigService } from "./plan-transition-config.service";
import { SubscriptionMutationService } from "./subscription-mutation.service";
import { ScheduledPriceChangeService } from "./scheduled-price-change";
import {
  CHECKOUT_ADDON_EXPAND,
  CHECKOUT_ADDON_SKUS_KEY,
  listedCheckoutAddonSkus,
  checkoutAddonItems,
} from "./stripe-addon-items";
import { lockTenantForLedger } from "./addon-ledger";
import { coveredFromNow } from "./catchup-markers";
import {
  describeStubPeriod,
  type ScheduledMove,
  stubLines,
  trialEndFor,
  uncoveredSpans,
  walkCoverage,
} from "./catchup-plan";
import {
  CHECKOUT_MAX_LIFETIME_MS,
  checkoutAnchorParams,
  firstChargeAnchor,
  planCheckoutAnchor,
} from "./checkout-anchor";
import { liveTrialEnd, readTrialCharge } from "./trial-first-charge";
import { addBoundaryMonths, snapToBoundary } from "./rf-invoice/calendar-windows";
import { CatchupClaimService } from "./catchup-claim.service";
import { DunningService } from "./dunning.service";
import { AutoLockSwitchService } from "./auto-lock-switch.service";
import { autoLockAllowed, recordAutoLockSkip } from "./auto-lock-gate";
import {
  PAYMENT_GRACE_DAYS,
  overdueGraceDeadline,
  overdueSubscriptionWhere,
} from "./auto-lock-candidates";
import type { TransitionOpts } from "./dunning-core";
import { assertTenantNotPaymentOverdue } from "./payment-overdue";
import { transitionToActiveTx, type PauseExit } from "./transition-to-active";
import { claimRefusal, isCatchupSession, isCatchupSubscription } from "./catchup-claim";
import { armNeedsReconcile, clearNeedsReconcile } from "./needs-reconcile";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { isStripeResourceMissing } from "./addon.service";
import { billableAddonWhere } from "./addon-row";
import {
  billingSettingsUrl,
  SUSPENDED_REASON_SUBSCRIPTION_CANCELED,
} from "./billing-notification.templates";
import { writeAdminNotice } from "./manual-invoice-notice";
import { owedPriceMail } from "./plan-move-notice";
import { TENANT_PRICE_LOCK_SELF_SERVE_WAIT_MS, underTenantPriceLock } from "./price-lock";
import { billingIntervalOf } from "./subscribe-cycle-guard";
import { ADMIN_AUDIT_ENTITY, AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { retryOnTxConflict } from "../common/tx-retry";
import { NO_LIVE_SUBSCRIPTION, stopBillingIncludedAddonsTx } from "./addon-inclusion";
import { assertCheckoutSurface, type CheckoutSurface } from "./checkout-session-params";
import type { CheckoutPickLine, CheckoutStart } from "@routeflow/types";
import {
  checkoutConfirmLines,
  checkoutLineItems,
  monthDueLine,
  type CheckoutAddonLines,
} from "./checkout-lines";
import { pushedPriceNote } from "./catchup-session-params";
import { PUSHED_PRICE_META } from "./plan-change-stripe";
import { webBaseUrl } from "../config/web-base-url";
import {
  assertLivePaymentsAllowed,
  assertTenantLivePaymentsAllowed,
  isLivePaymentsRefusal,
  recordLivePaymentsHeld,
} from "./live-payments-wall";
import {
  API_BILLING_CANCEL_PATH,
  API_BILLING_PORTAL_RETURN_PATH,
  API_BILLING_RETURN_PATHS,
  billingReturnUrl,
} from "./billing-return-paths";
import {
  STRIPE_CHECKOUT_APPLIED_ACTION,
  STRIPE_CHECKOUT_ASYNC_FAILED_ACTION,
  STRIPE_CHECKOUT_ENTITY,
  STRIPE_CHECKOUT_FINISHED_ACTION,
  STRIPE_CHECKOUT_LEFT_TO_STAFF_ACTION,
  STRIPE_CHECKOUT_HOOK_FAILED_ACTION,
  STRIPE_CHECKOUT_LINK_ENTITY,
  STRIPE_CHECKOUT_LINKED_ACTION,
  STRIPE_CHECKOUT_DUPLICATE_ACTION,
  STRIPE_CHECKOUT_REFUSED_ACTION,
  STRIPE_CHECKOUT_STALE_ACTION,
  PARKED_CHECKOUT_ESCALATE_AFTER_DAYS,
  STRIPE_CHECKOUT_PARK_ESCALATED_ACTION,
  STRIPE_CHECKOUT_PARK_RESOLVED_ACTION,
  STRIPE_CHECKOUT_PAYMENT_PROCESSING_ACTION,
  STRIPE_CHECKOUT_PRICE_RESYNC_ACTION,
} from "./config-snapshot-audit.constants";
import {
  isLiveStripeSubscriptionStatus,
  isTerminalStripeSubscriptionStatus,
  stripeBaseItem,
  stripeInvoiceSubscriptionId,
  stripeRefId,
  stripeSubscriptionPeriod,
} from "./stripe-period";

/**
 * Clock skew allowed between a manual-activation marker (our database clock) and `session.created` (Stripe's):
 * a marker within this many seconds BEFORE the session counts as AFTER it, i.e. stale. Deliberately lopsided:
 * a false "stale" costs one refund notice an operator can act on (the duplicate is cancelled, nothing is lost),
 * a false "apply" costs the customer double billing (a card subscription on top of a manual invoice).
 */
const MANUAL_MARKER_SKEW_S = 60;

/** W-2917: on a session that charges nothing yet, the date the business had paid through when it was opened. */
const PAID_THROUGH_META = "paidThrough";
/** The payment recorded last when it was opened: a later one makes the session out of date, whatever dates it carries. */
const LAST_PAYMENT_META = "lastPayment";
/** What the days from there to the first charge would have cost, in cents: not billed, named in the staff notice. */
const UNBILLED_META = "unbilledCents";

/** On a trial, or locked by one (`READ_ONLY` for a `trial_*` reason): the business has never been activated by a payment. */
function isTrialState(tenant: { status: string; readOnlyReason: string | null }): boolean {
  return (
    tenant.status === "TRIAL" ||
    (tenant.status === READ_ONLY_STATUS &&
      (tenant.readOnlyReason ?? "").startsWith(TRIAL_REASON_PREFIX))
  );
}

/** Returned by the checkout transaction when the session was already applied (a redelivery). */
const ALREADY_APPLIED = Symbol("checkout-session-already-applied");

/**
 * P0 hotfix: the ONLY Checkout payment states that may ACTIVATE a tenant (and write the APPLIED marker). A card
 * completes `paid`; a 100%-off / free-trial session `no_payment_required`. A bank debit (ACH / SEPA) completes
 * `unpaid` and settles days later: that session is LINKED (customer, subscription, period, plan) but not activated
 * until `checkout.session.async_payment_succeeded` re-delivers it as `paid`. An absent status is NOT settled.
 */
const SETTLED_CHECKOUT_PAYMENT_STATUSES: ReadonlySet<string> = new Set([
  "paid",
  "no_payment_required",
]);

/** Why a completed checkout session is not applied (X1). */
type DuplicateVerdict = {
  reason: "duplicate_checkout" | "stale_checkout_manual";
  storedSubId: string | null;
};

/** Thrown inside the apply transaction when the under-the-lock re-check finds a duplicate: rolls it back. */
class DuplicateCheckoutSignal extends Error {
  constructor(readonly verdict: DuplicateVerdict) {
    super(`duplicate checkout: ${verdict.reason}`);
  }
}

/**
 * B1158: a paid checkout was PARKED (the superseded subscription's bank payment is still processing): nothing was
 * applied or cancelled; the webhook fails so Stripe redelivers, and the hourly sweep re-judges it. A ConflictException
 * subtype so the sweep can tell "still parked" from any other retryable conflict.
 */
class SupersededPaymentProcessingError extends ConflictException {
  constructor() {
    super(
      "The superseded subscription's payment is still processing — the checkout is parked and retried.",
    );
  }
}

/** A deadlock/serialization failure is a retryable race, not a "hook failed a paid checkout". */
const isDeadlockOrSerialization = (err: unknown): boolean => {
  const code = (err as { code?: string } | null)?.code;
  return code === "P2034" || code === "40P01" || /deadlock/i.test((err as Error)?.message ?? "");
};

/**
 * The ONE shape that disarms a scheduled plans-as-data downgrade (L-072: never hand-type it twice).
 * Spread by the two Stripe lifecycle handlers that must cancel a pending downgrade, both of which
 * are CANCELLATIONS superseding it: subscription deleted, and subscription updated to
 * cancel_at_period_end; and by a paid pick of another package (W-3024). A function, not a const, so each write gets a fresh mutable
 * `retainedUserIds` array Prisma's String[] input accepts.
 *
 * B216 (owner ruling 2026-09-14): REINSTATEMENT no longer disarms — see `scheduleLeftArmed()`.
 */
function disarmedDowngrade(): {
  downgradeToPlanKey: null;
  downgradeEffectiveAt: null;
  retainedUserIds: string[];
} {
  return { downgradeToPlanKey: null, downgradeEffectiveAt: null, retainedUserIds: [] };
}

/**
 * B216 (owner ruling 2026-09-14): a reinstatement LEAVES a tenant-chosen scheduled downgrade
 * armed and records that it did so. Paying an invoice is not a statement about which plan the
 * tenant wants — it settles a debt. The previous behaviour disarmed on any real non-ACTIVE→ACTIVE
 * transition, reasoning that a schedule which came due during the lapse would otherwise fire "the
 * first night after reactivation"; but firing IS the tenant's stated intent, and the disarm
 * silently revoked a choice only the tenant had made, with no event and no audit line, leaving
 * them on the plan they had asked to leave. `applyScheduledDowngrades` applies it when due (a
 * schedule already past due applies on the next pass). Mirrors the admin path's
 * `updateStatus()`, which leaves the schedule armed and names it in the admin audit meta.
 *
 * Returns the meta keys the SUBSCRIPTION_RESUMED ledger event carries — same key names the admin
 * audit uses — or `{}` when nothing is armed.
 */
export function scheduleLeftArmed(sub: {
  downgradeToPlanKey: string | null;
  downgradeEffectiveAt: Date | null;
}): { downgradeLeftArmed?: string; downgradeEffectiveAt?: string | null } {
  if (!sub.downgradeToPlanKey) return {};
  return {
    downgradeLeftArmed: sub.downgradeToPlanKey,
    downgradeEffectiveAt: sub.downgradeEffectiveAt?.toISOString() ?? null,
  };
}

/**
 * The checkout hook transaction's budget. OUR OWN number, not a Stripe-documented limit: Stripe's
 * webhook docs (https://docs.stripe.com/webhooks) only say to "quickly return a successful status
 * code (2xx) before any complex logic that could cause a timeout", list "(Timed out) ERR — the
 * destination server took too long to respond" as a failed delivery, and retry failures for up to
 * three days in live mode; they publish no seconds figure. So the budget is deliberately short
 * (Prisma's 5 s default is too small for a restore's per-row round trips, an unbounded one risks
 * the "timed out" failure): on timeout the transaction rolls back, the handler answers non-2xx and
 * Stripe's automatic retry runs the checkout again — nothing is lost, only delayed.
 */
const CHECKOUT_TX_OPTIONS = { timeout: 6_000, maxWait: 2_000 } as const;

/** SA-832b: the checkout completion and invoice.payment_succeeded of ONE payment land within this window of each other. */
const PAID_WHILE_LOCKED_CORRELATION_MS = 15 * 60 * 1000;
/**
 * SA-832b: what ops is told to do about a charge taken on a tenant that stays locked. The Stripe subscription is LIVE
 * and bills again every cycle, so refunding the charge alone is not enough - it must be cancelled, or the tenant
 * deliberately reinstated.
 */
const PAID_WHILE_LOCKED_NEXT_STEP = (stripeSubId: string | null | undefined): string => {
  const id = stripeSubId ?? "(unknown)";
  return (
    `The Stripe subscription ${id} is still live and keeps billing every cycle: refund the charge AND ` +
    `cancel the Stripe subscription ${id}, or reinstate the tenant deliberately.`
  );
};

const epochS = (ms: number) => Math.floor(ms / 1000);

/** What a confirm prints before Stripe opens: the terms the session of the same moment bills. */
export interface OfferConfirm {
  monthly: number;
  lines: CheckoutPickLine[];
  total: number;
  firstChargeAt: Date;
  /** W-2917 P3, a trial's card only: dollars taken today (0 = nothing) and the month they pay ("January 2027"). */
  chargesToday?: number;
  chargesTodayFor?: string | null;
  /** W-3091: set when the card line is a scheduled move's: that plan, and the day it moves. */
  move?: { planName: string; at: Date; source: PricingSource };
}

/** A pick of a DIFFERENT plan than the one the business is on (billed from its published version), else undefined. */
const movedPick = (pick: PickTerms | undefined): PickTerms | undefined =>
  pick && !pick.sameAsPinned ? pick : undefined;

/**
 * What the checkout's monthly lines come to over [from, to), each month priced at its own first day. With a move applied
 * to the card line (`later`), `monthly` is the plan's price before it; else the card line's own price.
 */
function monthsCents(
  {
    monthly,
    later,
    priceData,
    addons,
  }: {
    monthly: number;
    later: ScheduledMove | null;
    priceData: { unit_amount: number };
    addons: CheckoutAddonLines;
  },
  from: Date,
  to: Date,
): number {
  const rows = addons.lineItems.map((l, n) => ({
    sku: addons.skus[n],
    unitPrice: fromCents(l.price_data.unit_amount),
    quantity: l.quantity,
  }));
  const base = later ? monthly : fromCents(priceData.unit_amount);
  return stubLines(base, rows, from, to, later).reduce((sum, l) => sum + l.cents, 0);
}

@Injectable()
export class BillingService {
  private readonly logger = new Logger(BillingService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeService,
    private readonly email: EmailService,
    private readonly tenantStatusGuard: TenantStatusGuard,
    private readonly events: BillingEventService,
    private readonly pricing: PlatformPricingService,
    private readonly billingNotification: BillingNotificationService,
    // Lane B A2 / B593: a checkout that moves the plan snapshots/restores the tenant's feature
    // config in the same transaction as the subscription write (live flag, default off).
    private readonly planTransition: PlanTransitionConfigService,
    // SA-690 option A: the unbilled self-serve add-ons ride the card checkout as line items, and the
    // completion adopts the resulting Stripe items onto their rows (see SubscriptionMutationService).
    private readonly mutations: SubscriptionMutationService,
    // R1 option B: the `invoice.upcoming` trigger of a scheduled downgrade's Stripe price push.
    @Optional() private readonly scheduledPrice?: ScheduledPriceChangeService,
    // SA-733r3 N2: the October catch-up claim (completion / expiry / paid / failed hooks below).
    @Optional() private readonly catchup?: CatchupClaimService,
    // SA-733r7 PR-B3: dunning (the clock stamp, the hourly pause sweep, the invoice.paid resume).
    @Optional() private readonly dunning?: DunningService,
    // SA-775: the rollout pause on AUTOMATIC locks (reconcileCanceledSubscriptions, the Stripe-cancel webhook).
    @Optional() private readonly autoLocks?: AutoLockSwitchService,
    // SA-1547 PR-5: reads the catalog for a plan pick. A required provider (no @Optional): a module without it fails at boot, not at the first pick.
    private readonly catalog?: PlanCatalogService,
    // W-2917 P3: the "Card added" mail, on the day; its own hourly pass is the backstop.
    @Optional() private readonly firstCharge?: FirstChargeNoticeService,
    @Optional() private readonly extras?: SubscriptionBillingExtras,
  ) {
    // MRR has ONE writer: dunning's pause and resume book their delta through this class's transitionAndEmit.
    this.dunning?.bindTransition((...args) => this.transitionAndEmit(...args));
  }

  /**
   * Emit a signed MRR-ledger delta for a Stripe-driven status transition into (+1) or out of
   * (−1) the paying set, so the append-only BillingEvent ledger (and `ledgerMrr`/`momDelta`)
   * tracks the snapshot MRR across legacy-Stripe churn/reactivation.
   *
   * SA-140: gates on `deletedAt`/`class`/`planKey` — the 3 STABLE `isPayingRow` conditions never
   * touched by a Stripe webhook path — via the shared predicate (never re-derived separately).
   * `status` is deliberately NOT one of them here: it's exactly what's transitioning (`toStatus`,
   * fetched by `transitionAndEmit`'s caller), and `direction` (+1 entering / −1 leaving) already
   * encodes which side of the boundary this call is on — re-checking `status === "ACTIVE"` would
   * wrongly gate out every LEAVING transition (`toStatus` is CANCELLED/SUSPENDED there), so this
   * calls `isPayingRow` with `status` forced to `"ACTIVE"` to isolate just the other 3
   * conditions. Contribution = `roundMoney(base + Σ active add-ons − discount)`.
   *
   * Unlike the plans-as-data cron, add-on rows are intentionally NOT toggled: the snapshot
   * includes/excludes add-ons via `tenant.status`, Stripe suspend↔reactivate is reversible, and
   * SUSPENDED/CANCELLED tenants are hard-blocked from `subscribe()` — so there is no
   * subscribe()-reentry that would need the rows deactivated, and leaving them active keeps the
   * −/+ pair symmetric.
   */
  private async emitPayingDelta(
    tenantId: string,
    sub: {
      planKey: string | null;
      basePriceSnapshot: Prisma.Decimal | null;
      discount: Prisma.Decimal | null;
      couponFull: boolean;
    },
    tenant: { deletedAt: Date | null; class: string },
    direction: 1 | -1,
    event: BillingEventType,
    payload: Prisma.InputJsonValue,
    tx: Prisma.TransactionClient,
  ): Promise<void> {
    if (!isPayingRow({ ...tenant, status: "ACTIVE" }, sub.planKey, sub.couponFull)) return;
    // SA-693 / SHOULD-2: only BILLABLE add-ons count — a comp is a platform grant (never revenue), and one that
    // was billed before it became a comp can still carry a stale snapshot.
    const addons = await tx.tenantAddon.findMany({
      where: billableAddonWhere({ tenantId, active: true }),
      select: { priceSnapshot: true, quantity: true },
    });
    const addonMrr = addons.reduce(
      (s, a) => s + (a.priceSnapshot != null ? Number(a.priceSnapshot) : 0) * a.quantity,
      0,
    );
    const contribution = roundMoney(
      (sub.basePriceSnapshot != null ? Number(sub.basePriceSnapshot) : 0) +
        addonMrr -
        Number(sub.discount ?? 0),
    );
    await this.events.emit(tenantId, event, payload, {
      amountDelta: contribution ? direction * contribution : 0,
      tx,
    });
  }

  /**
   * Atomically transition a tenant's status (compare-and-swap via a conditional updateMany) and
   * emit the matching signed MRR delta EXACTLY ONCE, in the SAME transaction.
   *
   * The conditional `updateMany` is the idempotency key: concurrent, duplicate, or reordered
   * Stripe webhooks that target the same transition all race on the one row, and only the call
   * that actually flips the status (`count === 1`) emits — so the paired checkout/payment events
   * for a single reactivation, or a duplicate subscription.deleted, can't double-count. Because
   * the status write and the ledger append share one transaction, a failed emit rolls the status
   * back and the webhook/cron simply retries (no half-applied churn).
   *
   * @returns true iff THIS call performed the transition.
   */
  async transitionAndEmit(
    tenantId: string,
    statusWhere: Prisma.TenantWhereInput,
    toStatus: "ACTIVE" | "CANCELLED" | "SUSPENDED" | "READ_ONLY",
    direction: 1 | -1,
    event: BillingEventType,
    payload: Prisma.InputJsonValue,
    // SA-733r7 PR-B3: `tx` joins the caller's transaction (the dunning pause), `data` rides the same CAS (the
    // pause's `readOnlyReason`), `onExit` receives the Stripe pause to clear after commit (the dunning resume).
    opts?: TransitionOpts,
  ): Promise<boolean> {
    const exitBox: { exit: PauseExit | null } = { exit: null };
    const run = async (tx: Prisma.TransactionClient): Promise<boolean> => {
      let count: number;
      if (toStatus === "ACTIVE") {
        // The ONE path back to ACTIVE (SA-733r2 N5): also nulls readOnlyReason and clears the dunning clock + pause
        // in this tx - a Stripe-driven reactivation is a paying tenant, never read-only.
        const to = await transitionToActiveTx(tx, tenantId, {
          where: statusWhere,
          data: opts?.data,
        });
        count = to.count;
        exitBox.exit = to.exit;
      } else {
        ({ count } = await tx.tenant.updateMany({
          where: { ...statusWhere, id: tenantId },
          data: { ...(opts?.data ?? {}), status: toStatus },
        }));
      }
      if (count !== 1) return false;
      // SA-140: emitPayingDelta's gate needs the tenant's deletedAt/class (status/toStatus is
      // deliberately not part of its gate — see the function's own doc comment).
      const tenant = await tx.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { deletedAt: true, class: true },
      });
      // SA-736r M1: planKey, snapshot, discount AND couponFull are re-read HERE, inside the tx and after
      // the status CAS (which holds the Tenant row) - never taken from a `sub` read before the tx, which a
      // coupon sync or a plan change can overtake. An absent row is not paying: books nothing.
      const sub = await tx.tenantSubscription.findUnique({
        where: { tenantId },
        select: { planKey: true, basePriceSnapshot: true, discount: true, couponFull: true },
      });
      if (sub) await this.emitPayingDelta(tenantId, sub, tenant, direction, event, payload, tx);
      return true;
    };
    const done = opts?.tx ? await run(opts.tx) : await this.prisma.$transaction(run);
    if (done && toStatus === "ACTIVE") {
      // Leaving a pause also leaves Stripe's pause_collection (SA-733r3 F4), AFTER commit: here, or by the caller
      // that took `onExit` (a joined `tx` commits later, so only `onExit` can serve it).
      if (opts?.onExit) opts.onExit(exitBox.exit);
      else if (!opts?.tx) await this.dunning?.clearPauseAfterCommit(exitBox.exit);
    }
    return done;
  }

  /**
   * SA-736r M3: re-derive `couponFull` from Stripe (retrieve + upcoming-invoice preview, never the webhook
   * payload) and write it through the single writer. A failure THROWS - callers keep it OUTSIDE any best-effort
   * try/catch so the webhook ledger records an error and Stripe redelivers.
   */
  private syncCoupon(
    tenantId: string,
    stripeSubId: string,
    reason: string,
  ): Promise<CouponSyncOutcome> {
    return syncCouponFromStripe(
      { prisma: this.prisma, stripe: this.stripe, events: this.events },
      tenantId,
      stripeSubId,
      reason,
    );
  }

  /**
   * SA-736r M5: inside the checkout tx (the Tenant row is locked), a replaced `stripeSubId` takes the old
   * subscription's coupon columns with it. Read BEFORE the upsert; the reset runs AFTER it.
   */
  private async storedStripeSubIdTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
  ): Promise<string | null> {
    const row = await tx.tenantSubscription.findUnique({
      where: { tenantId },
      select: { stripeSubId: true },
    });
    return row?.stripeSubId ?? null;
  }

  private async resetCouponIfSubReplacedTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    previousSubId: string | null,
    newSubId: string,
  ): Promise<void> {
    if (previousSubId == null || previousSubId === newSubId) return;
    await applyCouponStateTx(tx, this.events, tenantId, NO_COUPON, {
      reason: "stripe_sub_replaced",
      tenantLockHeld: true,
    });
  }

  // ─── Stripe Customer ──────────────────────────────────────────────────────

  /**
   * Ensure the tenant has a Stripe customer ID. Creates one if missing.
   * Returns the Stripe customer ID.
   */
  async ensureStripeCustomer(tenantId: string): Promise<string> {
    if (!this.stripe.isConfigured) {
      throw new BadRequestException(
        "Stripe is not configured. Set STRIPE_SECRET_KEY to enable billing.",
      );
    }

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        subscription: true,
        config: { select: { businessName: true } },
      },
    });
    if (!tenant) throw new NotFoundException(`Tenant ${tenantId} not found`);

    // Already has a Stripe customer? (the common case: no lock, no write)
    if (tenant.subscription?.stripeCustomerId) {
      return tenant.subscription.stripeCustomerId;
    }

    assertLivePaymentsAllowed(tenant.class); // W-1464: no Stripe customer is created for a non-PRODUCTION business

    // Two concurrent checkouts for a tenant with no customer yet would each create one, and the second
    // upsert would orphan the first in Stripe. Serialize the create-and-store per tenant on the shared
    // billing advisory lock (cross-replica; never an in-process lock) and re-read the stored customer
    // INSIDE it, so the second caller finds the first's customer and creates nothing.
    try {
      const result = await withAdvisoryLock(
        { family: "billing", key: `customer:${tenantId}`, mode: "wait", waitMs: 10_000 },
        async () => {
          const stored = await this.prisma.tenantSubscription.findUnique({
            where: { tenantId },
            select: { stripeCustomerId: true },
          });
          if (stored?.stripeCustomerId) return stored.stripeCustomerId;

          // SA-1037 r3 PR-3: the NEW customer's email is the one account admin's (the same read billing
          // notifications use), or none. The `tenant-<id>@routeflow.app` placeholder is never written: that
          // domain is not verified as ours, so it must never be a delivery address for Stripe's emails.
          const [accountAdmin] = await accountAdminsOf(this.prisma, tenantId);

          const customer = await this.stripe.createCustomer({
            email: accountAdmin?.email,
            name: sellerDisplayName(tenant.config, tenant, tenant.slug),
            metadata: { tenantId, slug: tenant.slug },
          });

          // Upsert the subscription record with the Stripe customer ID
          await this.prisma.tenantSubscription.upsert({
            where: { tenantId },
            create: {
              tenantId,
              stripeCustomerId: customer.id,
              currentPlan: tenant.plan ?? "STARTER",
            },
            update: { stripeCustomerId: customer.id },
          });

          this.logger.log(`Created Stripe customer ${customer.id} for tenant ${tenantId}`);
          return customer.id as string;
        },
      );
      if (!result.acquired) {
        throw new ServiceUnavailableException(
          `Could not serialise the Stripe customer for tenant ${tenantId} — lock unavailable`,
        );
      }
      return result.value;
    } catch (e) {
      if (e instanceof LockTimeoutError || e instanceof LockUnavailableError) {
        this.logger.error(`Stripe customer lock unavailable for tenant ${tenantId}: ${e.message}`);
        throw new ServiceUnavailableException(
          `Could not serialise the Stripe customer for tenant ${tenantId} — retry shortly`,
        );
      }
      throw e;
    }
  }

  // ─── Checkout Session ──────────────────────────────────────────────────────

  /**
   * Creates a Stripe Checkout Session for a tenant to subscribe. Prices are computed
   * inline via `PlatformPricingService` (catalog or per-tenant custom fee) and sent to
   * Stripe as `price_data` — no env-configured Stripe Price IDs involved, so any
   * plan/tier the catalog knows about (including GROWTH/SCALE) can check out.
   * Returns the {@link CheckoutStart}: a url to visit (hosted) or, when BILLING_CHECKOUT_UI=embedded and the
   * surface is TENANT_SELF, a client secret that mounts the card form on our page (SA-1139).
   */
  async createCheckoutSession(
    tenantId: string,
    // SA-1139: `surface` is REQUIRED and never defaulted (the admin link is hosted, a tenant's own checkout follows the switch).
    // SA-1547 card-first: `pick` is a plan the business chose (nothing is written for it: the session carries the terms).
    // AUTOPAY-1 W1 (item 9): `verify` re-checks a bodyless Pay now's shown terms UNDER the hold (its `beforeOffer`), so a fee
    // written between the controller's fast compare and the hold is a 409, not a session at the new fee. A pick ignores it
    // (its gate already compares under the hold).
    // AUTOPAY-1 PR-A1 fix 1: `payNow` marks a bodyless Pay now opened under the active_no_card verdict (metadata + terms).
    opts: {
      interval?: "month" | "year";
      surface: CheckoutSurface;
      pick?: CheckoutPick;
      verify?: () => Promise<void>;
      payNow?: PayNowReason;
    },
  ): Promise<CheckoutStart> {
    assertCheckoutSurface(opts?.surface); // before anything is read, claimed or created

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { id: true, slug: true, status: true, readOnlyReason: true, trialEndsAt: true },
    });
    if (!tenant) throw new NotFoundException(`Tenant ${tenantId} not found`);
    // SA-832 row 453: never take money we will not honour. A tenant a payment may not reinstate (a lock an admin set, or
    // CANCELLED) gets a coded 409 HERE, before any Stripe call: the completion would leave it locked. The completion
    // re-judges (a session can outlive the lock's change), this is the up-front refusal.
    if (!paymentReinstatable(tenant.status, tenant.readOnlyReason)) {
      this.logger.warn(
        `createCheckoutSession refused tenant=${tenantId}: status ${tenant.status}${tenant.readOnlyReason ? ` (${tenant.readOnlyReason})` : ""} is not payment-reinstatable`,
      );
      throw adminLockedRefusal();
    }

    if (!this.stripe.isConfigured) throw paymentServiceUnreachable();

    const interval: "month" | "year" = opts?.interval === "year" ? "year" : "month";

    // The refusals that read the subscription, a catch-up claim, an overdue invoice and Stripe (a plan pick re-runs it under the hold).
    // a plan pick runs it ONCE, under the hold (`beforeOffer`): no second pair of Stripe reads out here
    if (!opts.pick) await this.assertCheckoutAllowed(tenantId);

    // SA-690 option A: every active self-serve add-on that has no Stripe item yet (a trial's, or a
    // pilot's) is billed on THIS checkout as one extra line. The live-subscription guard above runs
    // first (a tenant that cannot check out never has its add-on rows read); an annual checkout with
    // such an add-on is refused (409, ADDON_ANNUAL_NOT_SUPPORTED) before the customer or the session
    // is created. A read-only gate (no Stripe call, value unbound): the lines billed are read again under the slot's lock.
    // R-372 MINOR: a plan pick runs it (and the price gate below) under the hold, AFTER its own gate: both judge the CURRENT plan
    if (!opts.pick) await this.mutations.checkoutAddonLines(tenantId, interval, { readOnly: true });

    // SA-733 D6: a new subscription is MONTHLY only - an anchored annual checkout would bill a prorated slice of
    // the YEAR now (10-03 ruling: annual Stripe subscriptions are not offered). Refused before the customer or the session is created.
    if (interval === "year") {
      throw new BadRequestException({
        code: API_ERROR_CODES.CHECKOUT_ANNUAL_NOT_SUPPORTED,
        message: "Annual checkout is not available. Subscriptions are billed monthly.",
      });
    }

    // F3: the 91-minute 409 ahead of any Stripe write (the slot plans the anchor again under its lock). A live trial has no
    // such window (W-2917 P3): its first charge is never less than 72 hours away.
    if (!liveTrialEnd(tenant, new Date())) planCheckoutAnchor(new Date());

    // W-1338 (W9): an unpriceable business never gets a Stripe customer (throws BadRequest). Gate only: no Stripe call,
    // value unbound; the price billed is read under the slot's lock. The customer id is identity, not a term.
    if (!opts.pick)
      await this.pricing.checkoutPriceData(tenantId, interval, undefined, { readOnly: true });
    // A bodyless request resolves the customer now (as before). A plan pick resolves it UNDER the hold, after its refusals (m-2):
    // the gate, then the offer check, then the customer, then the session; a refused pick leaves no customer and no row.
    const pick = opts.pick;
    let customerId = "";
    let picked: PickTerms | undefined;
    const resolveCustomer = async () => (customerId = await this.ensureStripeCustomer(tenantId));
    if (!pick) await resolveCustomer();

    // W-1338: ONE slot for the admin link and Pay now; it reads the terms (checkoutOffer) only while it holds the lock.
    return openCheckoutSession(
      { prisma: this.prisma, stripe: this.stripe },
      {
        tenantId,
        customerId: pick ? resolveCustomer : customerId,
        surface: opts.surface,
        readOffer: () =>
          this.checkoutOffer(tenantId, tenant.slug, customerId, interval, picked, opts.payNow),
        // SA-1547: a plan pick's eligibility gate (ONCE per click), the subscription checks and the offer check (whitelist, LITE,
        // quoted fee, the one price rule) run UNDER the hold, after the wall and before any customer, list or session
        beforeOffer: pick
          ? async () => {
              await pick.gate();
              await this.assertCheckoutAllowed(tenantId);
              await this.mutations.checkoutAddonLines(tenantId, interval, { readOnly: true });
              await this.pricing.checkoutPriceData(tenantId, interval, undefined, {
                readOnly: true,
              });
              picked = await readPickTerms(
                { prisma: this.prisma, catalog: this.catalog! },
                tenantId,
                pick.planKey,
              );
            }
          : opts.verify,
      },
    );
  }

  /**
   * AUTOPAY-1 W2 fix round (R-664): every line a pick session for `planKey` would bill, for the confirm the quote answers:
   * the plan's line, then each add-on the checkout starts billing (a trial's add-on too), with the amounts the session
   * charges. `monthly` is the plan line's figure (AUTOPAY-1 PR-1 C3), read the way the session reads it (`readPickTerms`,
   * then {@link offerPlanPricing}): the pinned version and the business's own fee for the plan it is on, the published
   * price for another; the quote's CHECKOUT `monthly` is this, never the catalog `subtotalMonthly`. A pick the checkout
   * would refuse throws the same coded refusal here.
   */
  async checkoutPickLines(tenantId: string, planKey: string): Promise<OfferConfirm> {
    const terms = await readPickTerms(
      { prisma: this.prisma, catalog: this.catalog! },
      tenantId,
      planKey,
    );
    return this.offerConfirmLines(tenantId, terms);
  }

  /**
   * W2 fix round (after R-666): every line a bodyless Pay now session would bill, for its confirm (the plan the business
   * is on, then each add-on the checkout starts billing), with the amounts and the total. Read-only, no Stripe call.
   */
  async checkoutPayNowLines(tenantId: string, at?: Date): Promise<OfferConfirm> {
    return this.offerConfirmLines(tenantId, undefined, at);
  }

  /**
   * The confirm's lines for an offer: the reads {@link checkoutOffer} makes under the slot's lock (the same add-on line
   * builder, `checkoutAddonLines`, with the same plan judgment; the same plan price), read-only, through the same line
   * list ({@link checkoutLineItems} via {@link checkoutConfirmLines}). Never touches Stripe.
   */
  private async offerConfirmLines(
    tenantId: string,
    pick: PickTerms | undefined,
    /** W-3024: the card's own first charge date, where the caller knows one (a business paid by hand). */
    at?: Date,
  ): Promise<OfferConfirm> {
    const moved = movedPick(pick);
    const addons = await this.mutations.checkoutAddonLines(tenantId, "month", {
      readOnly: true,
      ...(moved ? { asPlanKey: moved.planKey } : {}),
    });
    const now = new Date();
    const trial = await readTrialCharge(this.prisma, tenantId, now);
    const { pricing, later } = await this.offerPlanPricing(
      tenantId,
      pick,
      at ?? trial?.startsAt ?? now,
      () => this.pricing.resolveTenantPricing(tenantId),
    );
    const card = later ?? pricing;
    const priceData =
      moved || later
        ? await this.pricing.checkoutPriceData(tenantId, "month", undefined, {
            plan: card,
            readOnly: true,
          })
        : await this.pricing.checkoutPriceData(tenantId, "month", undefined, { readOnly: true });
    const confirm = checkoutConfirmLines(card.planName, priceData, addons);
    const terms = { monthly: pricing.monthly, later, priceData, addons };
    return {
      monthly: roundMoney(card.monthly),
      ...confirm,
      firstChargeAt: trial?.startsAt ?? firstChargeAnchor(now),
      ...(later && {
        move: {
          planName: later.planName,
          at: snapToBoundary(later.effectiveAt),
          source: later.source,
        },
      }),
      ...(trial && {
        chargesToday: trial.monthDue
          ? fromCents(monthsCents(terms, addBoundaryMonths(trial.startsAt, -1), trial.startsAt))
          : 0,
        chargesTodayFor: trial.monthDue,
      }),
    };
  }

  /**
   * The plan an offer is for: a DIFFERENT picked plan at its published price, else the plan the business is on, from
   * `pinned` (its pin and own fee). The read is passed in so the slot's reader (`checkoutOffer`) names it under the lock.
   * `later` is what the card line costs instead when the business's scheduled move has applied by `at`.
   */
  private async offerPlanPricing(
    tenantId: string,
    pick: PickTerms | undefined,
    at: Date,
    pinned: () => Promise<{ planKey: string; planName: string; monthly: number }>,
  ) {
    if (pick && !pick.sameAsPinned) {
      const { planKey, planName, monthly } = pick;
      return { pricing: { planKey, planName, monthly: monthly! }, later: null };
    }
    const pricing = await pinned();
    return { pricing, later: await this.pricing.scheduledPrice(tenantId, at) };
  }

  /**
   * The checkout's refusals that read the business's subscription, any catch-up claim, an overdue invoice and Stripe.
   * Called outside the lock as the fast refusal, and again under a plan pick's hold (`beforeOffer`).
   */
  private async assertCheckoutAllowed(tenantId: string): Promise<void> {
    // A second checkout on a tenant that already has a live subscription creates a
    // SECOND Stripe subscription on the same customer: both invoice every cycle, and
    // the completion webhook overwrites `stripeSubId`, orphaning the first one where
    // nothing in RouteFlow can see (or cancel) it. Price changes never need a new
    // checkout — they ride the existing subscription via syncStripeSubscriptionPrice.
    // NOTE: this read is deliberately NOT under the Tenant lock. It is a fast refusal, not a guarantee: the claim's
    // authority is the locked CAS in CatchupClaimService.openClaim, and a catch-up completing in between is stopped
    // by the settle-side verification (the session's own subscription), so a race here cannot double-void.
    const existingSub = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: { stripeSubId: true, externalPayment: true, catchupState: true },
    });
    // SA-733r5 / Opus B1: while a catch-up claim is held, an ORDINARY checkout would create a second subscription
    // whose first paid invoice could be mistaken for the catch-up's. Refused with the claim's own coded 409.
    const held = claimRefusal(existingSub?.catchupState);
    if (held) throw held;
    // SA-733r M1 (PR-B3): a tenant that owes an overdue invoice cannot buy its way out through a new checkout.
    await assertTenantNotPaymentOverdue(
      { prisma: this.prisma, stripe: this.stripe, logger: this.logger },
      tenantId,
      "checkout",
    );
    // W-2917: a card ended for a recorded payment is judged as the stored one, so its link still opens once it is over.
    const cardSubId =
      existingSub &&
      (existingSub.stripeSubId ?? (await endedSubscriptions(this.prisma, tenantId)).last);
    // Ruling (item 8): a manual-pay (externalPayment) tenant completes card setup ONLY through the catch-up flow,
    // which prices the unpaid periods and voids exactly what it bills. No ordinary checkout for them.
    if (existingSub?.externalPayment === true && !cardSubId) {
      throw new ConflictException({
        code: API_ERROR_CODES.EXTERNAL_PAYMENT_USE_CATCHUP,
        message:
          "Your account is invoiced directly. Card setup is completed through your RouteFlow contact - " +
          "they will send you a secure payment link.",
      });
    }
    if (cardSubId) {
      let liveStatus: string | undefined;
      try {
        liveStatus = (await this.stripe.getSubscription(cardSubId))?.status;
      } catch (err) {
        if (!isStripeResourceMissing(err)) {
          // Not "Stripe does not know it": nothing is known about the subscription, and a second checkout
          // would bill the tenant twice if it is live. Fail closed with fixed copy — never Stripe's text.
          this.logger.error(
            `createCheckoutSession tenant ${tenantId}: could not read subscription ${cardSubId} at Stripe: ${(err as Error)?.message}`,
          );
          throw paymentServiceUnreachable(err);
        }
        // Stripe no longer knows this subscription (deleted / wrong account) — the
        // stored id is stale, so a fresh checkout is the correct recovery.
        liveStatus = undefined;
      }
      if (isLiveStripeSubscriptionStatus(liveStatus)) {
        throw new BadRequestException(
          `Tenant already has a ${liveStatus} Stripe subscription (${cardSubId}). ` +
            `Change its price with the custom fee / plan price tools (applies at the next ` +
            `billing cycle) — creating another checkout would bill the tenant twice. Cancel ` +
            `the existing subscription first if you really need a new one.`,
        );
      }
    }
  }

  /**
   * The terms and body of a new subscription session. Called ONLY by the slot, under the tenant-price lock.
   * SA-733 D6 / M6: ALWAYS an explicit anchor (the next 1st, 12:00 UTC), prorations created, and a session that
   * expires before the anchor so it can never complete after it (Stripe would then charge the full period).
   * The inline price_data line needs no env-configured Stripe Price.
   */
  private async checkoutOffer(
    tenantId: string,
    slug: string,
    customerId: string,
    interval: "month",
    /** SA-1547 PR-5: the plan the business picked (read under the hold). Absent = today's offer, from the pinned plan, unchanged. */
    pick?: PickTerms,
    /** AUTOPAY-1 PR-A1 fix 1: the Pay now marker; absent = today's session, byte for byte. */
    payNow?: PayNowReason,
  ): Promise<SlotOffer> {
    // A DIFFERENT plan is billed from its PUBLISHED version (price and included add-ons); the plan it is on, from its pin.
    const moved = movedPick(pick);
    const addons = await this.mutations.checkoutAddonLines(
      tenantId,
      interval,
      moved ? { asPlanKey: moved.planKey } : {},
    );
    const now = new Date();
    // W-2917 P3: with days left in the trial the card is charged after it (trial-first-charge.ts), never on the anchor
    const trial = await readTrialCharge(this.prisma, tenantId, now);
    const anchor = trial ? null : planCheckoutAnchor(now);
    // W-2917: paid by hand and still ahead, with no card stored: the card is taken today and first charged when that runs
    // out, by the invoiced-by-hand link's own date rule. The days up to that 1st are named in the completion's notice.
    const held = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: { externalPayment: true, stripeSubId: true },
    });
    const paid =
      held?.externalPayment && !held.stripeSubId
        ? await coveredFromNow(this.prisma, tenantId)
        : null;
    let paidThrough = paid?.until ?? null;
    const lastPayment = paid?.lastPayment ?? "";
    // a business paid ahead by hand keeps that date, trial or not
    let startsAt = paidThrough
      ? trialEndFor({ start: snapToBoundary(paidThrough), now })
      : (trial?.startsAt ?? null);
    // a stretch already paid that starts by the card's next 1st is never charged again: the card starts after it
    const paidNext = () =>
      paid?.windows.find(
        (w) =>
          w.status === "PAID" &&
          snapToBoundary(w.periodStart) <= (startsAt ?? anchor!.anchorAt) &&
          snapToBoundary(w.periodEnd) > (startsAt ?? now),
      );
    for (let next = paidNext(); paid && next; next = paidNext()) {
      paidThrough = walkCoverage(snapToBoundary(next.periodEnd), paid.windows).paidThrough;
      startsAt = trialEndFor({ start: paidThrough, now });
    }
    // W-3024: priced for the card's first charge when that is deferred, else for today (Stripe prorates from this line)
    const { pricing, later } = await this.offerPlanPricing(tenantId, pick, startsAt ?? now, () =>
      this.pricing.resolveTenantPricing(tenantId),
    );
    const card = later ?? pricing;
    const priceData =
      moved || later
        ? await this.pricing.checkoutPriceData(tenantId, interval, undefined, { plan: card })
        : await this.pricing.checkoutPriceData(tenantId, interval);
    // the months before the card starts are not at its price: each is priced at its own first day
    const terms = { monthly: pricing.monthly, later, priceData, addons };
    const unbilledCents =
      paidThrough && startsAt ? monthsCents(terms, snapToBoundary(paidThrough), startsAt) : 0;
    // the ONE line list (the pick confirm lists the same, checkoutConfirmLines)
    const lineItems = checkoutLineItems(priceData, addons);
    const monthDue =
      trial?.monthDue && !paidThrough
        ? [
            monthDueLine(
              monthsCents(terms, addBoundaryMonths(trial.startsAt, -1), trial.startsAt),
              trial.monthDue,
            ),
          ]
        : [];
    const baseUrl = webBaseUrl();
    // the terms a PAID pick session is completed on; a bodyless session carries none of this
    const pickMeta: Record<string, string> = pick
      ? {
          [PICK_META.selfPick]: "1",
          [PICK_META.planVersionId]: pick.planVersionId,
          [PICK_META.quotedMonthly]: String(card.monthly),
        }
      : {};
    // The SKUs also ride the subscription itself, so a later reader of the subscription (not just the session) can
    // see which add-ons its first invoice billed.
    const subMeta = {
      ...(addons.skus.length ? { tenantId, [CHECKOUT_ADDON_SKUS_KEY]: addons.skus.join(",") } : {}),
      // W-3024: only a card a move priced (`later` is null for a different picked plan)
      ...(later && pushedPriceNote(pricing.planKey, priceData.unit_amount)),
    };
    return {
      terms: {
        planKey: pricing.planKey,
        unitAmount: priceData.unit_amount,
        addonSkus: addons.skus,
        addonLines: addons.lineItems.map((l) => ({
          unitAmount: l.price_data.unit_amount,
          quantity: l.quantity,
        })),
        anchorAt: startsAt ?? anchor!.anchorAt,
        ...(paidThrough ? { paidThrough, lastPayment } : {}),
        ...(trial ? { chargesToday: monthDue[0]?.price_data.unit_amount ?? 0 } : {}),
        ...(pick ? { planVersionId: pick.planVersionId } : {}),
        ...(payNow ? { payNow } : {}),
      },
      params: {
        customer: customerId,
        mode: "subscription",
        line_items: [...lineItems, ...monthDue],
        // nothing charged: the return page says "Card added", not "Payment received"
        success_url: billingReturnUrl(
          baseUrl,
          startsAt && !monthDue.length
            ? API_BILLING_RETURN_PATHS.cardAdd
            : API_BILLING_RETURN_PATHS.plan,
        ),
        cancel_url: billingReturnUrl(baseUrl, API_BILLING_CANCEL_PATH),
        metadata: {
          tenantId,
          slug,
          ...(paidThrough
            ? {
                [PAID_THROUGH_META]: paidThrough.toISOString(),
                [LAST_PAYMENT_META]: lastPayment,
                [UNBILLED_META]: String(unbilledCents),
              }
            : {}),
          planKey: pricing.planKey,
          interval,
          ...pickMeta,
          ...(payNow ? { [PAY_NOW_META.reason]: payNow } : {}),
          ...(addons.skus.length ? { [CHECKOUT_ADDON_SKUS_KEY]: addons.skus.join(",") } : {}),
        },
        expires_at: anchor?.expiresAt ?? epochS(now.getTime() + CHECKOUT_MAX_LIFETIME_MS),
        subscription_data: {
          // Checkout rejects a trial beside an anchor: one or the other
          ...(startsAt ? { trial_end: epochS(startsAt.getTime()) } : checkoutAnchorParams(anchor!)),
          // a plan-only checkout with no move sends none
          ...(Object.keys(subMeta).length ? { metadata: subMeta } : {}),
        },
      },
    };
  }

  getOpenLink(tenantId: string) {
    return readOpenLink({ prisma: this.prisma, stripe: this.stripe }, tenantId);
  }

  cancelOpenLink(tenantId: string) {
    return cancelOpenLink({ prisma: this.prisma, stripe: this.stripe }, tenantId);
  }

  // ─── Price sync (admin-driven price changes → live Stripe subscriptions) ──────

  /**
   * Push the tenant's currently-resolved price (override or catalog) onto its live
   * Stripe subscription, taking effect at the NEXT BILLING CYCLE
   * (`proration_behavior: "none"` — owner decision, never mid-period). No-ops with a
   * `reason` when there is no active Stripe subscription to update.
   *
   * Also reconciles the MRR ledger (basePriceSnapshot + a signed BillingEvent
   * `amountDelta`) so reported revenue follows the price actually charged.
   *
   * D8: `opts.pushed` is a push the caller already made Stripe-first (before writing the override), so
   * only the ledger half runs here; `opts.effective` / `proposed` / `version` shape a push made here.
   */
  async syncStripeSubscriptionPrice(
    tenantId: string,
    opts?: PricePushOptions & { pushed?: PricePushResult },
  ): Promise<PricePushResult> {
    // Resolve FIRST: an unresolvable price (isCustom plan with no custom fee) must be a
    // clean no-op result, not a thrown 400 out of a "sync" call — callers fan this out.
    let pricing: Awaited<ReturnType<PlatformPricingService["resolveTenantPricing"]>>;
    try {
      pricing = await this.pricing.resolveTenantPricing(tenantId);
    } catch (err) {
      // resolveTenantPricing signals a business outcome (no fee, unknown plan, missing tenant) with an
      // HttpException: that is `price_unresolvable`. Anything else (a Prisma / connection error, a timeout, an
      // unknown Error) is infrastructure and TRANSIENT: its own reason, so the checkout webhook throws and Stripe
      // redelivers instead of acknowledging a lookup that merely failed.
      if (err instanceof HttpException) {
        this.logger.warn(
          `Cannot sync Stripe price for tenant ${tenantId}: ${(err as Error).message}`,
        );
        return { synced: false, reason: "price_unresolvable" };
      }
      this.logger.error(`Price lookup failed for tenant ${tenantId}`, err as Error);
      return { synced: false, reason: "pricing_lookup_failed" };
    }

    const result = opts?.pushed ?? (await this.pushResolvedPriceToStripe(tenantId, opts));
    // Reported MRR must follow the money: basePriceSnapshot is what MrrService prices
    // every paying tenant from, and Σ BillingEvent.amountDelta is what it reconciles
    // against — so a price change writes BOTH, whatever Stripe did.
    await this.reconcilePriceLedger(tenantId, pricing.monthly, pricing.planKey, result);
    // N4: the ledger half landed behind the Stripe push (both agree again): the push's flag comes down.
    if (result.synced) {
      await clearNeedsReconcile(
        { prisma: this.prisma, logger: this.logger },
        tenantId,
        result.reconcile,
      );
    }
    return result;
  }

  /** The Stripe half of `syncStripeSubscriptionPrice` (no ledger side effects). */
  async pushResolvedPriceToStripe(
    tenantId: string,
    opts?: PricePushOptions,
  ): Promise<PricePushResult> {
    const sub = await this.prisma.tenantSubscription.findUnique({ where: { tenantId } });
    if (!sub?.stripeSubId) {
      return { synced: false, reason: "no_active_stripe_subscription" };
    }
    // SA-1332 R1: while a checkout's link is pending its subscription's terms belong to that checkout. No price writer
    // that pushes through here (a catalog fan-out, a custom fee, a reconcile retry) re-prices it until the checkout is
    // applied or unlinked: the settle's own re-sync then prices what the tenant holds. Deliberately NOT a push failure (price-override.ts): an
    // override saves locally with Stripe untouched, and heals at that re-sync.
    if (await isLinkPending(this.prisma, tenantId, sub.stripeSubId)) {
      return { synced: false, reason: "subscription_link_pending" };
    }
    if (!this.stripe.isConfigured) {
      return { synced: false, reason: "stripe_not_configured" };
    }

    let stripeSub: any;
    try {
      stripeSub = await this.stripe.getSubscription(sub.stripeSubId);
    } catch (err) {
      this.logger.error(
        `Failed to retrieve Stripe subscription for tenant ${tenantId}`,
        err as Error,
      );
      return { synced: false, reason: "stripe_retrieve_failed" };
    }

    // SA-733r M7: past_due / unpaid are live — an owner price change must reach their next invoice.
    // A Stripe-side `paused` (or incomplete) subscription is skipped: a price change made while it is
    // paused does NOT reach Stripe, so the resume path (B3) must reconcile the price on resume.
    if (!isLiveStripeSubscriptionStatus(stripeSub.status)) {
      return { synced: false, reason: `subscription_not_active_${stripeSub.status}` };
    }

    // #2440: the base-plan item — never an add-on item Stripe happened to list first, which
    // this sync would otherwise overwrite with the plan price.
    const addonIds = await this.addonItemIds(tenantId);
    const item = stripeBaseItem(stripeSub, addonIds);
    if (!item) {
      return { synced: false, reason: "no_subscription_item" };
    }
    // SA-461: stripeBaseItem falls back to the first item (right for the period read); here that
    // fallback would be an add-on, so there is no base-plan item to reprice.
    if (addonIds.has(item.id)) {
      return { synced: false, reason: "no_base_item" };
    }

    const itemInterval = item.price?.recurring?.interval;
    const interval: "month" | "year" =
      itemInterval === "year" || itemInterval === "month"
        ? itemInterval
        : sub.billingInterval === "year"
          ? "year"
          : "month";

    let priceData: Awaited<ReturnType<PlatformPricingService["checkoutPriceData"]>>;
    let note: Record<string, string> | undefined;
    try {
      // W-3024: after a checkout the card takes the price of its first charge; the ledger stays on today's plan
      const trialEnd = stripeSub.status === "trialing" ? stripeSub.trial_end : null;
      const later = opts?.atFirstCharge
        ? await this.pricing.scheduledPrice(
            tenantId,
            trialEnd ? new Date(trialEnd * 1000) : new Date(),
          )
        : null;
      priceData = later
        ? await this.pricing.checkoutPriceData(tenantId, interval, undefined, {
            plan: { ...later, monthly: interval === "year" ? later.annual : later.monthly },
          })
        : opts?.proposed
          ? await this.pricing.checkoutPriceData(tenantId, interval, opts.proposed)
          : await this.pricing.checkoutPriceData(tenantId, interval);
      // the undo's note: written with a moved price, cleared when the card goes back to today's
      if (later) note = pushedPriceNote(sub.planKey, priceData.unit_amount);
      else if (opts?.atFirstCharge && stripeSub.metadata?.[PUSHED_PRICE_META])
        note = { [PUSHED_PRICE_META]: "" };
    } catch (err) {
      // A pricing refusal (no resolvable price) is an HttpException the caller already handles; anything else is
      // Stripe failing to hand back the plan product the line points at.
      if (err instanceof HttpException) throw err;
      this.logger.error(
        `Failed to ensure the Stripe plan product for tenant ${tenantId}'s price sync`,
        err as Error,
      );
      // A database error (the catalog or Prisma read under checkoutPriceData) is not Stripe failing: label it
      // as the lookup failure it is. Both are transient and both stop a Stripe-first write.
      const e = err as { name?: string; code?: string };
      if (e?.name?.startsWith("Prisma") || /^P\d{4}$/.test(e?.code ?? "")) {
        return { synced: false, reason: "pricing_lookup_failed" };
      }
      return { synced: false, reason: "stripe_product_create_failed" };
    }
    const effective = opts?.effective ?? "next_cycle";
    // A mid-period proration on a delinquent subscription would pile onto an invoice nobody pays: past_due /
    // unpaid always take the change at the next invoice, whatever was asked.
    const proration = prorationAllowedFor(stripeSub.status)
      ? prorationBehaviorFor(effective)
      : "none";
    const key = priceOverrideIdempotencyKey({
      tenantId,
      amountCents: priceData.unit_amount,
      proration, // the mode actually SENT: an active -> past_due flip between attempts must not reuse a key
      version: opts?.version,
      itemPriceId: item.price?.id,
      attempt: randomUUID(), // a retry after a cached 5xx must really be sent (the lock + the unchanged check make it safe)
    });
    const oldAmount =
      typeof item.price?.unit_amount === "number" ? fromCents(item.price.unit_amount) : undefined;
    const newAmount = fromCents(priceData.unit_amount);
    // Same cents on the same interval: nothing to change. Re-saving a price with now_prorated would only
    // add net-zero proration lines to the customer's invoice, so Stripe is left alone.
    if (item.price?.unit_amount === priceData.unit_amount) {
      return { synced: true, unchanged: true, oldAmount, newAmount, proration: "none" };
    }

    // W-810: the line points at the shared active `rf_plan_<code>` product (checkoutPriceData ensured it above),
    // never at the item's current product: a Checkout-born one is inactive and cannot take a new price.
    const updatePriceData: any = {
      currency: priceData.currency,
      unit_amount: priceData.unit_amount,
      recurring: priceData.recurring,
      product: priceData.product,
    };

    // W-1464 R-282 M2: a price push changes what the subscription charges. Not a test business, before the flag is
    // armed and before the Stripe write (the reads above change nothing).
    await assertTenantLivePaymentsAllowed(this.prisma, tenantId);

    // SA-733r3 N4: `needsReconcile` (+ the key/nonce audit row) is COMMITTED before Stripe is touched; the flow
    // clears it after its local write (syncStripeSubscriptionPrice / the override flow). Unwritable => nothing sent.
    const reconcileDeps = { prisma: this.prisma, logger: this.logger };
    let reconcile: { owned: boolean };
    try {
      reconcile = await armNeedsReconcile(reconcileDeps, {
        tenantId,
        kind: "price_override",
        key,
        stripeSubId: sub.stripeSubId,
      });
    } catch (err) {
      this.logger.error(
        `Could not record needsReconcile before pushing tenant ${tenantId}'s price (${(err as Error).message}) - nothing was sent`,
      );
      return { synced: false, reason: "reconcile_flag_failed" };
    }
    // Also logged BEFORE the write: the key is how an operator finds the push if the process dies mid-flight.
    this.logger.log(
      `billing.price_override.push ${JSON.stringify({
        tenantId,
        stripeSubId: sub.stripeSubId,
        idempotencyKey: key,
        priorAmountCents: item.price?.unit_amount ?? null,
        basePriceCents: priceData.unit_amount,
        proration,
        effective,
      })}`,
    );
    try {
      await this.stripe.updateSubscription(
        sub.stripeSubId,
        {
          items: [{ id: item.id, price_data: updatePriceData }],
          proration_behavior: proration,
          ...(note && { metadata: note }),
        },
        { idempotencyKey: key },
      );
    } catch (err) {
      this.logger.error(
        `Failed to sync Stripe subscription price for tenant ${tenantId}`,
        err as Error,
      );
      // A lost RESPONSE is not a failed update: Stripe may have applied it. Re-read the item; if it already
      // bills the new amount the push is applied, otherwise it is a failure the caller must refuse.
      const reread = await this.stripe.getSubscription(sub.stripeSubId).catch(() => null);
      if (itemUnitAmount(reread, item.id) !== priceData.unit_amount) {
        // Stripe was READ and did not take it: nothing is ahead, this attempt's flag comes down.
        await clearNeedsReconcile(reconcileDeps, tenantId, reconcile);
        // W-810: a Stripe 4xx other than 409 (conflict) / 429 (rate limit) is a REFUSAL, not a hiccup: the same
        // request will be refused again, so it is permanent and the redelivery must not loop on it.
        const status = (err as { statusCode?: number })?.statusCode;
        if (
          typeof status === "number" &&
          status >= 400 &&
          status < 500 &&
          status !== 409 &&
          status !== 429
        ) {
          return {
            synced: false,
            reason: "stripe_update_rejected",
            detail: (err as Error)?.message,
          };
        }
        return { synced: false, reason: "stripe_update_failed" };
      }
      this.logger.warn(
        `Stripe price update for tenant ${tenantId} errored but the item already bills ${newAmount} — treating it as applied`,
      );
    }

    this.logger.log(
      `Synced Stripe subscription price for tenant ${tenantId}: ${oldAmount ?? "?"} -> ${newAmount} (${interval}, proration_behavior=${proration})`,
    );
    return { synced: true, oldAmount, newAmount, proration, reconcile };
  }

  /**
   * Keep platform MRR in step with a re-priced tenant: `basePriceSnapshot` is the
   * monthly run-rate MrrService prices each paying subscription from, and the
   * append-only BillingEvent ledger reconciles against Σ `amountDelta`. Without this
   * an admin price change moves the money Stripe collects but neither MRR source.
   *
   * NO-OP entirely when there's no subscription row or it has no resolved `planKey`, or when
   * the run-rate is unchanged. SA-140: the snapshot write below is otherwise UNCONDITIONAL —
   * it always stays current regardless of `isPayingRow` — but the ledger EMIT is gated on it.
   * A non-paying tenant (suspended, or non-PRODUCTION) still gets its snapshot updated so a
   * later re-entry (e.g. reactivation) books the correct price rather than a stale one; booking
   * a delta HERE for a tenant `mrr` never counted would drift `ledgerMrr` above `mrr` — the
   * exact gap B557's mrr.service.ts doc comment names (only `planKey != null` was checked
   * before, never status/deletedAt/class).
   */
  private async reconcilePriceLedger(
    tenantId: string,
    resolvedMonthly: number,
    planKey: string,
    sync: { synced: boolean; reason?: string },
  ): Promise<void> {
    const newMonthly = roundMoney(resolvedMonthly);
    // #2509: ONE transaction per attempt — read, compare-and-set the snapshot on the (planKey,
    // basePriceSnapshot) just read, and emit in the same tx. A concurrent plan change or Pricing write
    // that lands between the read and the write makes the CAS miss instead of being overwritten or
    // double-booked. A miss re-reads: a plan change since the read ⇒ this resolved price is stale for
    // the row, so stop (the plan path wrote its own snapshot); only the snapshot moved ⇒ retry.
    // SA-503a: each attempt's tx is retried on a lock conflict (40P01/40001) — this runs AFTER the fee
    // and the Stripe push committed, so a conflict must never surface as a 500 over a stale snapshot.
    for (let attempt = 0; attempt < TX_CONFLICT_MAX_ATTEMPTS; attempt++) {
      const outcome = await retryOnTxConflict("billing.reconcilePriceLedger", () =>
        this.prisma.$transaction(async (tx) => {
          // SA-485b (ii): the house Tenant row lock, FIRST — lock → read → CAS → emit, so a plan change or
          // Pricing write (every writer takes this lock before the subscription row, #2551) serializes
          // with this reconcile. The CAS below stays as the guard against any write it cannot see.
          await tx.$queryRaw`SELECT id FROM "Tenant" WHERE id = ${tenantId} FOR UPDATE`;
          const sub = await tx.tenantSubscription.findUnique({
            where: { tenantId },
            select: {
              planKey: true,
              basePriceSnapshot: true,
              couponFull: true,
              tenant: { select: { status: true, deletedAt: true, class: true } },
            },
          });
          if (!sub || sub.planKey == null) return "done" as const;
          if (normalizePlanKey(sub.planKey) !== normalizePlanKey(planKey)) {
            this.logger.warn(
              `#2509: tenant ${tenantId}'s plan changed during a price sync — the resolved price is stale; not reconciled`,
            );
            return "done" as const;
          }
          const oldMonthly = sub.basePriceSnapshot != null ? Number(sub.basePriceSnapshot) : 0;
          if (oldMonthly === newMonthly) return "done" as const;

          const { count } = await tx.tenantSubscription.updateMany({
            where: { tenantId, planKey: sub.planKey, basePriceSnapshot: sub.basePriceSnapshot },
            data: { basePriceSnapshot: newMonthly },
          });
          if (count === 0) return "retry" as const;

          if (isPayingRow(sub.tenant, sub.planKey, sub.couponFull)) {
            await this.events.emit(
              tenantId,
              BILLING_EVENTS.PLAN_CHANGED,
              {
                source: "platform_pricing_sync",
                planKey,
                oldMonthly,
                newMonthly,
                stripeSynced: sync.synced,
                stripeReason: sync.reason ?? null,
              },
              { amountDelta: roundMoney(newMonthly - oldMonthly), tx },
            );
          }
          return "done" as const;
        }),
      );
      if (outcome === "done") return;
    }
    this.logger.warn(
      `#2509: tenant ${tenantId}'s price reconcile kept losing its compare-and-set — left for the next sync`,
    );
  }

  // ─── Billing Portal ───────────────────────────────────────────────────────

  async createBillingPortalSession(
    tenantId: string,
    request?: { timeoutMs: number; maxNetworkRetries: number },
  ): Promise<{ portalUrl: string }> {
    await assertTenantLivePaymentsAllowed(this.prisma, tenantId); // W-1464: no portal session for a non-PRODUCTION business
    const sub = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
    });
    if (!sub?.stripeCustomerId) {
      throw new BadRequestException(
        "Tenant does not have a Stripe customer. Create a checkout session first.",
      );
    }

    const baseUrl = webBaseUrl();

    const portalSession = await this.stripe.createBillingPortalSession(
      {
        customerId: sub.stripeCustomerId,
        tenantId,
        returnUrl: billingReturnUrl(baseUrl, API_BILLING_PORTAL_RETURN_PATH),
      },
      request,
    );

    return { portalUrl: portalSession.url };
  }

  // ─── Webhook handlers ─────────────────────────────────────────────────────

  /**
   * Processes a verified Stripe webhook event.
   * Called by the webhook controller after signature verification.
   */
  async handleWebhookEvent(event: any): Promise<void> {
    try {
      await this.dispatchWebhookEvent(event);
    } catch (err) {
      // W-1464 R-305 M1: a live-payments refusal that escapes ANY handler must not reach Stripe as a 500 (a retry
      // storm for an event that can never succeed). The handlers that know their tenant record the hold themselves;
      // this is the catch-all so a future handler cannot reintroduce the storm: held row, then acknowledged.
      if (!isLivePaymentsRefusal(err)) throw err;
      await recordLivePaymentsHeld(
        { prisma: this.prisma, logger: this.logger },
        {
          tenantId: null,
          entityType: "stripe_event",
          entityId: event?.id ?? null,
          what: `${event?.type ?? "unknown"} event`,
        },
      );
    } finally {
      // every event, handled or not: after the handlers wrote, the stored answers are old
      await this.extras?.forgetForStripeEvent(event);
    }
  }

  private async dispatchWebhookEvent(event: any): Promise<void> {
    this.logger.log(`Processing Stripe event: ${event.type} (${event.id})`);

    switch (event.type) {
      case "checkout.session.completed":
        await this.completeCheckout(event.data.object);
        break;

      case "checkout.session.async_payment_succeeded":
        // The payload is the now-PAID session: the same handler applies it, exactly once (the APPLIED marker is
        // only written for a settled session, so the unpaid completion before it left none). A settled pick it
        // refuses ends its session's link: while pending, or by a session marker when it arrives BEFORE the unpaid
        // completion (SA-1340; the handler cannot tell this event from a card's completion).
        await this.completeCheckout(event.data.object);
        break;

      case "checkout.session.async_payment_failed":
        // A notice row, and the end of that session's link: nothing is activated (the unpaid completion never did). The
        // UNLINKED marker is written while the link is pending, plus the session marker when this failure arrives
        // BEFORE its unpaid completion (W-1518 LOW-2; the refused settled pick does the same, SA-1340). Cancel / void is SA-774r2.
        await this.onCheckoutAsyncPaymentFailed(event.data.object);
        break;

      case "checkout.session.expired":
        await this.catchup?.onSessionExpired(event.data.object);
        break;

      case "invoice.paid":
        await this.catchup?.onInvoicePaid(event.data.object);
        // SA-733r7 PR-B3: the ONLY resume (and the only +MRR booking) of a dunning pause; a throw is redelivered.
        await this.dunning?.onInvoicePaid(event.data.object);
        break;

      case "customer.subscription.trial_will_end":
        // SA-733r5: a catch-up subscription is a `trialing` Stripe sub on an ACTIVE tenant. We send no trial email
        // for ANY Stripe trial (the tenant trial emails are ours, keyed on Tenant.status = TRIAL); ignored here.
        this.logger.debug(
          `trial_will_end ignored${isCatchupSubscription(event.data.object) ? " (catch-up subscription)" : ""}`,
        );
        break;

      case "invoice.payment_succeeded":
        await this.onPaymentSucceeded(event.data.object);
        break;

      case "invoice.upcoming":
        await this.onInvoiceUpcoming(event.data.object, event.id);
        break;

      case "invoice.payment_failed":
        await this.catchup?.onPaymentFailed(event.data.object);
        await this.onPaymentFailed(event.data.object);
        break;

      case "customer.subscription.deleted":
        await this.onSubscriptionDeleted(event.data.object);
        break;

      case "customer.subscription.updated":
        await this.onSubscriptionUpdated(event.data.object, event.id);
        break;

      default:
        this.logger.debug(`Unhandled Stripe event type: ${event.type}`);
    }
  }

  // ─── Event handlers ───────────────────────────────────────────────────────

  /**
   * The refusal trail for a checkout session that was not applied (Stripe gets a 200, there is nothing
   * to retry): ONE audit row per session, in the existing audit trail. Exactly one row: two
   * deliveries of the same session (parallel webhook workers, or checkout.session.completed and its
   * async_payment_* sibling) serialize on the same advisory lock the APPLIED path takes, then the
   * second sees the first's committed row. The dedupe key is (entityType, entityId, action) ONLY —
   * the tenant id is payload, because it can differ between deliveries (unknown tenant -> null,
   * tenant created later -> its id). Best-effort: a failure here must never change the 200.
   */
  private async recordCheckoutRefusal(
    session: any,
    tenantId: string | null,
    meta: Prisma.InputJsonObject,
    opts: {
      action?: string;
      /** W-2917: write nothing when the session is APPLIED by now. */
      unlessApplied?: boolean;
      alsoWrite?: (tx: Prisma.TransactionClient) => Promise<void>;
      rethrow?: boolean;
    } = {},
  ): Promise<void> {
    const action = opts.action ?? STRIPE_CHECKOUT_REFUSED_ACTION;
    const written = this.prisma.$transaction(async (tx) => {
      if (session.id) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"stripe-checkout"}), hashtext(${session.id}))`;
        const recorded = await tx.auditLog.findFirst({
          where: {
            entityType: STRIPE_CHECKOUT_ENTITY,
            entityId: session.id,
            action: opts.unlessApplied ? { in: [action, STRIPE_CHECKOUT_APPLIED_ACTION] } : action,
          },
          select: { id: true },
        });
        if (recorded) return;
      }
      await tx.auditLog.create({
        data: {
          tenantId,
          action,
          entityType: STRIPE_CHECKOUT_ENTITY,
          entityId: session.id ?? null,
          meta,
        },
      });
      // Rows that must exist exactly when this one does (the platform notice of a duplicate checkout).
      if (opts.alsoWrite) await opts.alsoWrite(tx);
    }, CHECKOUT_TX_OPTIONS);
    // Best-effort by default: a failure here must never change the 200 Stripe already gets. The duplicate
    // decision is the exception — it must be durable BEFORE the cancel, so it rethrows (the webhook retries).
    if (opts.rethrow) await written;
    else await written.catch(() => undefined);
  }

  /**
   * W-2917: a card payment the job must not act on: ONE staff notice per session, and nothing else is written. `replaced`:
   * it was applied, but its subscription is not the stored one. Else its pay page is from before the release, and there is
   * no notice when Stripe's message has applied it by now (read under the lock the apply takes).
   */
  private async leaveToStaff(session: any, tenantId: string, replaced = false): Promise<void> {
    const subscriptionId = stripeRefId(session.subscription);
    const amount =
      typeof session.amount_total === "number"
        ? `${roundMoney(fromCents(session.amount_total)).toFixed(2)} ${String(session.currency ?? "").toUpperCase()}`
        : "amount unknown";
    const meta = { checkoutSessionId: session.id, subscriptionId };
    await this.recordCheckoutRefusal(session, tenantId, meta, {
      action: STRIPE_CHECKOUT_LEFT_TO_STAFF_ACTION,
      unlessApplied: !replaced,
      rethrow: true,
      alsoWrite: async (tx) => {
        const tenant = await tx.tenant.findUnique({
          where: { id: tenantId },
          select: { name: true, slug: true, subscription: { select: { stripeSubId: true } } },
        });
        const stored = tenant?.subscription?.stripeSubId;
        const why = replaced
          ? `A card payment was not used: ${stored ? "its subscription is not the stored one" : "no subscription is stored"}. Open Stripe and decide: use it, or cancel the subscription. If you cancel it, refund the payment too, unless it is the payment you recorded.`
          : stored === subscriptionId
            ? "A payment from before this update was not finished. Its subscription is the stored one: check the business's status and plan before you cancel it."
            : "A card payment is not applied yet. Its pay page was opened before this update. Stripe may still apply it: check the business in RouteFlow first.";
        await writeAdminNotice(tx, {
          tenantId,
          action: AdminAuditAction.STRIPE_PAID_CHECKOUT_NOT_APPLIED,
          message: `${why} ${tenant?.name ?? tenant?.slug ?? tenantId}, ${amount}, subscription ${subscriptionId}.`,
          meta,
        });
      },
    });
  }

  /**
   * A PAID session whose own subscription was already cancelled when its completion arrived and that was never
   * applied: money moved and nothing was attached to the tenant, so — beyond the log — it leaves the SHOULD-3
   * trail row and the platform notice (once per session, written together). Raised only when it would be news:
   *  - the session was not paid: nothing was charged;
   *  - it was applied already (its APPLIED row, or the stored subscription IS this one): a late retry of a
   *    session that was handled — the cancellation arrives through customer.subscription.deleted.
   * B1157: a LIVE stored subscription no longer silences it. Every apply path now writes the APPLIED marker in its
   * apply transaction (flag on or off, plan or not), so the A applied, sub_A cancelled, B applied, A retried
   * sequence is silent through A's marker — while a paid session that was NEVER applied alerts even when the
   * tenant is billed fine by another subscription (an operator must refund the orphan charge). Best-effort: a
   * failing write never changes the 200.
   */
  private async noticePaidSessionAlreadyCancelled(
    session: any,
    tenantId: string,
    stripeSub: any,
    stored: { stripeSubId?: string | null; stripeCustomerId?: string | null } | null,
  ): Promise<void> {
    if (session.payment_status !== "paid") return;
    const subscriptionId: string = stripeSub.id;
    const storedSubId = stored?.stripeSubId ?? null;
    if (storedSubId === subscriptionId) return;
    if (session.id && (await this.hasAppliedMarker(tenantId, session.id))) return;
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, slug: true },
    });
    const label = tenant?.name ?? tenant?.slug ?? tenantId;
    const message =
      `Paid checkout for ${label} was NOT applied: its subscription ${subscriptionId} was already cancelled ` +
      `when the completion arrived, so nothing was attached to the tenant. Check Stripe: refund the first ` +
      `invoice if the cancellation did not, unless it is the payment you recorded.`;
    const trail = this.checkoutCustomerTrail(session, stored, stripeSub);
    this.logger.error(`Tenant ${tenantId}: ${message}`);
    await this.recordCheckoutRefusal(
      session,
      tenantId,
      { reason: "subscription_already_cancelled", ...trail },
      {
        alsoWrite: tenant
          ? (tx) =>
              writeAdminNotice(tx, {
                tenantId,
                action: AdminAuditAction.STRIPE_PAID_CHECKOUT_NOT_APPLIED,
                message,
                meta: {
                  reason: "subscription_already_cancelled",
                  checkoutSessionId: session.id ?? null,
                  sessionPaymentStatus: session.payment_status ?? null,
                  ...trail,
                },
              })
          : undefined,
      },
    );
  }

  /**
   * The add-on adoption of a REDELIVERED (already applied) session — only when the tenant STILL stores the
   * session's own subscription. Otherwise a newer subscription replaced it (A applied, sub_A paused, B applied):
   * adopting would create items on sub_A and swap the rows' pointers off B's items, leaving B's items billing
   * with no row owning them and a resumed sub_A billing twice. A cheap early skip with a log; the per-SKU
   * re-read under the add-on lock (SubscriptionMutationService.adoptCheckoutSku) is what closes the race.
   */
  private async adoptOntoCurrentSubscription(
    tenantId: string,
    subscriptionId: string,
    storedSubId: string | null,
    stripeSub: any,
    adoptCtx: { sessionId?: string | null; listedSkus?: readonly string[] },
  ): Promise<void> {
    if (storedSubId !== subscriptionId) {
      this.logger.warn(
        `checkout.session.completed ${adoptCtx.sessionId ?? "?"} for tenant ${tenantId}: the tenant stores ` +
          `${storedSubId ?? "no subscription"}, not this session's ${subscriptionId} — add-on adoption skipped`,
      );
      return;
    }
    await this.mutations.adoptCheckoutAddons(tenantId, stripeSub, adoptCtx);
  }

  /**
   * The APPLIED marker row of a checkout session: written by EVERY apply path, inside its apply transaction. `from` is the
   * business's state at that moment (the transaction holds its row lock): what a later run may still activate from. The
   * FINISHED row that ends the retries is the same row under its own action.
   */
  private async writeAppliedMarker(
    tx: Prisma.TransactionClient,
    tenantId: string,
    sessionId: string,
    meta: Prisma.InputJsonObject,
    action = STRIPE_CHECKOUT_APPLIED_ACTION,
  ): Promise<void> {
    const from = await tx.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true, readOnlyReason: true },
    });
    await tx.auditLog.create({
      data: {
        tenantId,
        action,
        entityType: STRIPE_CHECKOUT_ENTITY,
        entityId: sessionId,
        meta: { ...meta, from },
      },
    });
  }

  /** W-2917: an APPLIED session with steps still to do: the business's state when it was applied. Null: nothing to do. */
  private async unfinishedFrom(tenantId: string, entityId: string) {
    const row = (action: string) =>
      this.prisma.auditLog.findFirst({
        where: { tenantId, entityType: STRIPE_CHECKOUT_ENTITY, entityId, action },
        select: { action: true, meta: true },
      });
    const from = appliedFrom(await row(STRIPE_CHECKOUT_APPLIED_ACTION));
    return from && !(await row(STRIPE_CHECKOUT_FINISHED_ACTION)) ? from : null;
  }

  /**
   * W-2917: a session applied by a run that broke off before the activation. Same step, same guard, and only from the
   * state it was paid in, a trial (never a lock: staff may have extended it) or a trial run out: a business cancelled
   * or locked since stays so, and staff are told; so too when another subscription is stored by now.
   */
  private async activateUnfinished(tenantId: string, session: any, subscriptionId: string) {
    const from = session.id ? await this.unfinishedFrom(tenantId, session.id) : null;
    if (!from) return;
    const sub = await this.prisma.tenantSubscription.findUnique({ where: { tenantId } });
    if (sub?.stripeSubId !== subscriptionId) return this.leaveToStaff(session, tenantId, true);
    await this.noticeNonProductionCheckout(tenantId, session, subscriptionId, undefined);
    const lapsed = { status: "READ_ONLY" as const, readOnlyReason: "trial_expired" };
    const trial = { status: "TRIAL" as const };
    const paidIn = { deletedAt: null, OR: [from, trial, lapsed] };
    await this.activatePaid(tenantId, session, subscriptionId, sub, paidIn);
  }

  /** The activation of a paid checkout (see its call in `onCheckoutCompleted`); true when THIS call activated it. */
  private async activatePaid(
    tenantId: string,
    session: any,
    subscriptionId: string,
    sub: Parameters<typeof scheduleLeftArmed>[0],
    paidIn?: Prisma.TenantWhereInput,
  ): Promise<boolean> {
    const reinstated = await this.transitionAndEmit(
      tenantId,
      { status: { not: "ACTIVE" }, ...paymentReinstatableWhere(), ...(paidIn && { AND: paidIn }) },
      "ACTIVE",
      1,
      BILLING_EVENTS.SUBSCRIPTION_RESUMED,
      { source: "stripe", reason: "checkout_completed", ...scheduleLeftArmed(sub) },
    );
    this.tenantStatusGuard.invalidate(tenantId);
    if (!reinstated)
      await this.alertCheckoutPaidOnLockedTenant(tenantId, session, subscriptionId, !!paidIn);
    return reinstated;
  }

  /**
   * SA-1332 R1: the LINKED marker of an UNPAID checkout (a bank debit in flight), written inside the apply transaction
   * beside what links the subscription. From it the subscription is link-pending (`isLinkPending`) until the session's
   * APPLIED row or an UNLINKED row. ONCE per session: a redelivery finds its own row (the per-session advisory lock this
   * transaction already holds makes the read race-free). `pick` is the pick's terms (null for a bodyless session);
   * `trialAtLink` is whether the business was on a trial (or a trial lock) when it linked.
   */
  private async writeLinkedMarker(
    tx: Prisma.TransactionClient,
    tenantId: string,
    subscriptionId: string,
    sessionId: string,
    link: {
      pick: { planKey: string; planVersionId: string; monthly: number } | null;
      tenant: { status: string; readOnlyReason: string | null } | null | undefined;
    },
  ): Promise<void> {
    const written = await tx.auditLog.findFirst({
      where: {
        tenantId,
        entityType: STRIPE_CHECKOUT_LINK_ENTITY,
        entityId: subscriptionId,
        action: STRIPE_CHECKOUT_LINKED_ACTION,
        meta: { path: ["sessionId"], equals: sessionId },
      },
      select: { id: true },
    });
    if (written) return;
    const tenant =
      link.tenant ??
      (await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, readOnlyReason: true },
      }));
    await tx.auditLog.create({
      data: {
        tenantId,
        entityType: STRIPE_CHECKOUT_LINK_ENTITY,
        entityId: subscriptionId,
        action: STRIPE_CHECKOUT_LINKED_ACTION,
        meta: {
          sessionId,
          pick: link.pick
            ? {
                planKey: link.pick.planKey,
                planVersionId: link.pick.planVersionId,
                monthly: link.pick.monthly,
              }
            : null,
          trialAtLink: !!tenant && isTrialState(tenant),
        },
      },
    });
  }

  /** Has this checkout session already been APPLIED? (its marker row, written in the apply transaction) */
  private async hasAppliedMarker(
    tenantId: string,
    sessionId: string,
    db: { auditLog: Pick<Prisma.TransactionClient["auditLog"], "findFirst"> } = this.prisma,
  ): Promise<boolean> {
    const row = await db.auditLog.findFirst({
      where: {
        tenantId,
        entityType: STRIPE_CHECKOUT_ENTITY,
        entityId: sessionId,
        action: STRIPE_CHECKOUT_APPLIED_ACTION,
      },
      select: { id: true },
    });
    return row != null;
  }

  /** Has this checkout session already been decided to be a duplicate? (the sticky decision row) */
  private async hasDuplicateDecision(sessionKey: string): Promise<boolean> {
    const row = await this.prisma.auditLog.findFirst({
      where: {
        entityType: STRIPE_CHECKOUT_ENTITY,
        entityId: sessionKey,
        action: STRIPE_CHECKOUT_DUPLICATE_ACTION,
      },
      select: { id: true },
    });
    return row != null;
  }

  /**
   * The tenant's stored subscription at Stripe: its status, and whether that is LIVE. ONLY `resource_missing`
   * (Stripe no longer knows it: status null, not live) means "not live". Any other error — a timeout, a 5xx, a
   * rate limit, a bad key — says nothing about the subscription, and reading it as "not live" would let a paid
   * duplicate overwrite the stored one: it RETHROWS, before anything is written, so the webhook fails and
   * Stripe redelivers.
   */
  private async readStoredSubscription(
    storedSubId: string,
  ): Promise<{ live: boolean; status: string | null }> {
    try {
      const status = (await this.stripe.getSubscription(storedSubId))?.status;
      return {
        live: isLiveStripeSubscriptionStatus(status),
        status: typeof status === "string" ? status : null,
      };
    } catch (err) {
      if (isStripeResourceMissing(err)) return { live: false, status: null };
      this.logger.error(
        `checkout.session.completed: could not read the stored subscription ${storedSubId} at Stripe (${(err as Error)?.message}) — the webhook is retried, nothing was applied`,
      );
      throw err;
    }
  }

  /**
   * B1155: a checkout is about to be applied over a stored subscription that is NOT live but NOT cancelled
   * either (paused / incomplete): it would be left behind, alive in Stripe, with nothing in RouteFlow pointing
   * at it — and a later resume would bill the tenant a second time. Cancel it FIRST (Stripe-first: a failure
   * fails the webhook with nothing applied, and the retry does it again), at once with no proration, under its
   * own idempotency key. A cancel that errors but left it cancelled is done; anything else rethrows.
   */
  private async cancelSupersededSubscription(
    supersededSubId: string,
    status: string,
  ): Promise<void> {
    this.logger.warn(
      `checkout.session.completed: cancelling superseded subscription ${supersededSubId} (${status}) before the new checkout is applied`,
    );
    try {
      await this.stripe.cancelSubscription(
        supersededSubId,
        { prorate: false, invoice_now: false },
        { idempotencyKey: `cancel-superseded:${supersededSubId}` },
      );
    } catch (err) {
      const again = await this.stripe.getSubscription(supersededSubId).catch((e: unknown) => {
        if (isStripeResourceMissing(e)) return { status: "canceled" };
        return null;
      });
      if (!isTerminalStripeSubscriptionStatus(again?.status)) throw err;
    }
  }

  /**
   * B1158: the superseded-subscription cancel, guarded by a fresh re-read of that subscription RIGHT BEFORE it
   * (the status read at the top of the handler is stale by now, and a bank payment may be in flight on it):
   *  - now LIVE: do NOT cancel — a retryable throw, so the redelivery re-judges the checkout as a duplicate;
   *  - terminal / gone: nothing to cancel, the checkout applies;
   *  - its latest invoice's PaymentIntent is `processing` (ACH / SEPA): PARK the checkout — nothing cancelled, nothing
   *    applied, ONE trail row + ONE platform notice per session — and fail the webhook so Stripe redelivers (the
   *    hourly sweep resolves it);
   *  - otherwise: cancel, as before.
   */
  private async cancelSupersededUnlessProcessing(
    session: any,
    tenantId: string,
    stripeSub: any,
    existing: { stripeCustomerId?: string | null } | null,
    storedSubId: string,
  ): Promise<void> {
    const fresh = await this.stripe.getSubscriptionPaymentState(storedSubId);
    if (isLiveStripeSubscriptionStatus(fresh.status)) {
      throw new ConflictException(
        "The superseded subscription became live while this checkout was being applied — the checkout is retried.",
      );
    }
    // A bank payment in flight parks the checkout even when the status already reads terminal: the payment
    // may still settle, so nothing is applied or cancelled until it resolves.
    if (fresh.paymentProcessing) {
      await this.parkCheckoutForProcessingPayment(
        session,
        tenantId,
        stripeSub,
        existing,
        storedSubId,
      );
      throw new SupersededPaymentProcessingError();
    }
    if (fresh.status === null || isTerminalStripeSubscriptionStatus(fresh.status)) return;
    await this.cancelSupersededSubscription(storedSubId, fresh.status);
  }

  /** The durable half of a park: the trail row and its platform notice, written together (once per session). */
  private async parkCheckoutForProcessingPayment(
    session: any,
    tenantId: string,
    stripeSub: any,
    existing: { stripeCustomerId?: string | null } | null,
    storedSubId: string,
  ): Promise<void> {
    const newSubId: string = stripeSub.id;
    const trail = this.checkoutCustomerTrail(session, existing, stripeSub);
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, slug: true },
    });
    const label = tenant?.name ?? tenant?.slug ?? tenantId;
    const message =
      `Paid checkout for ${label} is parked: the tenant's previous subscription ${storedSubId} has a bank payment ` +
      `still processing; the new paid checkout ${session.id ?? "?"} / subscription ${newSubId} is parked, NOT applied; ` +
      `nothing was cancelled. RouteFlow re-checks hourly and resolves it automatically (payment succeeds: the new ` +
      `subscription is treated as a duplicate and cancelled, with a refund notice; payment fails: the new checkout ` +
      `is applied); do not cancel either subscription by hand.`;
    this.logger.warn(`Tenant ${tenantId}: ${message}`);
    await this.recordCheckoutRefusal(
      session,
      tenantId,
      { reason: "superseded_payment_processing", storedSubId, newSubId, ...trail },
      {
        action: STRIPE_CHECKOUT_PAYMENT_PROCESSING_ACTION,
        rethrow: true,
        alsoWrite: tenant
          ? (tx) =>
              writeAdminNotice(tx, {
                tenantId,
                action: AdminAuditAction.STRIPE_PAID_CHECKOUT_NOT_APPLIED,
                message,
                meta: {
                  reason: "superseded_payment_processing",
                  checkoutSessionId: session.id ?? null,
                  storedSubId,
                  newSubId,
                },
              })
          : undefined,
      },
    );
  }

  /**
   * B1158: hourly, re-run the SAME checkout handling (`onCheckoutCompleted`, the webhook's own path) for every
   * parked checkout that has no resolution row yet. Handled (applied, or judged a duplicate and cancelled) writes
   * the PARK_RESOLVED row; parked again (payment still processing) stays open — and once it has been open longer
   * than PARKED_CHECKOUT_ESCALATE_AFTER_DAYS, ONE escalation notice asks for a manual reconcile in Stripe. One row
   * failing never stops the others. Idempotent across runs and replicas (LeaderCron; every write dedupes on the
   * session under the same advisory lock the webhook takes).
   */
  @LeaderCron("0 * * * *", "billing.reconcileParkedCheckouts")
  async reconcileParkedCheckouts(): Promise<void> {
    return this.prisma.forSystem(
      "billing: reconcile parked checkouts across businesses",
      async () => {
        if (!this.stripe.isConfigured) return;
        // Open parks only: NOT EXISTS a resolution row for the same entity, in the query itself (Prisma cannot
        // express a NOT EXISTS across rows of one table). `escalated` = an ESCALATED row exists for the entity.
        const parked = await this.prisma.$queryRaw<
          { entityId: string; tenantId: string | null; createdAt: Date; escalated: boolean }[]
        >`
      SELECT a."entityId", a."tenantId", a."createdAt",
        EXISTS (
          SELECT 1 FROM "AuditLog" e
          WHERE e."entityType" = a."entityType" AND e."entityId" = a."entityId"
            AND e."action" = ${STRIPE_CHECKOUT_PARK_ESCALATED_ACTION}
        ) AS "escalated"
      FROM "AuditLog" a
      WHERE a."entityType" = ${STRIPE_CHECKOUT_ENTITY}
        AND a."action" = ${STRIPE_CHECKOUT_PAYMENT_PROCESSING_ACTION}
        AND a."entityId" IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM "AuditLog" r
          WHERE r."entityType" = a."entityType" AND r."entityId" = a."entityId"
            AND r."action" = ${STRIPE_CHECKOUT_PARK_RESOLVED_ACTION}
        )
      ORDER BY a."createdAt" ASC`;
        // An escalated park already told the platform; re-run it once a day (the UTC-midnight run), not hourly.
        const dailyRun = new Date(Date.now()).getUTCHours() === 0;
        for (const row of parked) {
          if (row.escalated && !dailyRun) continue;
          try {
            await this.reconcileParkedCheckout(row.entityId, row.createdAt);
          } catch (err) {
            this.logger.error(
              `billing.reconcileParkedCheckouts: parked checkout ${row.entityId} could not be re-run (${(err as Error)?.message}) — left open, retried next hour`,
            );
            // A re-run that keeps failing must not hide an old park: escalate once from the row's own ids.
            // Passes a partial `{ id }` session: escalateParkedCheckout reads only `session.id`.
            if (
              row.tenantId &&
              Date.now() - row.createdAt.getTime() >
                PARKED_CHECKOUT_ESCALATE_AFTER_DAYS * 24 * 3600 * 1000
            ) {
              await this.escalateParkedCheckout({ id: row.entityId }, row.tenantId, true).catch(
                (e) =>
                  this.logger.error(
                    `billing.reconcileParkedCheckouts: escalation for ${row.entityId} failed (${(e as Error)?.message})`,
                  ),
              );
            }
          }
        }
      },
    );
  }

  /** What a finished checkout does, whoever brings it: Stripe's message, the job or the return from the pay page. */
  private async completeCheckout(session: any): Promise<void> {
    await this.onCheckoutCompleted(session);
    // Catch-up claim: advances only a session this handler actually applied; idempotent on a redelivery.
    await this.catchup?.onSessionCompleted(session);
    // W-2917: every step is done (or this session has none left): the marker that ends the retries.
    const [tenantId, id] = [session.metadata?.tenantId, session.id];
    if (!tenantId || !id || !(await this.unfinishedFrom(tenantId, id))) return;
    await this.prisma.$transaction((tx) =>
      this.writeAppliedMarker(tx, tenantId, id, {}, STRIPE_CHECKOUT_FINISHED_ACTION),
    );
  }

  /**
   * W-2917: every 10 minutes, apply the finished checkouts whose message never arrived; one paid before the release is
   * only reported to staff. One failing never stops the
   * others; idempotent beside the message and across replicas, as `reconcileParkedCheckouts` is.
   */
  @LeaderCron("*/10 * * * *", "billing.reconcileFinishedCheckouts")
  async reconcileFinishedCheckouts(): Promise<void> {
    return this.prisma.forSystem(
      "billing: apply finished checkouts across businesses",
      async () => {
        if (!this.stripe.isConfigured) return;
        const deps = { prisma: this.prisma, stripe: this.stripe };
        const { open, forStaff } = await unhandledCheckouts(
          deps,
          await listFinishedCheckouts(deps),
        );
        for (const s of [...forStaff, ...open]) {
          const tenantId = s.metadata!.tenantId;
          try {
            if (forStaff.includes(s)) {
              await this.leaveToStaff(s, tenantId);
              continue;
            }
            await this.completeCheckout(s);
            if (await this.hasAppliedMarker(tenantId, s.id)) {
              this.logger.warn(
                `billing.reconcileFinishedCheckouts: applied ${s.id} for tenant ${tenantId}: no message had done it`,
              );
            }
          } catch (err) {
            this.logger.error(
              `billing.reconcileFinishedCheckouts: ${s.id} for tenant ${tenantId} not finished, tried again later: ${(err as Error)?.message}`,
            );
          }
        }
      },
    );
  }

  /**
   * W-2917: the business came back from the pay page: apply its own finished checkout now, without waiting for the
   * message. Never an error: whatever cannot be settled here is "processing", and the message or the job settles it.
   */
  async finishCheckout(tenantId: string): Promise<{ status: "done" | "processing" | "none" }> {
    try {
      const deps = { prisma: this.prisma, stripe: this.stripe };
      const own = await ownFinishedCheckouts(deps, tenantId);
      if (!own.length) return { status: "none" };
      for (const s of (await unhandledCheckouts(deps, own)).open.reverse()) {
        await this.completeCheckout(s);
      }
      const done =
        (await this.hasAppliedMarker(tenantId, own[0].id)) &&
        !(await this.unfinishedFrom(tenantId, own[0].id));
      return { status: done ? "done" : "processing" };
    } catch (err) {
      this.logger.error(`finishCheckout tenant ${tenantId}: ${(err as Error)?.message}`);
      return { status: "processing" };
    }
  }

  private async reconcileParkedCheckout(sessionId: string, parkedAt: Date): Promise<void> {
    const session = await this.stripe.getCheckoutSession(sessionId);
    const tenantId: string | null = session?.metadata?.tenantId ?? null;
    try {
      await this.completeCheckout(session);
    } catch (err) {
      if (!(err instanceof SupersededPaymentProcessingError)) throw err;
      const ageMs = Date.now() - parkedAt.getTime();
      if (tenantId && ageMs > PARKED_CHECKOUT_ESCALATE_AFTER_DAYS * 24 * 3600 * 1000) {
        await this.escalateParkedCheckout(session, tenantId);
      }
      return; // still parked: stays open
    }
    await this.recordCheckoutRefusal(
      session,
      tenantId,
      { reason: "park_resolved" },
      { action: STRIPE_CHECKOUT_PARK_RESOLVED_ACTION, rethrow: true },
    );
  }

  private async escalateParkedCheckout(
    session: any,
    tenantId: string,
    rerunFailing = false,
  ): Promise<void> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, slug: true },
    });
    if (!tenant) return;
    const label = tenant.name ?? tenant.slug ?? tenantId;
    const message =
      `Paid checkout ${session.id} for ${label} has been parked for more than ` +
      `${PARKED_CHECKOUT_ESCALATE_AFTER_DAYS} days: the previous subscription's bank payment is still processing. ` +
      `Nothing was applied or cancelled${rerunFailing ? "; the hourly re-run itself is failing for this session" : ""} — manual reconcile in Stripe now.`;
    this.logger.error(`Tenant ${tenantId}: ${message}`);
    await this.recordCheckoutRefusal(
      session,
      tenantId,
      { reason: "superseded_payment_processing_escalated" },
      {
        action: STRIPE_CHECKOUT_PARK_ESCALATED_ACTION,
        rethrow: true,
        alsoWrite: (tx) =>
          writeAdminNotice(tx, {
            tenantId,
            action: AdminAuditAction.STRIPE_PAID_CHECKOUT_NOT_APPLIED,
            message,
            meta: {
              reason: "superseded_payment_processing_escalated",
              checkoutSessionId: session.id ?? null,
            },
          }),
      },
    );
  }

  /**
   * X1 — is this completed session a STALE checkout over a newer billing state? Pure over the row it is
   * given (called from the early read and again, from the re-read row, under the tenant lock):
   *  - duplicate_checkout: the tenant already stores a DIFFERENT, live subscription (two sessions were
   *    paid); the stored subscription equal to the session's is the applied one — never a duplicate;
   *  - stale_checkout_manual: the tenant is on manual invoicing (externalPayment) and its LATEST manual
   *    activation or renewal — the in-transaction marker row — committed AFTER the session was created, to within
   *    MANUAL_MARKER_SKEW_S. A manual activation from well before the session (a tenant that chose to pay by
   *    card) is not stale, and neither is a cron cycle roll, which writes no marker.
   */
  private judgeDuplicate(
    session: any,
    subscriptionId: string,
    row: {
      stripeSubId?: string | null;
      externalPayment?: boolean | null;
    } | null,
    storedLive: boolean,
    manualActivatedAt: Date | null,
    lastPaymentNow: string | null,
  ): DuplicateVerdict | null {
    const stored = row?.stripeSubId ?? null;
    if (stored === subscriptionId) return null;
    if (stored && storedLive) return { reason: "duplicate_checkout", storedSubId: stored };
    const created = typeof session.created === "number" ? session.created : null;
    // W-2917: opened knowing this very payment (it charges nothing before it runs out), however soon after it was recorded
    if (lastPaymentNow && session.metadata?.[LAST_PAYMENT_META] === lastPaymentNow) return null;
    if (
      row?.externalPayment === true &&
      created != null &&
      manualActivatedAt != null &&
      manualActivatedAt.getTime() >= (created - MANUAL_MARKER_SKEW_S) * 1000
    ) {
      return { reason: "stale_checkout_manual", storedSubId: stored };
    }
    return null;
  }

  /**
   * When the tenant's LATEST manual activation (or renewal) committed: the newest `createdAt` over BOTH the
   * in-transaction marker row and the legacy TENANT_SUBSCRIPTION_ACTIVATED trail row — never `periodStart`,
   * which the billing cron's cycle roll also moves. Tenant-scoped, and called with the tenant lock held (inside
   * the apply transaction) for the decisive read.
   *  - the marker is decisive: written in the activation's own transaction, so it exists exactly when the
   *    activation does;
   *  - the trail row is best-effort (AuditService swallows errors) and lands AFTER the commit, so on its own it
   *    can only be missing or a moment late. It is read for the activations that predate the marker (no migration
   *    or backfill): it can only lean toward STALE (a later time), never make a later marker look older;
   *  - with neither row there is nothing to say the tenant moved to manual invoicing after the session: not stale.
   */
  private async latestManualActivationAt(
    db: { auditLog: { findFirst: (args: any) => Promise<{ createdAt: Date } | null> } },
    tenantId: string,
  ): Promise<Date | null> {
    const latest = await db.auditLog.findFirst({
      where: {
        tenantId,
        entityType: ADMIN_AUDIT_ENTITY,
        action: {
          in: [
            AdminAuditAction.TENANT_MANUAL_ACTIVATION_MARKER,
            AdminAuditAction.TENANT_SUBSCRIPTION_ACTIVATED,
          ],
        },
      },
      orderBy: [{ createdAt: "desc" }],
      select: { createdAt: true },
    });
    return latest?.createdAt ?? null;
  }

  /**
   * A duplicate checkout was found: record the STICKY decision and the platform notice together (one
   * transaction, one row each per session, BEFORE anything is cancelled), then cancel the duplicate. No
   * automatic refund — an operator refunds the first invoice from the notice.
   */
  private async handleDuplicate(
    session: any,
    tenantId: string,
    stripeSub: any,
    verdict: DuplicateVerdict,
  ): Promise<void> {
    const subId: string = stripeSub.id;
    const invoiceId = stripeRefId(stripeSub.latest_invoice);
    // The invoice's amount and paid state for the notice (best-effort: the cancel must not wait on it).
    let invoice: any = null;
    if (invoiceId) {
      try {
        invoice = await this.stripe.getInvoice(invoiceId);
      } catch {
        invoice = null;
      }
    }
    const charged = session.payment_status === "paid" || invoice?.status === "paid";
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, slug: true },
    });
    const label = tenant?.name ?? tenant?.slug ?? tenantId;
    const amountCents: number | null =
      typeof invoice?.amount_due === "number"
        ? invoice.amount_due
        : typeof invoice?.total === "number"
          ? invoice.total
          : null;
    const message = !charged
      ? `Duplicate checkout for ${label} — first invoice ${invoiceId ?? "(none)"} on ${subId} was not paid and is voided; nothing to refund.`
      : verdict.reason === "stale_checkout_manual"
        ? `Checkout for ${label} — first invoice ${invoiceId ?? "(none)"} on ${subId}. Activated by hand after this pay page was opened. The card subscription is cancelled. Refund the card payment, unless it is the payment you recorded.`
        : `Duplicate checkout for ${label} — first invoice ${invoiceId ?? "(none)"} on ${subId} was charged; refund it in Stripe.`;
    this.logger.error(
      `checkout.session.completed ${session.id ?? "?"} is a DUPLICATE for tenant ${tenantId} (${verdict.reason}; ` +
        `stored subscription ${verdict.storedSubId ?? "(none)"}): cancelling ${subId}, no automatic refund — ${message}`,
    );
    await this.recordCheckoutRefusal(
      session,
      tenantId,
      {
        reason: verdict.reason,
        subscriptionId: subId,
        storedSubscriptionId: verdict.storedSubId,
        latestInvoice: invoiceId,
        invoiceAmountCents: amountCents,
        invoicePaid: invoice?.status === "paid",
        sessionPaymentStatus: session.payment_status ?? null,
      },
      {
        action: STRIPE_CHECKOUT_DUPLICATE_ACTION,
        rethrow: true,
        alsoWrite: (tx) =>
          writeAdminNotice(tx, {
            tenantId,
            action: AdminAuditAction.STRIPE_DUPLICATE_CHECKOUT,
            message,
            meta: {
              subscriptionId: subId,
              storedSubscriptionId: verdict.storedSubId,
              invoiceId,
              invoiceAmountCents: amountCents,
              invoicePaid: invoice?.status === "paid",
              checkoutSessionId: session.id ?? null,
              reason: verdict.reason,
            },
          }),
      },
    );
    await this.finishDuplicate(session, stripeSub);
  }

  /**
   * The Stripe half of a duplicate decision, safe to repeat: cancel the duplicate subscription at once with
   * no proration (never refund it automatically) under the key `cancel-dup:<session>`; on a Stripe error
   * re-read it — already cancelled is done, anything else rethrows so a redelivery retries. A session that
   * was NOT paid also has its still-open first invoice voided, so it can never be collected later.
   */
  private async finishDuplicate(session: any, stripeSub: any): Promise<void> {
    const subId: string = stripeSub.id;
    if (stripeSub.status !== "canceled") {
      try {
        await this.stripe.cancelSubscription(
          subId,
          { prorate: false, invoice_now: false },
          { idempotencyKey: `cancel-dup:${session.id ?? subId}` },
        );
      } catch (err) {
        const again = await this.stripe.getSubscription(subId).catch(() => null);
        if (again?.status !== "canceled") throw err;
      }
    }
    if (session.payment_status !== "paid") {
      const invoiceId = stripeRefId(stripeSub.latest_invoice);
      if (invoiceId) {
        const invoice = await this.stripe.getInvoice(invoiceId);
        if (invoice?.status === "open") await this.stripe.voidInvoice(invoiceId);
      }
    }
  }

  /**
   * SA-690: the customer the session was paid under must be the tenant's — whatever the
   * plan-transition flag says (it fails closed to OFF). The signature proves the Stripe account, not
   * that RouteFlow created this session, and a completion writes rows and creates/deletes Stripe items
   * from `session.metadata.tenantId`. So the tenant's STORED customer, the session's customer and the
   * retrieved subscription's customer must all be the same one. Returns true when they are.
   *
   * Otherwise NOTHING is applied (no row write, no Stripe item created or deleted), the ids are logged
   * at error level, and a trail row is left (the existing refused-checkout record) carrying the
   * subscription and its add-on item ids: those items keep billing in Stripe with no row owning them,
   * so someone has to be able to find them. The caller then answers 200 — a retry cannot fix it.
   */
  private async checkoutCustomerVerified(
    session: any,
    tenantId: string,
    stored: { stripeCustomerId?: string | null } | null,
    stripeSub: any,
  ): Promise<boolean> {
    const storedCustomer = stored?.stripeCustomerId ?? null;
    const sessionCustomer = stripeRefId(session.customer);
    const subscriptionCustomer = stripeRefId(stripeSub?.customer);
    if (
      storedCustomer &&
      storedCustomer === sessionCustomer &&
      storedCustomer === subscriptionCustomer
    ) {
      return true;
    }
    const trail = this.checkoutCustomerTrail(session, stored, stripeSub);
    this.logger.error(
      `checkout.session.completed NOT APPLIED for tenant ${tenantId} (session ${session.id ?? "?"}): ` +
        `the customer is not the tenant's — stored ${storedCustomer ?? "(none)"}, ` +
        `session ${sessionCustomer ?? "(none)"}, subscription ${subscriptionCustomer ?? "(none)"} ` +
        `(subscription ${trail.subscriptionId ?? "?"} ${trail.subscriptionStatus ?? "?"} — ` +
        `${trail.chargedButNotRecorded ? "CHARGED but not recorded: refund or reconcile" : "not charged"}, ` +
        `add-on items ${trail.addonItemIds.join(",") || "none"})`,
    );
    // SHOULD-3: money moved (the session says paid, or the subscription is active/trialing) for a tenant that
    // has no customer on file — or no subscription row at all — so there is nothing here to verify it against and
    // NOTHING was applied. Someone has to attach the customer and replay it, or refund it: tell the platform, in the
    // same transaction as the (once-per-session) trail row. A customer MISMATCH keeps the trail + log only.
    const charged = session.payment_status === "paid" || trail.chargedButNotRecorded;
    let notice: ((tx: Prisma.TransactionClient) => Promise<void>) | undefined;
    if (!storedCustomer && charged) {
      const known = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { name: true, slug: true },
      });
      if (known) {
        const label = known.name ?? known.slug ?? tenantId;
        const message =
          `Paid checkout for ${label} was NOT applied: no Stripe customer is on file for this tenant, so the ` +
          `session's customer ${trail.sessionCustomer ?? "(none)"} could not be verified. Subscription ` +
          `${trail.subscriptionId ?? "(unknown)"} is ${trail.subscriptionStatus ?? "in an unknown state"} and ` +
          `${trail.chargedButNotRecorded ? "was charged" : "may have been charged"} — attach the customer and ` +
          `replay the event, or cancel the subscription in Stripe. If you cancel it, refund the payment too, unless it is the payment you recorded.`;
        notice = (tx) =>
          writeAdminNotice(tx, {
            tenantId,
            action: AdminAuditAction.STRIPE_PAID_CHECKOUT_NOT_APPLIED,
            message,
            meta: {
              reason: "customer_not_on_file",
              checkoutSessionId: session.id ?? null,
              sessionPaymentStatus: session.payment_status ?? null,
              ...trail,
            },
          });
      }
    }
    await this.recordCheckoutRefusal(
      session,
      stored ? tenantId : null,
      {
        reason: storedCustomer ? "customer_mismatch" : "customer_not_on_file",
        ...trail,
      },
      notice ? { alsoWrite: notice } : {},
    );
    return false;
  }

  /**
   * The ids a refused checkout's trail row carries so the Stripe side can be found and dealt with:
   * the three customers compared, the subscription, and the add-on items that subscription holds.
   */
  private checkoutCustomerTrail(
    session: any,
    stored: { stripeCustomerId?: string | null } | null,
    stripeSub: any,
  ) {
    return {
      storedCustomer: stored?.stripeCustomerId ?? null,
      sessionCustomer: stripeRefId(session.customer),
      subscriptionCustomer: stripeRefId(stripeSub?.customer),
      subscriptionId: stripeRefId(stripeSub),
      addonItemIds: checkoutAddonItems(stripeSub)
        .map((i) => i.itemId)
        .sort(),
      // Stripe has ALREADY taken (or will take, for a trial) the money for a subscription in one of
      // these states while nothing here was recorded: an operator has to refund or reconcile it.
      subscriptionStatus: typeof stripeSub?.status === "string" ? stripeSub.status : null,
      chargedButNotRecorded: stripeSub?.status === "active" || stripeSub?.status === "trialing",
    };
  }

  /**
   * `checkout.session.async_payment_failed`: the bank debit of a checkout that was linked unpaid did NOT clear. The
   * tenant was never activated by it (see onCheckoutCompleted), so there is nothing to undo here: ONE audit row per
   * session plus a platform notice. Cancelling the linked subscription / voiding is SA-774r2. Best-effort: a failed
   * write never changes the 200 Stripe gets.
   */
  private async onCheckoutAsyncPaymentFailed(session: any): Promise<void> {
    const tenantId: string | null = session.metadata?.tenantId ?? null;
    this.logger.warn(
      `checkout.async_payment_failed ${session.id ?? "?"} for tenant ${tenantId ?? "?"}: the bank debit failed - ` +
        `nothing was activated by this checkout`,
    );
    if (!tenantId) return;
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { name: true, slug: true },
    });
    const label = tenant?.name ?? tenant?.slug ?? tenantId;
    // A session that completed BEFORE the hotfix activated the tenant and left its APPLIED marker: its debit has now
    // failed, so that tenant is ACTIVE and UNPAID. The notice must say so, never "nothing was activated".
    const wasActivated = session.id ? await this.hasAppliedMarker(tenantId, session.id) : false;
    const message = wasActivated
      ? `The bank debit for ${label}'s checkout FAILED, and that checkout ACTIVATED the tenant before the payment ` +
        `cleared (completed before the payment gate): the tenant is ACTIVE and UNPAID. Follow up or suspend it, and ` +
        `check Stripe (a failed debit is not cancelled automatically yet).`
      : `The bank debit for ${label}'s checkout FAILED: it was not activated by this checkout. ` +
        `Check Stripe and follow up with the tenant (a failed debit is not cancelled automatically yet).`;
    const notice = {
      tenantId,
      action: AdminAuditAction.STRIPE_ASYNC_PAYMENT_FAILED,
      message,
      meta: {
        reason: "async_payment_failed",
        activated: wasActivated,
        checkoutSessionId: session.id ?? null,
        sessionPaymentStatus: session.payment_status ?? null,
      },
    };
    // SA-1332 R1: the debit failed, so the pending link ends with the notice, in the same transaction (the marker is
    // written only while the link is pending, except the session marker below: an activated session adds nothing).
    // W-1518 LOW-2: a failure delivered BEFORE its unpaid completion leaves a marker for its own session
    // (`sessionMarker`), so that late completion's LINKED is born ended. W-1518 LOW-3 (SA-B 7246717307): ending a link is durable, so a failed write rethrows and
    // Stripe redelivers; nothing above writes, and the per-session dedupe keeps the retry to one row.
    const failedSubId: string | null =
      (typeof session.subscription === "string"
        ? session.subscription
        : session.subscription?.id) ?? null;
    await this.recordCheckoutRefusal(
      session,
      tenant ? tenantId : null, // an unknown tenant id would fail the AuditLog FK and leave no trail
      {
        reason: "async_payment_failed",
        activated: wasActivated,
        checkoutSessionId: session.id ?? null,
      },
      {
        action: STRIPE_CHECKOUT_ASYNC_FAILED_ACTION,
        alsoWrite: tenant
          ? async (tx) => {
              await writeAdminNotice(tx, notice);
              await writeUnlinkedMarker(
                tx,
                tenantId,
                failedSubId,
                { sessionId: session.id ?? null, reason: "async_payment_failed" },
                { sessionMarker: true },
              );
            }
          : undefined,
        rethrow: true,
      },
    );
  }

  private async onCheckoutCompleted(session: any): Promise<void> {
    const tenantId = session.metadata?.tenantId;
    if (!tenantId) {
      this.logger.warn("checkout.session.completed without tenantId metadata");
      return;
    }

    const subscriptionId =
      typeof session.subscription === "string" ? session.subscription : session.subscription?.id;

    if (!subscriptionId) {
      this.logger.warn("checkout.session.completed without subscription ID");
      return;
    }

    // P0 hotfix: is the money in (or none due)? Only then may this session ACTIVATE the tenant and write its APPLIED
    // marker; an unpaid session (an ACH debit in flight) still LINKS the customer / subscription / period / plan below.
    const settled = SETTLED_CHECKOUT_PAYMENT_STATUSES.has(session.payment_status ?? "");

    // Fetch the full subscription to get period dates. SA-690: with each item's product expanded, so
    // the add-on items this checkout billed (tagged `addonSku` on their product) can be told apart
    // from the base plan item and adopted onto their rows below. Retrieved BEFORE anything is
    // written: a Stripe failure here fails the webhook with nothing applied, and Stripe redelivers.
    const stripeSub = await this.stripe.getSubscription(subscriptionId, {
      expand: CHECKOUT_ADDON_EXPAND,
    });
    // #2436: under API dahlia the period lives on the items; null ⇒ write no period, never NaN.
    // The checkout's own add-on items are not the base plan item (N2) — their rows carry no
    // stripeItemId yet, so they are named here explicitly.
    const period = await this.subscriptionPeriod(
      stripeSub,
      tenantId,
      "checkout.session.completed",
      checkoutAddonItems(stripeSub).map((i) => i.itemId),
    );
    // Platform billing: which interval the tenant checked out with (set in
    // BillingService.createCheckoutSession metadata), stamped for sync/resume use.
    const billingInterval: string | undefined =
      session.metadata?.interval === "year" || session.metadata?.interval === "month"
        ? session.metadata.interval
        : undefined;
    // B1400 (SA-1304 v3 Y1): the cycle rides the interval, under the same conditional (no interval, no cycle write), so
    // a yearly checkout never leaves cycle MONTHLY beside interval year. Through the one mapping (cycleOfInterval).
    const cycle: BillingCycle | undefined = cycleOfInterval(billingInterval);

    // B445: checkout stamps `metadata.planKey` (createCheckoutSession, :291); `metadata.plan`
    // is the legacy fallback. present-only — never overwrite an existing non-null planKey with
    // null on an idempotent replay, and never regress a row some OTHER path already correctly
    // populated (guarded below via the `update` branch's conditional spread).
    const resolvedPlanKey: string | null =
      session.metadata?.planKey ?? session.metadata?.plan ?? null;

    // resolveCatalogPricing already falls back tenant.subscription?.planKey ?? tenant.plan, so it
    // resolves correctly even before planKey is written below. It can throw BadRequestException
    // (isCustom plan, no price) — a webhook handler must never throw uncaught (Stripe retries
    // forever), so this is best-effort: planKey still gets recorded, basePriceSnapshot left unset.
    // SA-1547 PR-5 (SA-1319 R1/R2): a card-first PICK session carries the terms the customer paid (plan, catalog version, quoted
    // monthly price). They are applied as paid, ONLY in the SETTLED apply (the one that writes the APPLIED marker): a card
    // completion, or `async_payment_succeeded` for a bank debit, even when the subscription is already linked. An unpaid
    // first delivery links identity (subscription, customer, period) and writes none of them. A paid session is never
    // refused for a catalog that changed since. A session marked as a pick whose terms are bad is never treated as a
    // bodyless one. Any other session completes exactly as before.
    const pickSession = readPickSession(session.metadata);
    const pick = pickSession.status === "PICK" ? pickSession.terms : null;
    // m-5 (SA-1319 R3): what Stripe actually charges is the truth of what was paid. At the settled apply the quote must equal the
    // subscription's BASE item (its add-ons are their own items), in cents; any other figure is never applied (picks are monthly).
    const chargedCents =
      pick && settled
        ? (stripeBaseItem(stripeSub, new Set(checkoutAddonItems(stripeSub).map((i) => i.itemId)))
            ?.price?.unit_amount ?? null)
        : null;
    const priceMismatch = !!pick && settled && chargedCents !== toCents(pick.monthly);
    const applyPick = !!pick && settled && !priceMismatch;
    const holdsPlan = (!!pick && !settled) || pickSession.status === "INVALID" || priceMismatch;
    let resolvedBasePrice: number | null = null;
    try {
      // W-3024: a card a move priced (its note) is quoted below the package: book the package's own price
      resolvedBasePrice =
        applyPick && !stripeSub.metadata?.[PUSHED_PRICE_META]
          ? pick.monthly
          : holdsPlan
            ? null
            : (await this.pricing.resolveCatalogPricing(tenantId)).monthly;
    } catch (err) {
      this.logger.warn(
        `checkout.session.completed: could not resolve catalog price for tenant ${tenantId} (${(err as Error).message}) — planKey recorded, basePriceSnapshot left unset`,
      );
    }

    // Finding 4 (Lite-L2 review, money): resolveCatalogPricing is DELIBERATELY catalog-only,
    // ignoring any per-tenant negotiated override (see its own doc comment) — correct for its
    // other callers, but wrong to blindly write into basePriceSnapshot here. A tenant with a
    // negotiated custom fee (priceOverrideMonthly/priceOverrideAnnual) must keep it; this
    // webhook has no business reason to overwrite it with the catalog figure.
    const existingOverride = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: {
        priceOverrideMonthly: true,
        priceOverrideAnnual: true,
        priceOverridePlanKey: true,
        planKey: true,
        stripeCustomerId: true,
        // X1: the stale/duplicate-checkout guard judges from these (and re-reads them under the lock).
        stripeSubId: true,
        externalPayment: true,
        // SA-1547 R3: a conversion already stamped is never stamped (or emitted) twice; the tenant's status rides the
        // SAME read (no extra query) for the conversion judgement below.
        trialConvertedAt: true,
        // W-1509: the class rides the same read for the non-PRODUCTION checkout notice (no extra query, X1).
        tenant: { select: { status: true, readOnlyReason: true, class: true, plan: true } },
      },
    });

    // SA-690: for every session — flag on or off — the customer must be the tenant's before ANYTHING
    // below is written or read for it: not the plan, not an add-on item, not even the stale-downgrade
    // audit row and admin email further down (see checkoutCustomerVerified). The flag-on guard below
    // is NOT enough on its own: it lets a tenant with no customer on file, and a stored customer that
    // matches the session's while the subscription's differs, straight through.
    if (!(await this.checkoutCustomerVerified(session, tenantId, existingOverride, stripeSub))) {
      return;
    }

    // X1 — a STALE checkout never completes over a newer billing state. Judged BEFORE anything below
    // can write (the stale-downgrade branch still writes the Stripe ids), and STICKY: once a session was
    // decided to be a duplicate, a redelivery only retries the cancel and never re-judges it.
    // SA-690: the add-on SKUs this checkout LISTED (on the session and on the subscription it made): each must
    // have a recognised item at adoption, and a listed SKU that has none is never billed a second time.
    const adoptCtx = {
      sessionId: session.id,
      listedSkus: listedCheckoutAddonSkus(session.metadata, stripeSub?.metadata),
    };
    const duplicateKey: string = session.id ?? subscriptionId;
    if (await this.hasDuplicateDecision(duplicateKey)) {
      await this.finishDuplicate(session, stripeSub);
      return;
    }
    // S2 — a session that is not a FRESH completion is never judged a duplicate, and never raises a refund
    // notice: the duplicate verdict compares it with whatever is stored NOW, and a LATE retry of a session that
    // was long since handled (A applied, sub_A then cancelled, B applied, A's webhook retried) would read
    // as "a different live subscription is stored" and tell an operator to refund a legitimate charge.
    //  - its own subscription is already cancelled: nothing to apply or adopt (writing it would point the
    //    tenant at a dead subscription over the live one) and nothing to refund through this path;
    //  - it already has its APPLIED row: an idempotent redelivery (adopt, never re-judge).
    if (stripeSub?.status === "canceled") {
      this.logger.warn(
        `checkout.session.completed ${session.id ?? "?"} for tenant ${tenantId}: its subscription ${subscriptionId} is already cancelled — nothing applied`,
      );
      await this.noticePaidSessionAlreadyCancelled(session, tenantId, stripeSub, existingOverride);
      return;
    }
    if (session.id && (await this.hasAppliedMarker(tenantId, session.id))) {
      this.logger.log(`checkout.session.completed ${session.id} already applied — ignoring`);
      // Activation first: the crossing prices the add-ons at their stored snapshot (see the end of this handler).
      await this.activateUnfinished(tenantId, session, subscriptionId);
      // SA-690: the add-on adoption is idempotent (a row that already holds its item books nothing) and runs
      // on a redelivery too — an earlier attempt may have applied the plan and then failed on Stripe before
      // adopting, and a retry that skipped it would leave the customer billed for an item no row owns. But ONLY
      // onto the subscription the tenant STILL stores: after A applied, sub_A paused and B applied, a redelivery
      // of A must not create items on sub_A or swap B's rows off B's items.
      await this.adoptOntoCurrentSubscription(
        tenantId,
        subscriptionId,
        existingOverride?.stripeSubId ?? null,
        stripeSub,
        adoptCtx,
      );
      // SA-832b: a redelivery re-checks the lock too, so an alert whose write failed the first time is raised now
      // (the lookup inside keeps a repeat quiet).
      await this.alertCheckoutPaidOnLockedTenant(tenantId, session, subscriptionId);
      // SA-736r F2 + SA-832 row 451: the redelivery re-runs the whole post-apply step - the price push AND the
      // coupon sync (idempotent: an item already at the resolved price is `unchanged`). A push that threw after
      // the first delivery's apply is retried here instead of being lost behind "already applied" while the
      // webhook is acked. A still-failing push throws, so Stripe redelivers again.
      await this.resyncPriceAfterCheckout(tenantId, session, subscriptionId);
      return;
    }
    // A PAID pick whose terms are bad, or whose quote is not what Stripe charged, is never applied (nor treated as bodyless):
    // the paid-but-not-applied trail (one refusal row and the platform notice, once per session). Raised only AFTER the customer
    // check and the APPLIED early return above, so a foreign or already-handled session raises nothing.
    if (settled && (pickSession.status === "INVALID" || priceMismatch)) {
      const reason = priceMismatch ? "pick_price_mismatch" : "pick_terms_invalid";
      const message =
        `Paid checkout ${session.id ?? "?"} for tenant ${tenantId} was NOT applied: ` +
        (priceMismatch
          ? "the plan price in the session does not match what Stripe charges for its base item."
          : "the session is marked as a plan pick but its terms are missing or invalid.") +
        ` The customer paid, and subscription ${subscriptionId} keeps charging until it is cancelled in Stripe. ` +
        "Apply the plan by hand, or refund the payment, unless it is the payment you recorded.";
      this.logger.error(`Tenant ${tenantId}: ${message}`);
      await this.recordCheckoutRefusal(
        session,
        tenantId,
        { reason, ...this.checkoutCustomerTrail(session, existingOverride, stripeSub) },
        {
          alsoWrite: async (tx) => {
            await writeAdminNotice(tx, {
              tenantId,
              action: AdminAuditAction.STRIPE_PAID_CHECKOUT_NOT_APPLIED,
              message,
              meta: { reason, checkoutSessionId: session.id ?? null },
            });
            // SA-1332 R1 (SA-B MAJOR) + SA-1340 (R-392 LOW-1): every terminal outcome of a session ends that session's
            // link, in either event order. A bank-debit pick LINKED at its unpaid delivery and settled here unapplied
            // would otherwise stay link-pending for good (every later checkout refused, every price push skipped); and
            // a refusal delivered BEFORE its unpaid completion leaves a marker for its own session (`sessionMarker`, as
            // the failed debit does), so that late completion's LINKED is born ended. A refused CARD pick now leaves
            // one inert UNLINKED row (once per session): accepted, the handler cannot tell which event delivered it.
            await writeUnlinkedMarker(
              tx,
              tenantId,
              subscriptionId,
              { sessionId: session.id ?? null, reason },
              { sessionMarker: true },
            );
          },
          // W-1518 LOW-3 (SA-B 7246717307): an exit that ends a link is durable. A failed write rethrows, so Stripe
          // redelivers instead of taking a 200 with the link left pending; nothing on this path writes before here.
          rethrow: true,
        },
      );
      // SA-1325 Q2: and stops, as master's other paid-not-applied exits do. No link, no conversion, no activation, no APPLIED
      // marker, no price push: the plan the business holds is not what it paid for, so it waits for staff (the notice above).
      return;
    }
    const storedSubId: string | null = existingOverride?.stripeSubId ?? null;
    // The stored subscription's liveness is read at Stripe HERE, outside any transaction (never a
    // Stripe call under the tenant lock); the transactions below re-read the stored id under the lock
    // and refuse to proceed if it moved.
    const stored =
      storedSubId && storedSubId !== subscriptionId
        ? await this.readStoredSubscription(storedSubId)
        : { live: false, status: null as string | null };
    const storedLive = stored.live;
    // Staleness is keyed on the manual activation's own marker (read only for a manual row).
    const earlyManualAt =
      existingOverride?.externalPayment === true
        ? await this.latestManualActivationAt(this.prisma, tenantId)
        : null;
    // W-2917: read only for a page opened over a recorded payment
    const lastPaymentNow = async (db: Prisma.TransactionClient | PrismaService) =>
      session.metadata?.[LAST_PAYMENT_META]
        ? (await coveredFromNow(db, tenantId)).lastPayment
        : null;
    const earlyVerdict = this.judgeDuplicate(
      session,
      subscriptionId,
      existingOverride,
      storedLive,
      earlyManualAt,
      await lastPaymentNow(this.prisma),
    );
    if (earlyVerdict) {
      await this.handleDuplicate(session, tenantId, stripeSub, earlyVerdict);
      return;
    }
    // B1155: this checkout is going to REPLACE a stored subscription that is neither live nor cancelled
    // (paused / incomplete): cancel that one first, so it is not left alive and unreferenced.
    if (storedSubId && storedSubId !== subscriptionId && !stored.live && stored.status) {
      // Also for an already-terminal early status: the guard re-reads the payment state, and a bank payment
      // still processing on it parks the checkout instead of applying it (it may yet settle).
      await this.cancelSupersededUnlessProcessing(
        session,
        tenantId,
        stripeSub,
        existingOverride,
        storedSubId,
      );
    }
    /** Re-judged under the tenant row lock, from the row as it is NOW (a racing completion or a manual
     *  activation may have committed since the read above). A moved stored id is a retryable conflict.
     *  Returns whether the row is manual-pay (externalPayment) under the lock. */
    const recheckUnderLock = async (tx: Prisma.TransactionClient): Promise<boolean> => {
      const current = await tx.tenantSubscription.findUnique({
        where: { tenantId },
        select: {
          stripeSubId: true,
          externalPayment: true,
          planKey: true,
          priceOverrideMonthly: true,
          priceOverrideAnnual: true,
          priceOverridePlanKey: true,
        },
      });
      const now = current?.stripeSubId ?? null;
      // A racing delivery of THIS SAME session may have stored its own subscription since the read above:
      // that is a redelivery, not a conflict — the writes below are idempotent and judge nothing new.
      // W-3024: nor may the nightly job have applied the move this page quoted: the retry then keeps the new package.
      const moved =
        !!quotedFrom && (current?.planKey ?? null) !== (existingOverride?.planKey ?? null);
      // W-3058: a pick writes what the special price is on the plan it moves to: judged again if the back office just changed it.
      const repriced = applyPick && !sameOverride(current, existingOverride);
      if (moved || repriced || (now !== storedSubId && now !== subscriptionId)) {
        throw new ConflictException(
          "The tenant's subscription changed while this checkout was being applied — the checkout is retried.",
        );
      }
      // The decisive marker read: AFTER the tenant row lock this transaction already holds, so a manual
      // activation that committed since the early read (it takes the same lock) is always visible.
      const manualAt =
        current?.externalPayment === true
          ? await this.latestManualActivationAt(tx, tenantId)
          : null;
      const verdict = this.judgeDuplicate(
        session,
        subscriptionId,
        current,
        storedLive,
        manualAt,
        await lastPaymentNow(tx),
      );
      if (verdict) throw new DuplicateCheckoutSignal(verdict);
      return current?.externalPayment === true;
    };
    /** B1153 (SA ruling (b)): a SETTLED ordinary checkout on a row that was manual-pay under the lock turned manual
     *  invoicing off in the upsert: one platform notice, in the same transaction. A catch-up clears by design: none. */
    const noticeManualReplacedTx = async (tx: Prisma.TransactionClient, wasManual: boolean) => {
      if (!wasManual || !settled || isCatchupSession(session)) return;
      const paidThrough = session.metadata?.[PAID_THROUGH_META];
      const starts = (stripeSub?.trial_end ?? 0) * 1000;
      // the card's own first day, however late we hear of it
      const started = (stripeSub?.start_date ?? 0) * 1000 || Date.now();
      const { windows } = await coveredFromNow(tx, tenantId, new Date(started));
      const gaps = uncoveredSpans(new Date(started), new Date(starts), windows);
      // the figure is for the days after the paid-through date the page was opened with, and for those only
      const same =
        gaps[0]?.periodStart.toISOString() === paidThrough &&
        gaps[0]?.periodEnd.getTime() === starts;
      const unbilled = same ? Number(session.metadata?.[UNBILLED_META] ?? 0) : 0;
      const day = (at: number, o: Intl.DateTimeFormatOptions = { month: "long", day: "numeric" }) =>
        new Date(at).toLocaleDateString("en-US", { ...o, timeZone: "UTC" });
      const days = gaps
        .map(({ periodStart: a, periodEnd: b }) => {
          const last = Math.max(a.getTime(), b.getTime() - 86_400_000);
          return day(a.getTime()) === day(last) ? day(last) : `${day(a.getTime())} to ${day(last)}`;
        })
        .join(" and ");
      const lead =
        paidThrough && starts
          ? `A card was added for this business, so its manual (bank transfer) invoicing was turned off. Nothing was charged. The card is first charged on ${day(starts, { dateStyle: "long" })}.` +
            (days
              ? ` ${days} ${gaps.length > 1 ? "aren't" : "isn't"} billed${unbilled > 0 ? ` (about $${roundMoney(fromCents(unbilled)).toFixed(2)})` : ""}.`
              : "")
          : "A card payment now bills this business, so its manual (bank transfer) invoicing was turned off.";
      const cardFrom = paidThrough && starts ? starts : started;
      const invoices = windows.flatMap(({ status, periodStart, periodEnd }) => {
        const end = snapToBoundary(periodEnd);
        const period = describeStubPeriod(periodStart, end);
        // days, not hours: an invoice that starts on the card's first day is covered by the card
        if (
          end.getTime() > cardFrom &&
          snapToBoundary(periodStart).getTime() < new Date(cardFrom).setUTCHours(0, 0, 0, 0)
        )
          return status === "OPEN"
            ? `Their invoice for ${period} is also open. The card covers it only from ${day(cardFrom)}.`
            : `They already paid for ${period}, and the card charges it too, from ${day(cardFrom)}. Refund the card payment, not the invoice, unless it is the payment you recorded.`;
        if (end.getTime() > cardFrom)
          return status === "OPEN"
            ? `Their invoice for ${period} is also open. Void it, the card covers it.`
            : `They already paid for ${period}, and the card charges it too. Refund one of the two, unless the card payment is the one you recorded.`;
        // an open invoice a payment already covers is left to its own review flag, never "keep it"
        const paid = windows.some(
          (w) =>
            w.status === "PAID" &&
            w.periodStart <= periodStart &&
            snapToBoundary(w.periodEnd) >= end,
        );
        return status === "OPEN" && !paid
          ? `Their open invoice covers the time until ${day(end.getTime(), { dateStyle: "long" })}. Keep it.`
          : [];
      });
      await writeAdminNotice(tx, {
        tenantId,
        action: AdminAuditAction.STRIPE_CARD_REPLACED_MANUAL_PAY,
        message: [lead, ...invoices].join(" "),
        meta: { checkoutSessionId: session.id ?? null, stripeSubId: subscriptionId },
      });
    };

    // Lane B A2 / B593: the plan being LEFT is the stored subscription key, else the legacy
    // `Tenant.plan` (the same fallback every plan path uses). Only a checkout that names a plan can
    // move it; a replay of the same webhook resolves to the same rank -> the hook does nothing.
    // `prepare()` (the flag + catalog read) runs BEFORE the transaction, `onPlanChange` inside it.
    // Read ONLY while the snapshot flag is on: flag off, this handler issues exactly the queries it
    // did before the hook existed.
    // Every session, plan-naming or not: the tenant/customer/replay guards below protect the Stripe
    // ids + period write too, and a legacy session with no planKey used to skip all of them.
    const snapshotOn = await this.planTransition.isEnabled();
    const tenantRow = snapshotOn
      ? await this.prisma.tenant.findUnique({
          where: { id: tenantId },
          select: { plan: true, planVersionId: true },
        })
      : null;

    // ── Flag-ON guards (none of these run, or read anything, while the flag is off) ──────────────
    // The signature proves the Stripe account, not that RouteFlow created this session, and the
    // hook now snapshots/RESTORES config: a session for a tenant we do not know, or whose customer
    // is not the one we stored for that tenant, is refused before anything is written.
    // The STORED key is canonical (a legacy `metadata.plan` enum name -> its canonical key) only
    // while the snapshot flag is on — the same string the snapshot/audit rows carry, so it never
    // differs by cohort. Flag OFF the raw key is written exactly as before (byte-identical).
    let planKeyForCheckout = holdsPlan
      ? null
      : snapshotOn && resolvedPlanKey
        ? (normalizePlanKey(resolvedPlanKey) ?? resolvedPlanKey)
        : resolvedPlanKey;
    // P0 hotfix: THIS session's own subscription is already the stored one, so an earlier (unpaid) delivery of it linked
    // the plan and ran the plan-transition hook. Settling it must not re-judge the plan: the "newer downgrade" query
    // below would find that delivery's OWN snapshot (a false "plan not changed" email to the tenant admin), and a
    // re-write could reverse a change made while the debit was in flight. It only activates.
    const alreadyLinked = existingOverride?.stripeSubId === subscriptionId;
    // the package held before this checkout; an old row has no plan key, only the tenant's column
    const heldPlanKey =
      normalizePlanKey(existingOverride?.planKey) ??
      planKeyFromEnum(tenantRow?.plan ?? existingOverride?.tenant?.plan);
    // W-3024: the note names the package a quoted move leaves; if the move has been applied since, keep the row's
    const quotedFrom = stripeSub?.metadata?.[PUSHED_PRICE_META]?.split(":")[0];
    const movedSince = !!quotedFrom && normalizePlanKey(quotedFrom) !== heldPlanKey;
    if (snapshotOn) {
      const storedCustomer = existingOverride?.stripeCustomerId;
      if (!tenantRow || (storedCustomer && storedCustomer !== session.customer)) {
        this.logger.error(
          `checkout.session.completed REFUSED for tenant ${tenantId}: ` +
            (tenantRow ? "customer does not match the tenant's Stripe customer" : "unknown tenant"),
        );
        // Stripe gets a 200 (there is nothing to retry), so the refusal must leave a findable trail,
        // not only a log line. tenantId is the METADATA's claim, so an unknown tenant is stored null.
        await this.recordCheckoutRefusal(session, tenantRow ? tenantId : null, {
          reason: tenantRow ? "customer_mismatch" : "unknown_tenant",
          requestedPlanKey: resolvedPlanKey,
          ...this.checkoutCustomerTrail(session, existingOverride, stripeSub),
        });
        return;
      }
      if (typeof session.created === "number" && (!alreadyLinked || applyPick)) {
        // A downgrade that committed AFTER this session was created is the tenant's (or an admin's)
        // newer decision: an out-of-order/redelivered checkout must not reverse it. The Stripe ids
        // and period still land (money moved); only the PLAN change is skipped.
        const newerDowngrade = await this.prisma.tenantFeatureConfigSnapshot.findFirst({
          where: {
            tenantId,
            reason: "DOWNGRADE",
            takenAt: { gt: new Date(session.created * 1000) },
          },
          select: { id: true },
        });
        // W-2917: a session applied since the check above left that snapshot itself; the transaction below finds its marker
        if (newerDowngrade && !(await this.hasAppliedMarker(tenantId, session.id ?? ""))) {
          this.logger.warn(
            `checkout.session.completed ${session.id}: tenant ${tenantId} downgraded after this ` +
              `session was created — recording Stripe ids/period but NOT changing the plan`,
          );
          planKeyForCheckout = null;
          await this.prisma.auditLog
            .create({
              data: {
                tenantId,
                action: STRIPE_CHECKOUT_STALE_ACTION,
                entityType: STRIPE_CHECKOUT_ENTITY,
                entityId: session.id ?? null,
                meta: { requestedPlanKey: resolvedPlanKey },
              },
            })
            .catch(() => undefined);
          // Money was taken but the plan was NOT changed: tell the tenant's admin(s) (idempotent per
          // session; never throws) instead of a silent 200 to Stripe.
          if (resolvedPlanKey && session.id) {
            await this.billingNotification.notifyCheckoutPlanNotApplied(
              tenantId,
              resolvedPlanKey,
              session.id,
            );
          }
        }
      }
    }

    // linked (plan, base price) at the first delivery: never re-written. A PICK is applied by its SETTLED delivery whatever
    // the link: only the APPLIED row means "applied".
    if (movedSince || (alreadyLinked && !applyPick)) planKeyForCheckout = null;
    // AUTOPAY-1 PR-A1: a bodyless Pay now on a row that was ACTIVE with no Stripe subscription writes the plan's current
    // price into the snapshot below; the ledger books that move once (PLAN_CHANGED), read under the lock like a pick's.
    // Fix 1: the session's Pay now marker decides, never the row alone (a catch-up checkout and the admin's hosted link
    // match the same row). The switch is not read: a session opened while it was on has taken the money.
    const activeNoCardPayNow =
      !pick &&
      !!planKeyForCheckout &&
      existingOverride?.tenant?.status === "ACTIVE" &&
      !existingOverride?.stripeSubId &&
      isActiveNoCardPayNowSession(session) &&
      !isCatchupSession(session);

    const transition =
      planKeyForCheckout && tenantRow
        ? {
            tenantId,
            fromPlanKey: heldPlanKey,
            // Canonical key (metadata.plan can be a legacy enum name): the snapshot and audit rows
            // store this string, so it must not differ by cohort.
            toPlanKey: planKeyForCheckout,
            toPlanVersionId: pick?.planVersionId ?? tenantRow.planVersionId ?? null,
            actor: { id: null, name: "system: stripe checkout" },
          }
        : null;
    const preparedTransition = transition ? await this.planTransition.prepare(transition) : null;

    // SA-787 C3: a checkout that MOVES the plan moves what the plan includes. The published catalog is read here,
    // outside the transaction; the rows are touched inside it (below), BEFORE the plan write. An add-on the NEW plan
    // includes stops billing and stays on; one it stops including is billed by the adoption step (billUnbilledRow
    // already bills a $0 row whose SKU the new plan does not include).
    const inclusion =
      planKeyForCheckout && (!alreadyLinked || applyPick)
        ? await this.mutations.inclusionCatalog?.(tenantId, pick?.planVersionId)
        : undefined;

    // SA-1547 R3: a SETTLED checkout of a business that was never activated is its trial conversion - stamped (and
    // announced) exactly as subscribe() does, so the billing export and the MRR ledger see it. Judged by the one
    // status alone (a TRIAL, or a READ_ONLY locked for a `trial_*` reason); never "link pending", which a bank-debit
    // settle re-entering with the subscription already linked would read true for an activated business (R-339 H1).
    // An unsettled bank debit converts nothing yet, and a redelivery is stopped by the APPLIED marker.
    const convertedAt = (await this.isTrialConversion(tenantId, settled, existingOverride))
      ? new Date()
      : null;
    // a session whose plan was NOT applied (an unpaid pick, a bad one) reports the plan the business actually holds
    // (R-372 MINOR: also a pick whose plan change a newer downgrade skipped; it never names the picked plan it did not apply)
    const conversionPlanKey =
      holdsPlan || movedSince || (!!pick && !planKeyForCheckout)
        ? (existingOverride?.planKey ?? null)
        : (planKeyForCheckout ?? resolvedPlanKey);

    // W-3058: a paid pick that moves the plan settles which plan the special price is for, and the price of the plan it WRITES
    // is judged with that: the row still names the plan being left.
    const pickMovesPlan =
      applyPick && !!planKeyForCheckout && normalizePlanKey(planKeyForCheckout) !== heldPlanKey;
    const ownPrice =
      pickMovesPlan && existingOverride
        ? afterOwnMove(existingOverride, { from: heldPlanKey, to: planKeyForCheckout as string })
        : existingOverride;
    const writtenPlanKey = planKeyForCheckout ?? heldPlanKey;
    const hasNegotiatedOverride = hasCustomFee(ownPrice, writtenPlanKey);

    // W-2917 P3: a card saved now and charged later (a trial, or paid ahead by hand): when, for the page and the mails
    // (first-charge-notice.ts). Only this write starts them, so a card saved before it was added gets none.
    const nextChargeAt = stripeSub?.trial_end ? new Date(stripeSub.trial_end * 1000) : null;

    const upsertArgs = {
      where: { tenantId },
      create: {
        tenantId,
        nextChargeAt,
        stripeCustomerId: session.customer as string,
        stripeSubId: subscriptionId,
        // The plan KEY resolved from the session, never the skipped/stale one: when the plan
        // change is skipped `planKeyForCheckout` is null and this would otherwise fall back to a
        // raw `metadata.plan` cast to the enum — a plan-key value is a Prisma enum reject (500 loop).
        currentPlan:
          resolvedPlanKey && !holdsPlan
            ? planKeyToEnum(resolvedPlanKey)
            : ((session.metadata?.plan as TenantPlan) ?? "STARTER"),
        planKey: planKeyForCheckout,
        // a pick whose plan change was skipped (a newer downgrade) writes none of its terms, its price included
        basePriceSnapshot: pick && !planKeyForCheckout ? null : resolvedBasePrice,
        ...(period ?? {}),
        billingInterval,
        ...(cycle ? { cycle } : {}), // B1400
      },
      update: {
        stripeSubId: subscriptionId,
        nextChargeAt,
        stripeCustomerId: session.customer as string,
        ...(period ?? {}),
        ...(billingInterval ? { billingInterval } : {}),
        ...(cycle ? { cycle } : {}), // B1400
        // SA-733 D7 / B1153 (SA ruling (b) settled-only): a CATCH-UP checkout, and any SETTLED one, turns manual invoicing
        // off HERE, in the apply transaction and BEFORE the trailing coupon sync (coupon-state forces couponFull=false on
        // an externalPayment row). An unsettled bank debit stays manual-pay (a failed debit leaves the subscription
        // linked, onCheckoutAsyncPaymentFailed) and clears on its settled async_payment_succeeded redelivery.
        ...(settled || isCatchupSession(session) ? { externalPayment: false } : {}),
        ...(planKeyForCheckout ? { planKey: planKeyForCheckout } : {}),
        ...(applyPick && planKeyForCheckout
          ? { currentPlan: planKeyToEnum(planKeyForCheckout) }
          : {}),
        // W-3024: as an upgrade does: an old scheduled move never takes a business off the package it just paid for
        ...(pickMovesPlan
          ? { ...disarmedDowngrade(), priceOverridePlanKey: ownPrice?.priceOverridePlanKey }
          : {}),
        ...(planKeyForCheckout &&
        resolvedBasePrice != null &&
        (!hasNegotiatedOverride || pickMovesPlan)
          ? { basePriceSnapshot: priceOverrideOf(ownPrice, writtenPlanKey) ?? resolvedBasePrice }
          : {}),
      },
    };

    // Flag OFF (or a checkout that names no plan): EXACTLY the plain upsert this handler always
    // did — no transaction, no hook. Only an active hook wraps it, so it commits with the snapshot.
    let upserted: any;
    try {
      if (transition && preparedTransition?.enabled) {
        try {
          // #2560 / SA-508: a lock conflict (40P01/40001) is retried in-process — the advisory lock
          // and the in-tx "already applied" check make a re-run idempotent; one that persists past the
          // budget still rethrows below and Stripe redelivers.
          upserted = await retryOnTxConflict("billing.onCheckoutCompleted", () =>
            this.prisma.$transaction(
              async (tx) => {
                // One processor per checkout session at a time (the audit row below has no unique
                // index, and adding one is a migration): a concurrent redelivery waits here, then sees
                // the winner's committed row and does nothing.
                if (session.id) {
                  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"stripe-checkout"}), hashtext(${session.id}))`;
                  const done = await tx.auditLog.findFirst({
                    where: {
                      tenantId,
                      entityType: STRIPE_CHECKOUT_ENTITY,
                      entityId: session.id,
                      action: STRIPE_CHECKOUT_APPLIED_ACTION,
                    },
                    select: { id: true },
                  });
                  if (done) return ALREADY_APPLIED;
                }
                // A snapshot failure (a DOWNGRADE) throws -> the handler fails -> Stripe redelivers,
                // so a downgrade is never applied without its snapshot (fail closed).
                await this.planTransition.onPlanChange(tx, transition, preparedTransition);
                // #2560 / SA-508: the house order — the Tenant row lock right after the hook, before the
                // subscription writes and the AuditLog insert (its Tenant FK takes KEY SHARE).
                await lockTenantForLedger(tx, tenantId);
                // X1: judged again under the lock; a duplicate throws, so the hook's writes above roll back.
                const wasManual = await recheckUnderLock(tx);
                const payingBefore =
                  (applyPick && planKeyForCheckout) || activeNoCardPayNow
                    ? await this.payingBaseTx(tx, tenantId)
                    : null;
                const previousSubId = await this.storedStripeSubIdTx(tx, tenantId);
                // Compare-and-swap on the plan we judged the transition from (the same shape as
                // upgrade()'s guard): if an in-app change moved it since we read it, this checkout is
                // stale — throw so the tx (hook writes included) rolls back and Stripe redelivers,
                // instead of silently reversing the newer change.
                if (existingOverride) {
                  const held = await tx.tenantSubscription.updateMany({
                    // ...and on the subscription id we judged the duplicate question from.
                    where: {
                      tenantId,
                      planKey: existingOverride.planKey ?? null,
                      stripeSubId: storedSubId,
                    },
                    data: { stripeSubId: subscriptionId },
                  });
                  if (held.count === 0) {
                    throw new ConflictException(
                      "Plan changed concurrently — the checkout is retried.",
                    );
                  }
                }
                await this.stopBillingIncludedAddonsOnCheckoutTx(
                  tx,
                  tenantId,
                  inclusion,
                  planKeyForCheckout,
                  existingOverride?.planKey,
                );
                const row = await tx.tenantSubscription.upsert(upsertArgs);
                await noticeManualReplacedTx(tx, wasManual);
                if (applyPick && planKeyForCheckout) {
                  await this.applyPickedTermsTx(tx, tenantId, pick);
                  await this.emitPickPlanChangedTx(tx, tenantId, payingBefore, row, session.id);
                } else if (activeNoCardPayNow) {
                  await this.emitPickPlanChangedTx(
                    tx,
                    tenantId,
                    payingBefore,
                    row,
                    session.id,
                    "checkout_active_no_card",
                  );
                }
                await this.emitTrialConvertedTx(tx, tenantId, convertedAt, conversionPlanKey);
                await this.resetCouponIfSubReplacedTx(tx, tenantId, previousSubId, subscriptionId);
                // P0 hotfix: only a SETTLED session leaves the marker (an unpaid bank debit is linked, not applied)
                if (session.id && settled) {
                  await this.writeAppliedMarker(tx, tenantId, session.id, {
                    fromPlanKey: transition.fromPlanKey,
                    toPlanKey: transition.toPlanKey,
                  });
                } else if (session.id) {
                  // SA-1332 R1: an unpaid session is LINKED, not applied: the subscription is link-pending
                  await this.writeLinkedMarker(tx, tenantId, subscriptionId, session.id, {
                    pick,
                    tenant: existingOverride?.tenant,
                  });
                }
                return row;
              },
              // Explicit, bounded budget — see CHECKOUT_TX_OPTIONS for why these numbers.
              CHECKOUT_TX_OPTIONS,
            ),
          );
        } catch (err) {
          if (
            !(err instanceof ConflictException) &&
            !(err instanceof DuplicateCheckoutSignal) &&
            !isDeadlockOrSerialization(err)
          ) {
            // A paid checkout the hook/transaction cannot process (anything but the retryable CAS
            // conflict) can fail every redelivery the same way until Stripe gives up after days:
            // leave an audit row so it is findable, not just a log line.
            this.logger.error(
              `PAID checkout ${session.id ?? "?"} blocked by the plan-transition hook: ${(err as Error).message}`,
            );
            await this.prisma.auditLog
              .create({
                data: {
                  tenantId,
                  action: STRIPE_CHECKOUT_HOOK_FAILED_ACTION,
                  entityType: STRIPE_CHECKOUT_ENTITY,
                  entityId: session.id ?? null,
                  // name + Prisma code only: a raw message can carry SQL/row fragments.
                  meta: {
                    toPlanKey: transition.toPlanKey,
                    errorName: (err as Error)?.name ?? null,
                    code: (err as { code?: string })?.code ?? null,
                  },
                },
              })
              .catch(() => undefined);
          }
          throw err;
        }
        // Committed: an automatic restore may have rewritten the tenant's feature rows, so drop the
        // 30 s resolver/override/config caches. A redelivery that did nothing has nothing to drop.
        if (upserted !== ALREADY_APPLIED) {
          this.planTransition.invalidateCaches(tenantId, preparedTransition);
        }
      } else {
        // Flag OFF (or a checkout that names no plan / a stale one): no plan-transition hook, but the same
        // per-session lock first, then the tenant row lock (the hook path's order) and the same under-the-lock duplicate re-check as
        // the hook path, so a racing completion or manual activation can never be overwritten.
        upserted = await retryOnTxConflict("billing.onCheckoutCompleted", () =>
          this.prisma.$transaction(async (tx) => {
            // B1157: this path writes the APPLIED marker too (so the paid-but-cancelled notice can tell an
            // applied session from a never-applied one), under the same one-processor-per-session lock.
            if (session.id) {
              await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"stripe-checkout"}), hashtext(${session.id}))`;
              if (await this.hasAppliedMarker(tenantId, session.id, tx)) return ALREADY_APPLIED;
            }
            await lockTenantForLedger(tx, tenantId);
            const wasManual = await recheckUnderLock(tx);
            const payingBefore =
              (applyPick && planKeyForCheckout) || activeNoCardPayNow
                ? await this.payingBaseTx(tx, tenantId)
                : null;
            const previousSubId = await this.storedStripeSubIdTx(tx, tenantId);
            await this.stopBillingIncludedAddonsOnCheckoutTx(
              tx,
              tenantId,
              inclusion,
              planKeyForCheckout,
              existingOverride?.planKey,
            );
            const row = await tx.tenantSubscription.upsert(upsertArgs);
            await noticeManualReplacedTx(tx, wasManual);
            if (applyPick && planKeyForCheckout) {
              await this.applyPickedTermsTx(tx, tenantId, pick);
              await this.emitPickPlanChangedTx(tx, tenantId, payingBefore, row, session.id);
            } else if (activeNoCardPayNow) {
              await this.emitPickPlanChangedTx(
                tx,
                tenantId,
                payingBefore,
                row,
                session.id,
                "checkout_active_no_card",
              );
            }
            await this.emitTrialConvertedTx(tx, tenantId, convertedAt, conversionPlanKey);
            await this.resetCouponIfSubReplacedTx(tx, tenantId, previousSubId, subscriptionId);
            if (session.id && settled) {
              await this.writeAppliedMarker(tx, tenantId, session.id, {
                toPlanKey: conversionPlanKey,
                subscriptionId,
              });
            } else if (session.id) {
              // SA-1332 R1: an unpaid session is LINKED, not applied: the subscription is link-pending
              await this.writeLinkedMarker(tx, tenantId, subscriptionId, session.id, {
                pick,
                tenant: existingOverride?.tenant,
              });
            }
            return row;
          }, CHECKOUT_TX_OPTIONS),
        );
      }
    } catch (err) {
      // X1: the under-the-lock re-check found a duplicate (a racing completion or a manual activation
      // committed after the early judgement): the transaction rolled back, nothing was written.
      if (err instanceof DuplicateCheckoutSignal) {
        await this.handleDuplicate(session, tenantId, stripeSub, err.verdict);
        return;
      }
      throw err;
    }

    // M1: a PICK moved the plan, the version and the tenant's plan in that commit: drop the entitlement, authority and tenant-status
    // caches (the plan-transition ones ran above while its flag is on), whatever that flag. Never on the unpaid delivery.
    if (applyPick && planKeyForCheckout && upserted !== ALREADY_APPLIED) {
      this.mutations.invalidatePlanCaches(tenantId);
    }

    if (upserted === ALREADY_APPLIED) {
      this.logger.log(`checkout.session.completed ${session.id} already applied — ignoring`);
      await this.activateUnfinished(tenantId, session, subscriptionId);
      // a racing delivery applied it: what the tenant stores is read FRESH (it may have moved on since)
      const nowStored = await this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        select: { stripeSubId: true },
      });
      await this.adoptOntoCurrentSubscription(
        tenantId,
        subscriptionId,
        nowStored?.stripeSubId ?? null,
        stripeSub,
        adoptCtx,
      );
      // SA-736r F2: a redelivery that finds the session applied STILL syncs the coupon (idempotent), so a
      // sync that threw after the upsert is retried instead of being lost behind ALREADY_APPLIED. The coupon
      // sync is part of the re-sync step below, so a price push that fails cannot skip it.
      await this.resyncPriceAfterCheckout(tenantId, session, subscriptionId);
      return;
    }

    // W-1509 (SA-1535 C4 PR-B item 2): the subscription is linked above (and activates below when settled). On a
    // business whose class is not PRODUCTION, one platform-admin notice per session; it never blocks.
    // The class comes from the handler's own subscription read (its required tenant relation); only a business with no
    // subscription row yet is read here. A row read without its tenant (never in production) adds no read.
    if (!existingOverride || existingOverride.tenant)
      await this.noticeNonProductionCheckout(
        tenantId,
        session,
        subscriptionId,
        existingOverride ? (existingOverride.tenant?.class ?? null) : undefined,
      );

    if (!settled) {
      // A bank debit in flight: linked above, NOT activated. It activates (once) when
      // checkout.session.async_payment_succeeded re-delivers this session as `paid`; a failed debit leaves a notice
      // row and ends the link instead (onCheckoutAsyncPaymentFailed). No APPLIED marker was written (only the LINKED one,
      // SA-1332 R1), so that delivery is not "already applied".
      this.logger.log(
        `checkout.awaiting_async_payment ${session.id ?? "?"}: tenant ${tenantId} linked to ${subscriptionId} ` +
          `(payment_status=${session.payment_status ?? "unknown"}) - NOT activated until the payment settles`,
      );
      return;
    }

    // Atomic non-ACTIVE→ACTIVE: activates the tenant, and if it was previously non-paying (e.g.
    // SUSPENDED) re-adds its run-rate exactly once — idempotent against the paired
    // invoice.payment_succeeded webhook. NO-OP for a fresh Stripe checkout (planKey is null —
    // legacy Stripe doesn't set it, so emitPayingDelta short-circuits).
    // SA-832 row 453: ONLY a billing-caused lock lifts (paymentReinstatableWhere is the CAS form of the one predicate), so
    // a session an admin's lock outlived (opened before an admin cancel / read-only / suspend) can never reinstate the
    // tenant: the CAS misses and the payment is alerted below instead.
    const reinstated = await this.activatePaid(tenantId, session, subscriptionId, upserted);

    // B216: this reinstatement does NOT touch the tenant's scheduled downgrade — see
    // scheduleLeftArmed(). The ledger event above carries it, but emitPayingDelta short-circuits
    // when planKey is null (the legacy Stripe cohort, which is exactly the cohort most likely to
    // be here), so no event exists for those tenants and this log line is then the only record.
    if (reinstated && upserted.downgradeToPlanKey) {
      this.logger.log(
        `B216: checkout reinstatement left tenant ${tenantId}'s scheduled downgrade to ` +
          `${upserted.downgradeToPlanKey} ARMED (effective ` +
          `${upserted.downgradeEffectiveAt?.toISOString() ?? "unset"}) — applyScheduledDowngrades ` +
          `applies it when due`,
      );
    }

    // SA-690 option A, booked AFTER the activation crossing above. The crossing prices the base plan
    // and every active BILLABLE add-on (a comp is never revenue) at its STORED snapshot: 0 for a trial's
    // unbilled add-on, the old price for a row whose pointer is still on a dead subscription's item.
    // Adoption then books each add-on's one stored → actual delta (and swaps a stale pointer), so the
    // two sum to what Stripe bills. Reversed, the crossing would price the adopted snapshot a second
    // time.
    await this.mutations.adoptCheckoutAddons(tenantId, stripeSub, adoptCtx);

    // SA-736r M3: the coupon sync is LAST, after the activation crossing and the add-on adoption (their writes are
    // idempotent), so a throwing sync is retried by Stripe without double-booking anything. It runs inside the
    // re-sync step, whatever the price push did.
    await this.resyncPriceAfterCheckout(tenantId, session, subscriptionId);
    if (nextChargeAt) await this.firstCharge?.notify(tenantId);

    this.logger.log(`Tenant ${tenantId} activated via checkout (sub: ${subscriptionId})`);
  }

  /**
   * SA-1547 PR-5: the rest of a PAID pick's terms, in the completion's own transaction (the same one that writes the plan key
   * and the price snapshot): both catalog pins through the ONE pin writer, and the tenant's own plan. `onPlanChange` runs in
   * that transaction already, once, from the plan the business is leaving.
   */
  private async applyPickedTermsTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    pick: { planKey: string; planVersionId: string },
  ): Promise<void> {
    await pinPlanVersionTx(tx, tenantId, pick.planVersionId);
    await tx.tenant.update({
      where: { id: tenantId },
      data: { plan: planKeyToEnum(pick.planKey) },
    });
  }

  /**
   * SA-1327: the plan and base price a business is PAYING at this moment, read under the tenant lock (taken first), before a
   * pick's terms are written. Null when it is not paying now (a TRIAL or READ_ONLY business, a full coupon, a non-PRODUCTION
   * one): its activation crossing after the commit then prices the new snapshot.
   */
  private async payingBaseTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
  ): Promise<{ planKey: string | null; base: number } | null> {
    const row = await tx.tenantSubscription.findUnique({
      where: { tenantId },
      select: {
        planKey: true,
        basePriceSnapshot: true,
        couponFull: true,
        tenant: { select: { status: true, deletedAt: true, class: true } },
      },
    });
    if (!row?.tenant || !isPayingRow(row.tenant, row.planKey, row.couponFull)) return null;
    return {
      planKey: row.planKey,
      base: row.basePriceSnapshot != null ? Number(row.basePriceSnapshot) : 0,
    };
  }

  /**
   * SA-1327: a pick applied while the business is already paying (a bank debit whose invoice event reinstated it first, at the
   * plan it held) books its base-plan change itself, once, in the APPLIED marker's transaction, so both event orders sum to what
   * Stripe bills. The form of subscribe's plan writer; add-ons are booked by their own adoption, the discount does not move.
   */
  private async emitPickPlanChangedTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    before: { planKey: string | null; base: number } | null,
    row: { planKey: string | null; basePriceSnapshot: Prisma.Decimal | number | null },
    checkoutSessionId: string | null | undefined,
    // AUTOPAY-1 PR-A1: "checkout_active_no_card" books a bodyless Pay now's snapshot move, and only a move (never a 0).
    source: "checkout_pick" | "checkout_active_no_card" = "checkout_pick",
  ): Promise<void> {
    if (!before) return;
    const after = row.basePriceSnapshot != null ? Number(row.basePriceSnapshot) : 0;
    const amountDelta = roundMoney(after - before.base);
    if (source === "checkout_active_no_card" && amountDelta === 0) return;
    await this.events.emit(
      tenantId,
      BILLING_EVENTS.PLAN_CHANGED,
      {
        source,
        fromPlan: before.planKey,
        toPlan: row.planKey,
        checkoutSessionId: checkoutSessionId ?? null,
      },
      { amountDelta, tx },
    );
  }

  /**
   * SA-1547 R3: is this completion a trial's conversion (status TRIAL, or READ_ONLY with a `trial_*` reason)? Only a
   * settled session converts, and never a row already stamped. It does NOT read "link pending" (R-339 H1).
   */
  private async isTrialConversion(
    tenantId: string,
    settled: boolean,
    row: {
      trialConvertedAt?: Date | null;
      tenant?: { status: string; readOnlyReason: string | null } | null;
    } | null,
  ): Promise<boolean> {
    if (!settled || row?.trialConvertedAt) return false;
    // The status rides the subscription read the handler already made. A tenant with no row yet (the legacy create
    // branch) reads it here; no other path pays for this.
    const tenant =
      row?.tenant ??
      (row
        ? null
        : await this.prisma.tenant.findUnique({
            where: { id: tenantId },
            select: { status: true, readOnlyReason: true },
          }));
    if (!tenant) return false;
    return isTrialState(tenant);
  }

  /**
   * SA-1547 R3 + R-339 L4: the stamp is a CONDITIONAL write (`trialConvertedAt IS NULL`), so a concurrent subscribe() that
   * stamped first matches no row; the event is emitted only by the writer that won, in the SAME transaction.
   */
  private async emitTrialConvertedTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    convertedAt: Date | null,
    planKey: string | null,
  ): Promise<void> {
    if (!convertedAt) return;
    const won = await tx.tenantSubscription.updateMany({
      where: { tenantId, trialConvertedAt: null },
      data: { trialConvertedAt: convertedAt },
    });
    if (won.count !== 1) return;
    await this.events.emit(tenantId, BILLING_EVENTS.TRIAL_CONVERTED, { planKey }, { tx });
  }

  /**
   * SA-832 row 453 / 832b: money was taken for a tenant a payment may not reinstate. ONE row in the platform-admin feed
   * (platformAdmin: true) is both the audit trail and the ops alert - someone must decide on a refund AND on the live
   * Stripe subscription (it keeps billing every cycle), or on a deliberate reinstatement.
   *
   * ONE row per payment: the first payment of a subscription fires both checkout.session.completed and
   * invoice.payment_succeeded, and both alert. They are correlated by the subscription id (within a short window, and
   * by the invoice id whenever both carry it), so the second finds the first and writes nothing.
   *
   * A failed write THROWS (logged first): the alert must not be lost while Stripe is acked, so the webhook fails and
   * Stripe redelivers - both handlers re-check the lock on a redelivery, and the lookup above keeps a repeat quiet.
   */
  private async writePaidWhileLockedNotice(
    tenantId: string,
    message: string,
    meta: { stripeSubId?: string | null; invoiceId?: string | null } & Record<string, unknown>,
  ): Promise<void> {
    const subId = meta.stripeSubId ?? null;
    const invoiceId = meta.invoiceId ?? null;
    const correlate: Prisma.AuditLogWhereInput[] = [];
    if (invoiceId) correlate.push({ meta: { path: ["invoiceId"], equals: invoiceId } });
    if (subId) {
      correlate.push({
        AND: [
          { meta: { path: ["stripeSubId"], equals: subId } },
          { createdAt: { gte: new Date(Date.now() - PAID_WHILE_LOCKED_CORRELATION_MS) } },
        ],
      });
    }
    if (correlate.length > 0) {
      const existing = await this.prisma.auditLog.findFirst({
        where: { tenantId, action: AdminAuditAction.PAID_WHILE_ADMIN_LOCKED, OR: correlate },
        select: { id: true },
      });
      if (existing) return;
    }
    try {
      await writeAdminNotice(this.prisma, {
        tenantId,
        action: AdminAuditAction.PAID_WHILE_ADMIN_LOCKED,
        message,
        meta,
      });
    } catch (e) {
      this.logger.error(
        `tenant ${tenantId}: the paid-while-locked notice could not be written`,
        e as Error,
      );
      throw e;
    }
  }

  /**
   * SA-832 row 453: the completion's reinstating CAS found nothing to flip. That is the normal outcome for a tenant that
   * is already ACTIVE (or whose billing lock moved on); it is an ALERT only when the tenant is still on a lock a payment
   * may not lift (READ_ONLY admin_set / legacy, SUSPENDED admin_set, CANCELLED): it stays locked, and we say so.
   */
  /**
   * W-1509 (SA-1535 C4 PR-B item 2): the write-side backstop for a class move a read could not see (a payment link
   * opened before the move and paid after it, or a checkout opened after it). A checkout that links or activates a
   * subscription on a business whose class is not PRODUCTION leaves ONE platform-admin notice per session. It never
   * blocks the webhook and never changes a status: a failure here is logged and swallowed.
   */
  private async noticeNonProductionCheckout(
    tenantId: string,
    session: any,
    subscriptionId: string,
    /** The class from the handler's own subscription read; `undefined` (no row yet) reads it here. */
    knownClass: string | null | undefined,
  ): Promise<void> {
    try {
      const t =
        knownClass !== undefined
          ? { class: knownClass }
          : await this.prisma.tenant.findUnique({
              where: { id: tenantId },
              select: { class: true },
            });
      if (!t || t.class === "PRODUCTION") return;
      const sessionId: string | null = session?.id ?? null;
      if (sessionId) {
        const existing = await this.prisma.auditLog.findFirst({
          where: {
            tenantId,
            action: AdminAuditAction.CHECKOUT_ON_NON_PRODUCTION,
            meta: { path: ["checkoutSessionId"], equals: sessionId },
          },
          select: { id: true },
        });
        if (existing) return;
      }
      const cls = t.class ?? "unknown";
      await writeAdminNotice(this.prisma, {
        tenantId,
        action: AdminAuditAction.CHECKOUT_ON_NON_PRODUCTION,
        message:
          `Checkout ${sessionId ?? "(unknown)"} linked Stripe subscription ${subscriptionId} on a business whose class ` +
          `is ${cls}, not PRODUCTION. Nothing was blocked. Check the business's class, or reconcile the payment in Stripe.`,
        meta: { checkoutSessionId: sessionId, stripeSubId: subscriptionId, tenantClass: cls },
      });
    } catch (e) {
      this.logger.error(
        `W-1509: the non-PRODUCTION checkout notice for tenant ${tenantId} failed (not blocking)`,
        e as Error,
      );
    }
  }

  private async alertCheckoutPaidOnLockedTenant(
    tenantId: string,
    session: any,
    subscriptionId: string,
    /** W-2917: also tell of a lock a payment may lift, when it came AFTER this payment was applied. */
    lockedSince = false,
  ): Promise<void> {
    let now: { status: string; readOnlyReason: string | null } | null;
    try {
      now = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, readOnlyReason: true },
      });
    } catch (e) {
      // SA-832b: not swallowed - an alert that cannot even be judged must not be lost; the webhook fails and is redelivered
      this.logger.error(
        `checkout ${session?.id ?? "?"} for tenant ${tenantId}: the post-activation status read failed`,
        e as Error,
      );
      throw e;
    }
    if (!now || now.status === "ACTIVE") return;
    if (!lockedSince && paymentReinstatable(now.status, now.readOnlyReason)) return;
    const reason = now.readOnlyReason ?? null;
    const amount = typeof session?.amount_total === "number" ? session.amount_total : null;
    this.logger.warn(
      `checkout ${session?.id ?? "?"} for tenant ${tenantId}: status ${now.status}${reason ? ` (${reason})` : ""} is not a payment-reinstatable state - not reinstating`,
    );
    await this.writePaidWhileLockedNotice(
      tenantId,
      `Checkout ${session?.id ?? "(unknown)"} (${amount ?? "?"} cents) completed while the tenant is ${now.status}${reason ? ` (${reason})` : ""}. ` +
        `The status was NOT changed. ${PAID_WHILE_LOCKED_NEXT_STEP(subscriptionId)}`,
      {
        status: now.status,
        readOnlyReason: reason,
        stripeSubId: subscriptionId,
        invoiceId:
          typeof session?.invoice === "string" ? session.invoice : (session?.invoice?.id ?? null),
        checkoutSessionId: session?.id ?? null,
        amountTotal: amount,
      },
    );
  }

  /** SA-787 C3: stop billing the add-ons a checkout's plan newly includes (no-op without a plan move). */
  private async stopBillingIncludedAddonsOnCheckoutTx(
    tx: Prisma.TransactionClient,
    tenantId: string,
    inclusion: Awaited<ReturnType<SubscriptionMutationService["inclusionCatalog"]>> | undefined,
    toPlanKey: string | null,
    fromPlanKey: string | null | undefined,
  ): Promise<void> {
    if (!inclusion || !toPlanKey) return;
    await stopBillingIncludedAddonsTx(tx, this.events, {
      tenantId,
      fromPlanKey: normalizePlanKey(fromPlanKey),
      toPlanKey,
      toPlanName: inclusion.planNameOf(toPlanKey),
      addonSkus: inclusion.addonSkus,
      // The checkout's NEW subscription replaces the stored one (adoptCheckoutAddons swaps stale pointers after):
      // a pointer on a row is on a dead subscription's item, and refusing here would fail a PAID checkout.
      ctx: NO_LIVE_SUBSCRIPTION,
      manualPay: false,
      tenantLabel: "",
      actorId: null,
      actorKind: "SYSTEM",
    });
  }

  /**
   * F2: the session was priced when it was CREATED. An admin override saved while it was open found no
   * subscription to push to, so the subscription this completion made bills the old price. After the apply
   * transaction the resolved price is pushed (next cycle, idempotent: an item already at it is `unchanged`).
   * The prorated stub the customer already paid stays at the old price - the audit row says so.
   *
   * Go-live M3 - what a result means for the webhook:
   *  - PERMANENT (`no_base_item`, `no_subscription_item`, `subscription_not_active_*`): nothing a redelivery can
   *    change. ONE ops alert is raised and the webhook is ACKNOWLEDGED (no redelivery storm). An alert that
   *    cannot be written is not acknowledged: it throws, so the redelivery raises it.
   *  - TRANSIENT (a Stripe read / write / product failure, the reconcile flag, Stripe unconfigured) or a thrown
   *    push: audited, then THROWN. The money is already applied and the apply step is idempotent, so Stripe's
   *    redelivery re-runs the push instead of acknowledging a subscription that still bills the old price.
   * The coupon sync runs REGARDLESS of that outcome (a failed push must not skip it); if both fail, the push
   * error is the one that surfaces.
   */
  private async resyncPriceAfterCheckout(
    tenantId: string,
    session: any,
    subscriptionId?: string,
  ): Promise<void> {
    let pushError: unknown;
    let pushFailed = false;
    try {
      await this.pushPriceAfterCheckout(tenantId, session);
    } catch (err) {
      pushFailed = true;
      pushError = err;
    }
    if (subscriptionId) {
      try {
        await this.syncCoupon(tenantId, subscriptionId, "checkout_completed");
      } catch (couponErr) {
        if (!pushFailed) throw couponErr;
        this.logger.error(
          `F2: checkout ${session?.id ?? "?"} for tenant ${tenantId}: the coupon sync also failed`,
          couponErr as Error,
        );
      }
    }
    if (pushFailed) throw pushError;
  }

  private async pushPriceAfterCheckout(tenantId: string, session: any): Promise<void> {
    let result: Awaited<ReturnType<BillingService["syncStripeSubscriptionPrice"]>>;
    try {
      // M1: ONE writer per tenant's Stripe price. The price (override / catalog) is resolved INSIDE the lock, after
      // any admin writer that held it has committed, so a delivery with an old view cannot overwrite its push. A
      // collision THROWS (a coded 409), so Stripe redelivers; the short tenant-facing wait keeps the small pool free.
      result = await underTenantPriceLock(
        tenantId,
        async () => {
          // W-3024: only an armed move can make the card's first charge differ from today's price
          const row = await this.prisma.tenantSubscription.findUnique({
            where: { tenantId },
            select: { downgradeToPlanKey: true },
          });
          return this.syncStripeSubscriptionPrice(tenantId, {
            effective: "next_cycle",
            ...(row?.downgradeToPlanKey && { atFirstCharge: true }),
          });
        },
        { waitMs: TENANT_PRICE_LOCK_SELF_SERVE_WAIT_MS },
      );
    } catch (err) {
      // W-1464 R-305 M1: the wall holds the re-sync for a business that is not PRODUCTION; acknowledged, not retried.
      if (isLivePaymentsRefusal(err)) {
        await recordLivePaymentsHeld(
          { prisma: this.prisma, logger: this.logger },
          {
            tenantId,
            entityType: "stripe_checkout_session",
            entityId: session?.id ?? null,
            what: "checkout price re-sync",
          },
        );
        return;
      }
      this.logger.error(
        `F2: checkout ${session?.id ?? "?"} for tenant ${tenantId}: the price re-sync threw`,
        err as Error,
      );
      throw err;
    }
    const changed = result.synced && !result.unchanged;
    const permanent = !result.synced && isPermanentPricePushReason(result.reason);
    const failed = !result.synced;
    if (!changed && !failed) return;
    if (!changed) {
      this.logger.warn(
        `F2: checkout ${session?.id ?? "?"} for tenant ${tenantId}: the price re-sync failed (${result.reason ?? "unknown"})`,
      );
    }
    // A redelivery of the same session and reason adds neither a second notice nor a second audit row.
    const sessionId = session?.id ?? null;
    const already =
      permanent &&
      sessionId != null &&
      (await this.prisma.auditLog.findFirst({
        where: {
          tenantId,
          action: AdminAuditAction.STRIPE_PRICE_PUSH_BLOCKED,
          AND: [
            { meta: { path: ["checkoutSessionId"], equals: sessionId } },
            { meta: { path: ["reason"], equals: result.reason ?? "unknown" } },
          ],
        },
        select: { id: true },
      }));
    if (already) return;
    // SA-832b: a TRANSIENT failure is redelivered until it clears; one audit row per (session, reason), not one per delivery.
    // The redelivery still THROWS below (the push is retried), only the repeat row is skipped.
    const auditedAlready =
      !changed &&
      !permanent &&
      sessionId != null &&
      (await this.prisma.auditLog.findFirst({
        where: {
          tenantId,
          action: STRIPE_CHECKOUT_PRICE_RESYNC_ACTION,
          entityId: sessionId,
          AND: [
            { meta: { path: ["synced"], equals: false } },
            // an unknown reason (null) is matched by the synced:false + session alone
            ...(result.reason ? [{ meta: { path: ["reason"], equals: result.reason } }] : []),
          ],
        },
        select: { id: true },
      }));
    try {
      if (!auditedAlready) {
        await this.prisma.auditLog.create({
          data: {
            tenantId,
            action: STRIPE_CHECKOUT_PRICE_RESYNC_ACTION,
            entityType: STRIPE_CHECKOUT_ENTITY,
            entityId: session?.id ?? null,
            meta: {
              synced: result.synced,
              reason: result.reason ?? null,
              oldAmount: result.oldAmount ?? null,
              newAmount: result.newAmount ?? null,
              effective: "next_cycle",
              note: changed
                ? "the price changed while this checkout was open; the prorated stub already paid stays at the old price"
                : permanent
                  ? "the price re-sync failed and a redelivery cannot fix it; ops was alerted and the webhook acknowledged"
                  : "the price re-sync failed; the subscription may still bill the old price until the redelivery retries",
            },
          },
        });
      }
    } catch (err) {
      this.logger.error(`F2: the price re-sync audit row could not be written`, err as Error);
    }
    if (changed) return;
    if (permanent) {
      await writeAdminNotice(this.prisma, {
        tenantId,
        action: AdminAuditAction.STRIPE_PRICE_PUSH_BLOCKED,
        message:
          `Checkout ${session?.id ?? "(unknown)"} completed, but the tenant's price could not be pushed to its ` +
          `Stripe subscription (${result.reason ?? "unknown"}). The subscription may bill a different price than the one ` +
          `RouteFlow holds; reprice it in Stripe or re-save the price. The webhook was acknowledged.`,
        meta: { reason: result.reason ?? "unknown", checkoutSessionId: session?.id ?? null },
      });
      return;
    }
    throw new Error(`price re-sync failed after checkout (${result.reason ?? "unknown"})`);
  }

  /** #2440: the Stripe subscription item ids of the tenant's add-ons (never the base plan). */
  private async addonItemIds(tenantId: string): Promise<Set<string>> {
    const addons = await this.prisma.tenantAddon.findMany({
      where: { tenantId, stripeItemId: { not: null } },
      select: { stripeItemId: true },
    });
    return new Set(addons.map((a) => a.stripeItemId).filter((id): id is string => id != null));
  }

  /**
   * #2436/#2440: a Stripe subscription's current period, read from its base-plan item (never one
   * of the tenant's known add-on items — N2). A null period writes nothing, but is logged (N1): a
   * null periodEnd silently hides the tenant from reconcileCanceledSubscriptions.
   */
  private async subscriptionPeriod(
    stripeSub: any,
    tenantId: string,
    event: string,
    extraAddonItemIds: readonly string[] = [],
  ): Promise<{ periodStart: Date; periodEnd: Date } | null> {
    const known = await this.addonItemIds(tenantId);
    for (const id of extraAddonItemIds) known.add(id);
    const period = stripeSubscriptionPeriod(stripeSub, known);
    if (!period) {
      this.logger.warn(
        `${event}: Stripe subscription ${stripeSub?.id ?? "(unknown)"} for tenant ${tenantId} ` +
          `has no billing period — period not written`,
      );
    }
    return period;
  }

  private async onPaymentSucceeded(invoice: any): Promise<void> {
    const customerId =
      typeof invoice.customer === "string" ? invoice.customer : invoice.customer?.id;

    if (!customerId) return;

    const sub = await this.prisma.tenantSubscription.findFirst({
      where: { stripeCustomerId: customerId },
      // R2: the tenant's CURRENT status is what decides whether the cancelAtPeriodEnd guard
      // below applies — onPaymentFailed already includes the tenant the same way.
      include: { tenant: { select: { status: true, readOnlyReason: true } } },
    });
    if (!sub) {
      this.logger.debug(
        `No tenant found for Stripe customer ${customerId} (invoice.payment_succeeded)`,
      );
      return;
    }

    // #2440: a paid invoice ends the dunning run — reset the count onPaymentFailed raises. Only a
    // row that actually failed is written (a free pilot's count is 0, so it is never touched).
    if (sub.failedPaymentCount > 0) {
      await this.prisma.tenantSubscription.update({
        where: { tenantId: sub.tenantId },
        data: { failedPaymentCount: 0 },
      });
    }

    // Fetch the subscription to update period dates
    if (sub.stripeSubId) {
      try {
        const stripeSub = await this.stripe.getSubscription(sub.stripeSubId);
        const period = await this.subscriptionPeriod(
          stripeSub,
          sub.tenantId,
          "invoice.payment_succeeded",
        );
        if (period) {
          await this.prisma.tenantSubscription.update({
            where: { tenantId: sub.tenantId },
            data: period,
          });
        }
      } catch {
        // Best-effort period update
      }
    }

    // STRIPE-CANCEL-1: a tenant who self-serve cancelled has cancelAtPeriodEnd armed locally.
    // Reinstating here on the next invoice.payment_succeeded would resurrect them to ACTIVE
    // without ever checking whether Stripe actually stopped billing — the exact defect (our
    // cron takes them READ_ONLY at period end, then this handler flips them back ACTIVE every
    // cycle while Stripe keeps charging).
    //
    // R2 (Opus F3): narrowed to EXECUTED cancellations only — READ_ONLY (the cancellation
    // already took effect) or CANCELLED (terminal). Any OTHER status, chiefly SUSPENDED, falls
    // through to the reinstatement below exactly as before this fix: a SUSPENDED (past-due)
    // tenant who scheduled a cancellation and then PAYS the past-due invoice paid for that
    // period and must be reinstated — nothing else moves them out of SUSPENDED
    // (applyScheduledCancellations only ever looks at ACTIVE tenants). The flag stays armed;
    // cancel() (Stripe-first) has already told Stripe, which ends the subscription at period
    // end via onSubscriptionDeleted.
    if (
      sub.cancelAtPeriodEnd &&
      (sub.tenant.status === "READ_ONLY" || sub.tenant.status === "CANCELLED")
    ) {
      this.logger.warn(
        `STRIPE-CANCEL-1: invoice.payment_succeeded for tenant ${sub.tenantId} while cancelAtPeriodEnd is armed and tenant.status is ${sub.tenant.status} (stripeSubId ${sub.stripeSubId ?? "none"}) — not reinstating; the provider subscription was not cancelled at period end. Needs manual reconciliation.`,
      );
      return;
    }

    // SA-733r3 N1 (r4 #1 text): the legacy reinstatement needs the invoice's subscription to EQUAL the row's NON-NULL
    // stripeSubId (dahlia has no `invoice.subscription`; the id lives where stripeInvoiceSubscriptionId reads it).
    // Customer-wide matching let a late payment on an old / other subscription (or a one-off invoice) reinstate a
    // SUSPENDED or lapsed-trial tenant, book +MRR and wipe a live dunning clock. The count reset above still applies.
    const invoiceSubId = stripeInvoiceSubscriptionId(invoice);
    if (!sub.stripeSubId || invoiceSubId !== sub.stripeSubId) {
      this.logger.log(
        `payment_succeeded for tenant ${sub.tenantId}: invoice subscription ${invoiceSubId ?? "none"} is not the tenant's own - no reinstatement`,
      );
      return;
    }

    // SA-733r M3 / r3 N1 (PR-B3): a dunning pause is resumed ONLY by invoice.paid (DunningService.onInvoicePaid,
    // which books the single +MRR and clears the clock), and a paid invoice never revives a CANCELLED paused tenant
    // for free. Customer-wide `payment_succeeded` for either reason therefore reinstates nothing.
    if (
      sub.tenant?.status === "READ_ONLY" &&
      (sub.tenant.readOnlyReason === "payment_overdue" ||
        sub.tenant.readOnlyReason === "subscription_cancelled")
    ) {
      this.logger.log(
        `payment_succeeded for tenant ${sub.tenantId}: READ_ONLY(${sub.tenant.readOnlyReason}) is not reinstated here`,
      );
      return;
    }

    // F4 + SA-832 row 453: a payment reinstates ONLY a billing-caused lock - the ONE shared predicate (ACTIVE is an
    // ordinary renewal: the CAS below finds nothing to flip). A READ_ONLY / SUSPENDED an admin set, or a CANCELLED
    // tenant, is a decision a payment on the still-live subscription must not undo: no change, a warn and an audit row.
    const paidStatus = sub.tenant?.status;
    const paidReason = sub.tenant?.readOnlyReason ?? null;
    if (!paymentReinstatable(paidStatus, paidReason)) {
      this.logger.warn(
        `payment_succeeded for tenant ${sub.tenantId}: status ${paidStatus ?? "unknown"}` +
          `${paidReason ? ` (${paidReason})` : ""} is not a payment-reinstatable state - not reinstating`,
      );
      // ONE row in the platform-admin feed: the audit trail AND the ops alert (platformAdmin: true). Money was
      // taken for a tenant an admin locked - someone must decide on a refund or a deliberate reinstatement.
      const amountPaid = invoice?.amount_paid ?? null;
      const message =
        `Invoice ${invoice?.id ?? "(unknown)"} (${amountPaid ?? "?"} cents) was paid while the tenant is ` +
        `${paidStatus ?? "unknown"}${paidReason ? ` (${paidReason})` : ""}. The status was NOT changed. ` +
        PAID_WHILE_LOCKED_NEXT_STEP(sub.stripeSubId);
      await this.writePaidWhileLockedNotice(sub.tenantId, message, {
        status: paidStatus ?? null,
        readOnlyReason: paidReason,
        stripeSubId: sub.stripeSubId,
        invoiceId: invoice?.id ?? null,
        amountPaid,
      });
      return;
    }

    // Atomic non-ACTIVE→ACTIVE: reinstates a dropped-out tenant and re-adds its run-rate exactly
    // once. The conditional flip is the idempotency key — the paired checkout.session.completed
    // webhook races here and only the winner emits — and it is a NO-OP on ordinary renewals
    // (already ACTIVE → count 0 → no ledger delta).
    // SA-832 row 453: the CAS carries the same predicate (paymentReinstatableWhere), so a lock an admin set AFTER the read
    // above cannot be lifted either.
    const reinstated = await this.transitionAndEmit(
      sub.tenantId,
      { status: { not: "ACTIVE" }, ...paymentReinstatableWhere() },
      "ACTIVE",
      1,
      BILLING_EVENTS.SUBSCRIPTION_RESUMED,
      { source: "stripe", reason: "payment_succeeded", ...scheduleLeftArmed(sub) },
    );
    this.tenantStatusGuard.invalidate(sub.tenantId);

    // B216: see onCheckoutCompleted — paying an invoice settles a debt, it does not re-choose a
    // plan, so the tenant's scheduled downgrade is left armed and recorded rather than cleared.
    if (reinstated && sub.downgradeToPlanKey) {
      this.logger.log(
        `B216: payment reinstatement left tenant ${sub.tenantId}'s scheduled downgrade to ` +
          `${sub.downgradeToPlanKey} ARMED (effective ` +
          `${sub.downgradeEffectiveAt?.toISOString() ?? "unset"}) — applyScheduledDowngrades ` +
          `applies it when due`,
      );
    }

    // SA-736r F1: LAST - catches a repeating coupon that ended at the period boundary. Every earlier write
    // here is idempotent (CAS resume, absolute reset), so a throwing sync is safely retried.
    if (sub.stripeSubId) await this.syncCoupon(sub.tenantId, sub.stripeSubId, "payment_succeeded");

    this.logger.log(`Payment succeeded for tenant ${sub.tenantId} (customer ${customerId})`);
  }

  /**
   * #2440 (SA-450): the local subscription row a Stripe subscription or invoice event belongs to,
   * matched by the subscription id AND its customer — never customer-wide. A missing id, no row, or
   * a row whose customer differs is logged and returns null, and the caller writes nothing. Free
   * pilots have no stripeSubId, so they never match.
   */
  private async matchStripeSubscription(
    subscriptionId: string | null,
    customer: unknown,
    event: string,
  ) {
    if (!subscriptionId) return null;
    const sub = await this.prisma.tenantSubscription.findFirst({
      where: { stripeSubId: subscriptionId },
      include: { tenant: { select: { id: true, slug: true, name: true } } },
    });
    const customerId = stripeRefId(customer);
    if (
      !sub ||
      sub.stripeSubId !== subscriptionId ||
      !customerId ||
      sub.stripeCustomerId !== customerId
    ) {
      this.logger.warn(
        `#2440: ${event} for subscription ${subscriptionId} (customer ${customerId ?? "none"}) ` +
          `matched no tenant subscription — ignored`,
      );
      return null;
    }
    return sub;
  }

  /**
   * R1 option B: Stripe announces the renewal days ahead. If the tenant has a scheduled downgrade, its price is
   * pushed NOW, before the invoice is cut. The event rides the existing StripeBillingEvent ledger (a redelivery of
   * the same event id never reaches here twice) and the push itself is idempotent (Stripe already billing the
   * target is a no-op). A lock collision or an unreadable Stripe THROWS: the webhook fails and Stripe redelivers,
   * never a double push. A REFUSAL (an annual item, an unresolvable price) is alerted and acknowledged - a
   * redelivery could never succeed.
   */
  private async onInvoiceUpcoming(invoice: any, eventId?: string): Promise<void> {
    if (!this.scheduledPrice) return;
    const sub = await this.matchStripeSubscription(
      stripeInvoiceSubscriptionId(invoice),
      invoice?.customer,
      "invoice.upcoming",
    );
    if (!sub) return;
    try {
      const out = await this.scheduledPrice.apply(sub.tenantId);
      if (out.applied) {
        this.logger.log(
          `invoice.upcoming: scheduled downgrade price pushed for tenant ${sub.tenantId} (${out.priorAmountCents} -> ${out.amountCents} cents)`,
        );
      }
    } catch (err) {
      // W-1464 R-305 M1: the wall holds the push for a business that is not PRODUCTION; acknowledged, not retried.
      if (isLivePaymentsRefusal(err)) {
        await recordLivePaymentsHeld(
          { prisma: this.prisma, logger: this.logger },
          {
            tenantId: sub.tenantId,
            entityType: "stripe_event",
            entityId: eventId ?? null,
            what: "scheduled downgrade price push",
            meta: { stripeSubId: (sub as any).stripeSubId ?? null },
          },
        );
        return;
      }
      if (!(err instanceof BadRequestException)) throw err;
      this.logger.error(
        `invoice.upcoming: the scheduled downgrade price for tenant ${sub.tenantId} cannot be applied - fix it in Stripe before the renewal: ${err.message}`,
      );
    }
  }

  private async onPaymentFailed(invoice: any): Promise<void> {
    const sub = await this.matchStripeSubscription(
      stripeInvoiceSubscriptionId(invoice),
      invoice?.customer,
      "invoice.payment_failed",
    );
    if (!sub) return;

    // SA-736r M3/F1: a failing invoice means the coupon no longer zeroes it. The sync runs BEFORE the
    // non-idempotent increment below: a throwing sync aborts here, before the count moves, and the redelivery
    // runs the whole handler once.
    try {
      await this.syncCoupon(sub.tenantId, sub.stripeSubId as string, "payment_failed");
    } catch (err) {
      // Rethrown (Stripe redelivers, and the count has not moved), but never silently: a PERSISTENT Stripe
      // error here would keep failedPaymentCount from ever advancing, so it is an ERROR with the tenant id.
      this.logger.error(
        `payment_failed for tenant ${sub.tenantId}: the coupon sync failed, so the failed-payment count did not advance (${(err as Error)?.message}); Stripe will redeliver`,
      );
      throw err;
    }

    // SA-733r7 PR-B3: the dunning clock is stamped once per invoice (in enforced the d0 notice goes out; in off/dark
    // master's direct email below is the only tenant email). BEFORE the non-idempotent increment below, like the coupon sync: a throw here (an unreadable
    // Stripe) aborts before the count moves and the redelivery runs the whole handler once.
    await this.dunning?.onPaymentFailed(invoice);

    // Dunning is counted, not enforced here: no status change. The pause belongs to DunningService's hourly sweep;
    // reinstatement stays with payment_succeeded (which resets this count) and invoice.paid (the dunning resume).
    await this.prisma.tenantSubscription.update({
      where: { tenantId: sub.tenantId },
      data: { failedPaymentCount: { increment: 1 } },
    });

    this.logger.warn(
      `Payment failed for tenant ${sub.tenantId} (${sub.tenant.slug}). Grace period: ${PAYMENT_GRACE_DAYS} days.`,
    );

    // SA r-note 5 A1: in off/dark this is the ONLY tenant email (master's #2440, once per invoice per PAYMENT_FAILED_EMAIL_DEDUPE_DAYS: dark
    // is silent to tenants); the dunning milestone series replaces it in enforced. #2476 / SA-472: the increment
    // above IS the event's effect, so everything after it is best-effort and never throws - a throw would record
    // "error:" and make a redelivery re-run the increment.
    const mode = billingPauseMode();
    if (dunningEmailsFor(mode) === "legacy_failed_payment") {
      try {
        await this.sendPaymentFailedEmail(sub, stripeRefId(invoice?.id) ?? undefined);
      } catch (e) {
        this.logger.warn(
          `payment-failed email for tenant ${sub.tenantId} not sent: ${(e as Error)?.message}`,
        );
      }
    }
  }

  /**
   * Row 346: which admins were already told about THIS Stripe invoice inside the re-dedupe window? Keyed on the
   * existing `EmailDelivery` marker (tenant + kind + entityType + entityId = the invoice id), no schema change, and
   * (AUTOPAY-1 PR-D) per recipient: the normalized `toAddress` of each row that actually went out (SENT / QUEUED), so an
   * admin whose send FAILED is mailed on Stripe's next retry while the others are not mailed twice. Best-effort: a
   * lookup error FAILS OPEN (nobody is skipped) with a warn - a duplicate nudge beats a missed one.
   */
  private async paymentFailedEmailAlreadySent(
    tenantId: string,
    invoiceId: string,
  ): Promise<ReadonlySet<string>> {
    try {
      const since = new Date(Date.now() - PAYMENT_FAILED_EMAIL_DEDUPE_DAYS * 24 * 60 * 60 * 1000);
      const prior = await this.prisma.emailDelivery.findMany({
        where: {
          tenantId,
          kind: PAYMENT_FAILED_EMAIL_KIND,
          entityType: PAYMENT_FAILED_EMAIL_ENTITY_TYPE,
          entityId: invoiceId,
          status: { in: [...PAYMENT_FAILED_EMAIL_DEDUPE_STATUSES] },
          createdAt: { gte: since },
        },
        select: { toAddress: true },
      });
      return new Set(prior.map((p) => normalizeRecipient(p.toAddress)));
    } catch (e) {
      this.logger.warn(
        `payment-failed email dedupe lookup failed for tenant ${tenantId} (sending anyway): ${(e as Error)?.message}`,
      );
      return new Set();
    }
  }

  /**
   * The admin warning for a failed payment (#2440). B881 (AUTOPAY-1 PR-D): it links to RouteFlow's own Settings >
   * Billing, never a Stripe portal session, and goes to every account admin (`accountAdminsOf`). Row 346: sent at
   * most once per invoice per admin per PAYMENT_FAILED_EMAIL_DEDUPE_DAYS (Stripe re-fires payment_failed on every
   * retry); the delivery row it records is the dedupe marker. An event with no invoice id cannot be keyed, so it sends.
   * The sends run CONCURRENTLY, each capped at PAYMENT_FAILED_SEND_CAP_MS, so the whole email step ends within one cap
   * however many admins there are or however an SMTP server hangs (the webhook lease bound, webhook-ledger-claim.ts).
   */
  private async sendPaymentFailedEmail(
    sub: {
      tenantId: string;
      tenant: { slug: string; name: string | null };
    },
    invoiceId?: string,
  ): Promise<void> {
    const already = invoiceId
      ? await this.paymentFailedEmailAlreadySent(sub.tenantId, invoiceId)
      : new Set<string>();
    const admins = (await accountAdminsOf(this.prisma, sub.tenantId)).filter(
      (a) => !already.has(normalizeRecipient(a.email)),
    );
    if (admins.length === 0) {
      if (already.size > 0) {
        this.logger.log(
          `payment-failed email for tenant ${sub.tenantId} skipped: invoice ${invoiceId} was already mailed within ${PAYMENT_FAILED_EMAIL_DEDUPE_DAYS} days`,
        );
      }
      return;
    }
    const tenantName = sub.tenant.name ?? sub.tenant.slug;
    const sendOne = async (admin: { email: string; username: string | null }): Promise<void> => {
      const mail = routeflowNotice({
        subject: `Payment failed — ${tenantName}`,
        heading: "Payment failed",
        lines: [
          `Hello ${admin.username ?? admin.email},`,
          ["We were unable to process your subscription payment for ", { b: tenantName }, "."],
          "Please update your payment method to avoid service interruption.",
          `You can update it in ${BRAND.name} under Settings > Billing.`,
        ],
        cta: { label: "Open Billing settings", url: billingSettingsUrl() },
        why: `You are getting this because you manage this ${BRAND.name} account’s billing.`,
      });
      await this.email.send({
        tenantId: sub.tenantId,
        to: admin.email,
        ...mail,
        delivery: {
          tenantId: sub.tenantId,
          kind: PAYMENT_FAILED_EMAIL_KIND,
          entityType: PAYMENT_FAILED_EMAIL_ENTITY_TYPE,
          ...(invoiceId ? { entityId: invoiceId } : {}),
        },
      });
    };
    const results = await Promise.allSettled(
      admins.map((a) => withSendCap(sendOne(a), PAYMENT_FAILED_SEND_CAP_MS)),
    );
    const failed = results.filter((r) => r.status === "rejected").length;
    if (failed > 0) {
      this.logger.warn(
        `payment-failed email for tenant ${sub.tenantId}: ${failed} of ${admins.length} admin sends failed or timed out (retried on Stripe's next payment_failed)`,
      );
    }
  }

  private async onSubscriptionDeleted(subscription: any): Promise<void> {
    const sub = await this.matchStripeSubscription(
      stripeRefId(subscription?.id),
      subscription?.customer,
      "customer.subscription.deleted",
    );
    if (!sub) return;
    await this.cancelFromStripe(sub, "subscription_deleted");
  }

  /**
   * #2440 (SA-450): Stripe ended the subscription (deleted, or updated to `canceled`).
   * ACTIVE → CANCELLED books the −MRR churn delta once (transitionAndEmit's CAS). SUSPENDED →
   * CANCELLED is a plain CAS with NO delta: the suspension (overdue cron or platform admin)
   * already removed the run-rate. TRIAL and READ_ONLY are never forced to CANCELLED, and a
   * repeat webhook finds CANCELLED, loses both CASes and writes nothing.
   */
  private async cancelFromStripe(
    sub: {
      tenantId: string;
      stripeSubId?: string | null;
      planKey: string | null;
      basePriceSnapshot: Prisma.Decimal | null;
      discount: Prisma.Decimal | null;
    },
    reason: string,
  ): Promise<void> {
    // SA-775 (row 381): the rollout pause. While the switch is paused a PRODUCTION tenant is NOT cancelled by
    // this webhook: no CANCELLED / SUSPENDED, no MRR row, no cancellation notice. What Stripe told us is still
    // recorded (cancelAtPeriodEnd, the disarmed downgrade, the coupon reset); see holdStripeCancel.
    const lockTarget = await this.prisma.tenant.findUnique({
      where: { id: sub.tenantId },
      select: { id: true, class: true, status: true },
    });
    // SA-1332 R1: this subscription is ending, so a link still pending on it ends too (only while it is pending: a
    // redelivery or a subscription that was never linked unpaid writes nothing). W-1518 / SA-1335: it is written ABOVE
    // the pause gate. Ending a link lifts a refusal and is not an automatic lock, so a held cancel ends it too; the
    // pause still holds the status, the MRR row and the notice (holdStripeCancel), and nothing replays after an unpause.
    await writeUnlinkedMarker(this.prisma, sub.tenantId, sub.stripeSubId, { reason });
    if (lockTarget && !(await autoLockAllowed(this.autoLocks, lockTarget, "stripe_cancelled"))) {
      await this.holdStripeCancel(sub, lockTarget.status, reason);
      return;
    }
    // The class the gate judged is part of both CASes (SA-775 S3): a reclassification since the read cannot lock.
    const churned = await this.transitionAndEmit(
      sub.tenantId,
      { status: "ACTIVE", class: lockTarget?.class },
      "CANCELLED",
      -1,
      BILLING_EVENTS.SUBSCRIPTION_CANCELED,
      { source: "stripe", reason },
      // SA-832b: a Stripe churn is stamped, so it is not mistaken for an admin lock (the win-back link must work)
      { data: { readOnlyReason: STRIPE_CANCELLED_REASON } },
    );
    const cancelled =
      churned ||
      (
        await this.prisma.tenant.updateMany({
          where: { id: sub.tenantId, status: "SUSPENDED", class: lockTarget?.class },
          data: { status: "CANCELLED", readOnlyReason: STRIPE_CANCELLED_REASON }, // SA-832b
        })
      ).count === 1;
    if (!cancelled) {
      // W-1509 (SA-1535 C4 PR-B item 1): both CASes missed. If a fresh read still shows ACTIVE or SUSPENDED, the row
      // moved between the read and the CAS: usually the CLASS (SA-775 S3 keeps it in the CAS), or a status that became
      // ACTIVE/SUSPENDED in that gap (R-408 MINOR-2). Either way the cancel must not be dropped. Throw a retryable error
      // BEFORE the paused-tenant mark and the coupon reset: the webhook ledger redelivers (the hourly backstop retries
      // ACTIVE rows), and the retry reads the row afresh, so a move into PRODUCTION is held by the rollout pause and a
      // move out cancels. CANCELLED (a redelivery), READ_ONLY and TRIAL keep the path below.
      const fresh = await this.prisma.tenant.findUnique({
        where: { id: sub.tenantId },
        select: { status: true, class: true },
      });
      if (fresh && (fresh.status === "ACTIVE" || fresh.status === "SUSPENDED")) {
        throw new ServiceUnavailableException(
          `Stripe ${reason} for tenant ${sub.tenantId}: its status or class moved during the cancel ` +
            `(read ${lockTarget?.class ?? "unknown"}, now ${fresh.class ?? "unknown"}); retry`,
        );
      }
      // SA-733r2 N1: a PAUSED tenant whose Stripe subscription ended lands on READ_ONLY(subscription_cancelled),
      // never CANCELLED; the overdue invoice stays owed. (A no-op for every other status.)
      await this.dunning?.markCancelledWhilePaused(sub.tenantId);
      // SA-736r M5/F5: the status CAS missed (TRIAL / READ_ONLY / already CANCELLED), the columns still reset.
      await resetCouponState(
        { prisma: this.prisma, events: this.events },
        sub.tenantId,
        `stripe_${reason}`,
      );
      this.logger.log(
        `Stripe ${reason} for tenant ${sub.tenantId}: status is not ACTIVE/SUSPENDED — left as is`,
      );
      return;
    }
    this.tenantStatusGuard.invalidate(sub.tenantId);

    // A cancellation SUPERSEDES any scheduled downgrade — the same rule the self-service
    // cancel() applies (subscription-mutation.service.ts). Left armed, the 02:00 sweep would
    // re-price basePriceSnapshot on an already-churned tenant and book a second MRR delta.
    await this.prisma.tenantSubscription.update({
      where: { tenantId: sub.tenantId },
      data: { cancelAtPeriodEnd: true, ...disarmedDowngrade() },
    });

    // SA-736r M5: the coupon columns never outlive their subscription - reset AFTER the cancel flag and the
    // downgrade disarm are written (own tx, Tenant lock first). The status CAS above already ran, so cancelling
    // a couponFull tenant books 0.
    await resetCouponState(
      { prisma: this.prisma, events: this.events },
      sub.tenantId,
      `stripe_${reason}`,
    );

    this.logger.log(`Subscription cancelled for tenant ${sub.tenantId} (${reason})`);

    // N3: best-effort admin notification, never blocks the cancellation above (a Stripe
    // webhook retry is deduped by BillingNotificationService's own idempotency claim).
    // BillingNotificationService never throws by contract — this try/catch is defense in
    // depth so a future change there can never turn a webhook 500 into a lost cancellation.
    try {
      await this.billingNotification.notifyCancelled(sub.tenantId);
    } catch (e) {
      this.logger.error(
        `N3 notifyCancelled threw unexpectedly for tenant ${sub.tenantId}`,
        e as Error,
      );
    }
  }

  /**
   * SA-775: a Stripe-side cancellation of a PRODUCTION tenant while automatic locks are paused. ACTIVE / SUSPENDED
   * tenants would have been moved to CANCELLED: that is skipped (ONE durable skip record per Stripe subscription,
   * so a webhook redelivery adds nothing) and the Stripe-side facts are recorded exactly as before (the flag, the
   * superseded downgrade, the coupon columns). Any other status was never going to be cancelled by this path, so it
   * takes the ordinary "not cancelled" branch. After an unpause the overdue cron or the scheduled-cancellation cron
   * finds the tenant again (cancelAtPeriodEnd stays armed); the webhook is not replayed.
   */
  private async holdStripeCancel(
    sub: { tenantId: string; stripeSubId?: string | null },
    status: string,
    reason: string,
  ): Promise<void> {
    if (status !== "ACTIVE" && status !== "SUSPENDED") {
      await this.dunning?.markCancelledWhilePaused(sub.tenantId);
      await resetCouponState(
        { prisma: this.prisma, events: this.events },
        sub.tenantId,
        `stripe_${reason}`,
      );
      this.logger.log(
        `Stripe ${reason} for tenant ${sub.tenantId}: status is not ACTIVE/SUSPENDED — left as is`,
      );
      return;
    }
    await recordAutoLockSkip(
      this.prisma,
      {
        tenantId: sub.tenantId,
        kind: "stripe_cancelled",
        key: sub.stripeSubId ?? sub.tenantId,
        wouldHaveSet: { status: "CANCELLED", from: status },
      },
      this.logger,
    );
    await this.prisma.tenantSubscription.update({
      where: { tenantId: sub.tenantId },
      data: { cancelAtPeriodEnd: true, ...disarmedDowngrade() },
    });
    await resetCouponState(
      { prisma: this.prisma, events: this.events },
      sub.tenantId,
      `stripe_${reason}`,
    );
    this.logger.log(
      `Stripe ${reason} for tenant ${sub.tenantId}: automatic locks are paused — recorded, not cancelled`,
    );
  }

  /** A platform-admin notice (the shared audit-feed channel); best-effort, never masks the throw that follows. */
  private async alertSubscriptionNotFound(
    sub: { tenantId: string; stripeSubId: string | null },
    eventId?: string,
  ): Promise<void> {
    const message =
      `Stripe event ${eventId ?? "(unknown)"}: subscription not found in this Stripe account/mode ` +
      `(${sub.stripeSubId ?? "?"}). The tenant was NOT changed and the event stays failed for retry.`;
    this.logger.error(`Tenant ${sub.tenantId}: ${message}`);
    try {
      await writeAdminNotice(this.prisma, {
        tenantId: sub.tenantId,
        action: AdminAuditAction.STRIPE_SUBSCRIPTION_NOT_FOUND,
        message,
        meta: { stripeEventId: eventId ?? null, stripeSubId: sub.stripeSubId },
      });
    } catch (e) {
      this.logger.error(
        `Tenant ${sub.tenantId}: the not-found notice could not be written`,
        e as Error,
      );
    }
  }

  /**
   * W-3090: Stripe took a cancellation back. A price saved meanwhile was not mailed, so the business is told as after its
   * own "keep": same mail, same claim (`version`: the row while it was cancelled), same record. Nothing new: no mail.
   */
  private async keptAtStripe(tenantId: string, version: Date): Promise<void> {
    // under the lock: a price save that still saw the cancellation has written its record by then
    const [owed, planName] = await underTenantPriceLock(tenantId, async () => {
      const row = await this.prisma.tenantSubscription.findUniqueOrThrow({
        where: { tenantId },
        include: { tenant: { select: { status: true } } },
      });
      // a waiting move's own mail tells its price: "You keep" would be wrong
      if (row.cancelAtPeriodEnd || row.downgradeToPlanKey) return [null];
      if (!["ACTIVE", "TRIAL"].includes(row.tenant.status)) return [null];
      const plan = await this.pricing.resolveTenantPricing(tenantId);
      const due = billingIntervalOf(row) === "year" ? plan.annual : plan.monthly;
      const after = { now: null, due };
      return [await owedPriceMail(this.prisma, row, after, { charged: true }), plan.planName];
    });
    if (!owed || owed === "failed" || !owed.onDay || !planName) return;
    const yearly = owed.interval === "year";
    const facts = { version, planName, price: owed.due, yearly, from: owed.onDay };
    const { status } = await this.billingNotification.notifyPlanKept(tenantId, facts);
    // a mail that failed leaves the price untold, so the next back office save tells it
    if (status === "sent")
      await this.events.emit(tenantId, BILLING_EVENTS.SUBSCRIPTION_RESUMED, {});
  }

  private async onSubscriptionUpdated(payload: any, eventId?: string): Promise<void> {
    const sub = await this.matchStripeSubscription(
      stripeRefId(payload?.id),
      payload?.customer,
      "customer.subscription.updated",
    );
    if (!sub) return;

    // F1 (a): the payload is only a pointer. A redelivered or reordered event carries the state of its own
    // moment (a stale cancel_at_period_end=true after a renewal would re-arm a cancel and lock a paying
    // tenant), so everything below is written from the subscription as Stripe has it NOW. A 404 is NOT read as
    // "deleted" (a wrong account / mode looks identical): ops is alerted, nothing is changed, and it THROWS so the
    // ledger event stays FAILED for retry; only a real customer.subscription.deleted event ends a subscription.
    // Any other error THROWS too (the webhook ledger retries); the payload is never a fallback.
    let subscription: any;
    try {
      subscription = await this.stripe.getSubscription(sub.stripeSubId as string);
    } catch (err) {
      if ((err as any)?.code === "resource_missing" || (err as any)?.statusCode === 404) {
        await this.alertSubscriptionNotFound(sub, eventId);
      }
      throw err;
    }

    // Update period dates and cancellation flag. The downgrade markers are cleared ONLY when
    // this event ARMS a cancellation (a cancellation supersedes a scheduled downgrade, as
    // cancel() rules): clearing them on every update would let an unrelated Stripe write (a
    // cycle roll, a price sync, an add-on item) silently drop a schedule the tenant made here.
    const period = await this.subscriptionPeriod(
      subscription,
      sub.tenantId,
      "customer.subscription.updated",
    );
    await this.prisma.tenantSubscription.update({
      where: { tenantId: sub.tenantId },
      data: {
        // #2436: items under dahlia, the top level for an older endpoint version; none ⇒ no write.
        ...(period ?? {}),
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
        ...(subscription.cancel_at_period_end === true ? disarmedDowngrade() : {}),
        // W-2917 P3: the free days were made longer or shorter at Stripe: the page and the mails follow
        ...(sub.nextChargeAt && subscription.trial_end
          ? { nextChargeAt: new Date(subscription.trial_end * 1000) }
          : {}),
      },
    });

    this.logger.debug(
      `Subscription updated for tenant ${sub.tenantId} — cancel_at_period_end: ${subscription.cancel_at_period_end}`,
    );

    // #2440 (SA-450): only `canceled` maps to a status (as deleted). past_due / unpaid write none —
    // grace stays with reconcileCanceledSubscriptions, reinstatement with invoice.payment_succeeded.
    if (subscription.status === "canceled") {
      await this.cancelFromStripe(sub, "subscription_canceled");
      return; // SA-736r M1: a canceled status skips the coupon sync - cancelFromStripe resets the columns
    }
    // SA-736r M3: adding or removing a discount fires this event; re-derive from Stripe, not the payload.
    await this.syncCoupon(sub.tenantId, sub.stripeSubId as string, "subscription_updated").finally(
      async () => {
        if (sub.cancelAtPeriodEnd && subscription.cancel_at_period_end === false)
          await this.keptAtStripe(sub.tenantId, sub.updatedAt).catch((e) =>
            this.logger.warn(`plan kept mail, tenant ${sub.tenantId}: ${e.message}`),
          );
      },
    );
  }

  // ─── Cron: reconcile Stripe-canceled subscriptions the webhook missed ─────

  /**
   * Runs every hour: the backstop for a missed `customer.subscription.deleted` webhook. An ACTIVE tenant whose
   * subscription period + grace is past is checked against Stripe; only `canceled` acts (A2: never for past_due /
   * unpaid, dunning owns non-payment), and it goes through cancelFromStripe, the webhook's own writer. Trial expiry
   * belongs to BillingCronService.expireTrials.
   */
  @LeaderCron(CronExpression.EVERY_HOUR, "billing.reconcileCanceledSubscriptions")
  async reconcileCanceledSubscriptions(): Promise<void> {
    return this.prisma.forSystem(
      "billing: reconcile canceled subscriptions across businesses",
      async () => {
        if (!this.stripe.isConfigured) return; // No billing = no suspension logic

        const now = new Date();
        const graceDeadline = overdueGraceDeadline(now);

        // Trial expiry is owned by BillingCronService.expireTrials() → READ_ONLY (not
        // SUSPENDED), so exports + sign-in keep working. This cron only handles overdue
        // Stripe payments below.

        // Overdue subscriptions (periodEnd + grace past, still ACTIVE, no recent payment)
        const overdueSubs = await this.prisma.tenantSubscription.findMany({
          where: overdueSubscriptionWhere(graceDeadline),
          include: { tenant: { select: { id: true, slug: true, class: true } } },
        });

        for (const sub of overdueSubs) {
          // Double-check with Stripe that the subscription is actually past-due or unpaid
          try {
            const stripeSub = await this.stripe.getSubscription(sub.stripeSubId!);
            // SA r-note 5 A2: ONLY `canceled` (a subscription the tenant ended). past_due / unpaid are payment-overdue
            // states and never suspend, in any BILLING_PAUSE_MODE: dunning owns non-payment (the 14-day grace, then
            // READ_ONLY + pay).
            if (stripeSub.status === "canceled") {
              // SA-934 §3: a missed customer.subscription.deleted webhook ends the same way a delivered one does - through
              // cancelFromStripe, the ONE writer of a Stripe-ended subscription (CANCELLED + stamp, one -MRR delta, the
              // disarmed downgrade, the coupon reset, one notice). SA-775 (row 381): while the rollout pause holds, a
              // PRODUCTION tenant is not cancelled; the skip record is claimed here first so a repeat hourly pass is quiet
              // (the hold path in cancelFromStripe rewrites cancelAtPeriodEnd, the downgrade and the coupon reset each call).
              if (!(await autoLockAllowed(this.autoLocks, sub.tenant, "stripe_cancelled"))) {
                const first = await recordAutoLockSkip(
                  this.prisma,
                  {
                    tenantId: sub.tenantId,
                    kind: "stripe_cancelled",
                    key: sub.stripeSubId as string,
                    wouldHaveSet: { status: "CANCELLED", from: "ACTIVE" },
                  },
                  this.logger,
                );
                if (!first) continue;
              }
              await this.cancelFromStripe(sub, "subscription_canceled_backstop");
            }
          } catch (err) {
            this.logger.error(
              `Failed to check Stripe subscription for tenant ${sub.tenantId}`,
              err,
            );
          }
        }

        if (overdueSubs.length > 0) {
          this.logger.log(`Suspension cron: ${overdueSubs.length} overdue subscriptions checked`);
        }
      },
    );
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /** Get billing info for a tenant (used by platform admin). */
  async getTenantBillingInfo(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        slug: true,
        name: true,
        status: true,
        plan: true,
        trialEndsAt: true,
      },
    });
    if (!tenant) throw new NotFoundException(`Tenant ${tenantId} not found`);

    const sub = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
    });

    return {
      tenant: {
        id: tenant.id,
        slug: tenant.slug,
        name: tenant.name,
        status: tenant.status,
        plan: tenant.plan,
        trialEndsAt: tenant.trialEndsAt,
      },
      subscription: sub
        ? {
            stripeCustomerId: sub.stripeCustomerId,
            stripeSubId: sub.stripeSubId,
            currentPlan: sub.currentPlan,
            periodStart: sub.periodStart,
            periodEnd: sub.periodEnd,
            cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
          }
        : null,
      stripeConfigured: this.stripe.isConfigured,
    };
  }
}

/** One admin send's cap: above the email transport's worst case (connection 10 s + greeting 10 s + socket 15 s). */
export const PAYMENT_FAILED_SEND_CAP_MS = 40_000;

/** A recipient address as the dedupe compares it. */
function normalizeRecipient(address: string): string {
  return address.trim().toLowerCase();
}

/** Rejects when `work` has not settled within `ms`; the send itself is not cancelled, only no longer awaited. */
function withSendCap<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cap = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`send not settled within ${ms} ms`)), ms);
  });
  return Promise.race([work, cap]).finally(() => clearTimeout(timer));
}
