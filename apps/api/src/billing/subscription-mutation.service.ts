import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { TenantStatusGuard } from "../tenant/tenant-status.guard";
import { fromCents, roundMoney, toCents } from "@routeflow/pricing";
import { PlanCatalogService, PlanVersionWithCatalog } from "./plan-catalog.service";
import { ProrationService } from "./proration.service";
import { SubscriptionService } from "./subscription.service";
import { EntitlementsService } from "./entitlements.service";
import { MeterService } from "./meter.service";
import { downgradeCustomerSentence, type DowngradeNoticeDetails } from "./downgrade-customer-note";
import { customerAllowanceOf } from "./addon-capacity";
import { BillingEventService } from "./billing-event.service";
import { StripeService } from "./stripe.service";
import { isStripeResourceMissing } from "./addon.service";
import {
  CheckoutAddonItem,
  checkoutAddonItems,
  checkoutAddonLineItem,
  isOwnedAddonItem,
} from "./stripe-addon-items";
import { ensureAddonProduct, stripeProductId } from "./stripe-product";
import { emitAddonDelta, lockTenantForLedger, bookAddonsOnCrossing } from "./addon-ledger";
import {
  addonCodeOf,
  addonRowMatches,
  addonRowWhere,
  billableAddonWhere,
  findAddonRow,
  isPricedBillableCandidate,
  isStripeBillableAddonRow,
  keepsTrialAddons,
} from "./addon-row";

// Kept importable from here: the MUST-1 predicate moved to the leaf module (addon-row.ts).
export { keepsTrialAddons };
import {
  ManualInvoiceNotice,
  writeAdminNotice,
  writeManualInvoiceNotice,
} from "./manual-invoice-notice";
import { isPayingRow } from "./mrr.service";
import { readCouponStateFromStripe } from "./coupon-state";
import { markNeedsReconcile } from "./needs-reconcile";
import { b58GuardRefusal } from "./b58-guard";
import {
  assertSubscribeNotAnnual,
  assertSubscribeNotYearlyRow,
  billingIntervalOf,
  SUBSCRIBE_YEARLY_PLAN_MESSAGE,
} from "./subscribe-cycle-guard";
import { withAdvisoryLock, LockTimeoutError, LockUnavailableError } from "../common/db-locks";
import {
  BILLING_EVENTS,
  findPlanDefinition,
  planRank,
  planKeyFromEnum,
  planKeyToEnum,
  normalizePlanKey,
  addonSkuCode,
  isSelfServiceAddon,
  isInviteOnlyPlanKey,
  PlanNotInCatalogError,
} from "./plan-catalog.constants";
import { addCycle, Cycle } from "./billing-math";
import { BillingNotificationService } from "./billing-notification.service";
import { OwnerAlertService, type PlanChangeKind } from "../email/owner-alert.service";
import { PlanTransitionConfigService } from "./plan-transition-config.service";
import { DunningService } from "./dunning.service";
import { AutoLockSwitchService } from "./auto-lock-switch.service";
import { autoLockAllowed, recordAutoLockSkip } from "./auto-lock-gate";
import { assertTenantNotPaymentOverdue, type OverdueEntryPoint } from "./payment-overdue";
import { billingPauseMode, paymentReinstatable } from "./dunning-config";
import { adminLockedRefusal } from "./admin-lock-refusal";
import { transitionToActiveTx, type PauseExit } from "./transition-to-active";
import { resolvePlanPrice } from "./plan-price";
import { liveTrialEnd } from "./trial-first-charge";
import {
  afterOwnMove,
  holdsPrice,
  holdsPriceFor,
  lacksPrice,
  onArrival,
  monthlyStep,
  overrideOn,
  priceOverrideOf,
  prorationAllowedFor,
  stepsDown,
  type SpecialPriceRow,
} from "./price-override";
import type { AddonBillingMode, PlanChangeAction } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { ADMIN_AUDIT_ENTITY, AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { randomUUID } from "crypto";
import {
  addonBillingModeOf,
  addonsLeavingInclusion,
  billLeavingAddonsAfterCommit,
  inclusionOf,
  manualPayContext,
  noPushCtx,
  readActiveRows,
  readEnteringInclusion,
  repriceAddonsLeavingInclusionTx,
  stopBillingIncludedAddonsTx,
  targetVersionFor,
  usd,
  type AddonSkuDef,
  type LeavingAddon,
  type LeavingBillOpts,
} from "./addon-inclusion";
import { addonCatalogInvalid } from "./addon-catalog-invalid";
import {
  addonAlreadyIncludedRefusal,
  addonOfferState,
  isCapacityAddon,
  type EffectiveByKey,
} from "./addon-adds-something";
import { EntitlementAuthority } from "./entitlement-authority.service";
import { FeaturePreviewService } from "./feature-preview.service";
import { FEATURE_REGISTRY } from "./feature-registry";
import { updateAddonRowTx, updateAddonRowsTx, upsertAddonRowTx } from "./tenant-addon-writer";
import {
  inclusionCatalogFor,
  pinPlanVersionTx,
  pricedAddonSku,
  resolvePlanVersionId,
  type CatalogAddonSku,
} from "./plan-version-pin";
import { dunningZone } from "./dunning-zone";
import { formatInZone } from "./subscription-billing-extras";
import { stripeSubscriptionPeriod } from "./stripe-period";
import {
  CUSTOM_PLAN_MESSAGE,
  OFF_LADDER_PLAN_MESSAGE,
  assertSelfServePlanDef,
  inviteOnlyRefusal,
} from "./self-checkout-plan-pick";
import { ScheduledPriceChangeService } from "./scheduled-price-change";
import { TENANT_PRICE_LOCK_SELF_SERVE_WAIT_MS, underTenantPriceLock } from "./price-lock";
import { CardFirstFlagService } from "./card-first-flag.service";
import { isLinkPending } from "./link-pending";
import {
  endStripeSubscriptionNow,
  finishCardBillingEnd,
  openCardBillingEndTx,
  releaseStripeSubscriptionTx,
  type CardBillingEnd,
} from "./end-card-billing";
import { expireOpenCheckoutSessions } from "./open-checkout-session";
import {
  planGateRefusal,
  selfServePlanGate,
  type PlanGateOp,
  type PlanGateOutcome,
} from "./self-serve-plan-gate";
import { beginStripeFirstPlanChange, planChangeArgs } from "./plan-change-flow";
import {
  assertTenantLivePaymentsAllowed,
  isLivePaymentsRefusal,
  recordLivePaymentsHeld,
} from "./live-payments-wall";

export interface SubscribeInput {
  planKey: string;
  cycle: Cycle;
  addons?: Array<{ sku: string; quantity?: number }>;
}

// The refusal texts (custom, invite-only, off-ladder) and the published-catalog check live in
// self-checkout-plan-pick.ts: subscribe and the card-first checkout pick share one copy of the rule.

/** Committing an UPGRADE or a DOWNGRADE writes `cancelAtPeriodEnd: false`, so a tenant who
 *  had cancelled must be told at the decision point that the cancellation is being called off. */
const CANCELLATION_REVOKED_WARNING =
  "A cancellation is pending — this change keeps your subscription active.";

/**
 * Read-only classification of what picking `planKey`/`cycle` would DO to an existing
 * subscription — the choose-plan UI's routing decision (upgrade vs. downgrade vs. plain
 * subscribe) computed server-side so the client never has to re-derive plan rank. Ranking
 * uses the server's `planRank` (never a client-side sortOrder).
 */
export interface PlanChangePreview {
  action: PlanChangeAction;
  /** Prorated charge due now — set only for UPGRADE; null otherwise. */
  proratedNow: number | null;
  /** CHECKOUT only (AUTOPAY-1 PR-1): the first full charge, the anchor the checkout session would use; the quote sends null otherwise. */
  firstChargeAt?: Date | null;
  /** CHECKOUT only (AUTOPAY-1 PR-1, C3): the plan's monthly the pick session bills (BillingService.checkoutPickLines); null otherwise. */
  monthly?: number | null;
  /** When a scheduled DOWNGRADE takes effect (period end); null otherwise. */
  effectiveAt: Date | null;
  /** For UPGRADE: the renewal date is unchanged (instant, same-period application). */
  keepsRenewalAt: Date | null;
  /** The plan the tenant is on, NORMALIZED (a stored legacy alias resolves to its current
   *  key) — so the chooser marks the right card as "your plan" for an alias tenant, whose
   *  stored key (BUSINESS) never matches a listed catalog key (SCALE). Null when there is
   *  nothing to change from. */
  fromPlanKey: string | null;
  /** W-2917 P3: SUBSCRIBE with days left in the trial: the pick keeps the trial, and the card comes after it. */
  keepsTrial?: boolean;
  /** Set for an edge case worth surfacing (e.g. a cycle switch, or a pending
   *  schedule KEEP_CURRENT would cancel), never a hard block. */
  warning?: string;
  /** B1371: ALWAYS false (no plan has a seat limit; a downgrade never touches a login). Kept for one release
   *  because the web and the e2e suite still read it; remove it later. It was TRUE only when the old
   *  DOWNGRADE seat-cap check found the team over the target plan's `seatsIncluded`, and the chooser's
   *  acknowledgement keyed on it, never on `warning` (which composes unrelated notices). */
  seatAckRequired: boolean;
  /** W-3058: what this business pays for the picked plan each cycle when a special price counts on it; null = the list price. */
  ownPrice?: number | null;
  /** UPGRADE only (SA-786): the add-ons the target plan newly includes - free from commit, still ON. */
  includedAddons?: { sku: string; name: string }[];
  /** DOWNGRADE only (SA-786): the add-ons the target plan stops including - billed at the catalog price. */
  repricedAddons?: { sku: string; name: string; monthlyPrice: number }[];
}

/** What a special price comes to each cycle on `planKey`; null when that plan is at its list price. */
function ownFigure(row: SpecialPriceRow | null, planKey: string, cycle: Cycle): number | null {
  const own = overrideOn(row, planKey);
  if (cycle !== "ANNUAL") return priceOverrideOf(row, planKey);
  const price = own && resolvePlanPrice({ monthlyPrice: 0 }, own);
  return price?.ok ? price.annual : null;
}

const ADMIN_ONLY_ADDON_MESSAGE =
  "This add-on is enabled by RouteFlow for your workspace — contact support";

/** Fixed tenant-facing copy for the self-serve add-on billing paths — never a Stripe/internal message. */
const ADDON_ENABLE_BILLING_FAILED =
  "We couldn't turn this add-on on because billing didn't go through. Nothing was changed. Please try again.";
const ADDON_DISABLE_BILLING_FAILED =
  "We couldn't turn this add-on off because billing didn't go through. It is still on. Please try again.";
/** The retryable 409 copy when another change to this account's plan is still in flight. */
const UPGRADE_BUSY =
  "Your plan is already being changed. Please wait a moment, then check your plan before trying again.";
const ADDON_ANNUAL_NOT_SUPPORTED =
  "Add-ons can't be added to an annual plan online yet. Please contact support.";

/** Deleting a checkout add-on item nothing owns: credit the unused time, fail the webhook on a Stripe error. */
const STRICT_PRORATED = { prorate: true, rethrow: true } as const;
/** The audit reason of a stranded card item removed (or stuck) on the admin-only skip path (G1a). */
const STRANDED_ITEM_REASON = "stranded after a skipped admin-only bill";
/** The audit reason of an unheld card item the sweep spared for its age (G1a). */
const SPARED_ITEM_REASON = "spared: younger than 10 minutes";
/**
 * G1a: the stranded-item sweep only touches an item Stripe created more than this long ago. The checkout
 * create -> claim path and the plan-change bill both create an item and claim it a moment later; an item younger
 * than this may be mid-claim in a concurrent delivery and must not be removed. Such an unheld item is never
 * silent: the tenant is flagged for reconcile and one notice names it (`flagSparedYoungItems`), so a real strand
 * that no later delivery revisits still reaches a human.
 */
export const STRANDED_ITEM_MIN_AGE_SECONDS = 600;

/** SA-786: a row still owed a card item after a plan move: active, non-comp, quantity 1, $0, no item. */
function isLeavingDue(
  tenantId: string,
  cur:
    | {
        tenantId: string;
        active: boolean | null;
        isComp: boolean | null;
        stripeItemId: string | null;
        priceSnapshot: unknown;
        quantity: number;
      }
    | null
    | undefined,
): boolean {
  return !!(
    cur &&
    cur.tenantId === tenantId &&
    cur.active &&
    !cur.isComp &&
    cur.stripeItemId == null &&
    Number(cur.priceSnapshot ?? 0) === 0 &&
    cur.quantity === 1
  );
}

const ADDON_RAISE_UNBILLED_ROW =
  "This add-on isn't billed on your subscription yet (it was set up before online billing, or while a promotion covered it), so its quantity can't be raised here. Please contact support.";
/** M11: the enable body's `expectedQuantity` no longer matches what is stored (nothing was changed). */
const ADDON_QUANTITY_CHANGED_MESSAGE =
  "This add-on's quantity changed since you loaded the page, so nothing was changed. Check the new total and try again.";
const ADDON_QUANTITY_NOT_INCREASED_MESSAGE =
  "A buy-more has to raise the quantity above what you have now, so nothing was changed.";
const ADDON_NOT_STACKABLE_MESSAGE = "This add-on can only be turned on once per workspace.";

/**
 * A refusal of a self-serve add-on enable: a fixed machine code plus fixed tenant-facing copy. The
 * enable call throws it as a 409 body (`{ code, message }`) and `GET /billing/proration-preview`
 * returns the SAME object as `refusal`, so the confirm sheet can never promise what enable refuses.
 */
export interface AddonRefusal {
  code: string;
  message: string;
  /** B1102: set with `sku` + `value` when the add-on's catalog `includedAtPlan` names no plan. */
  reason?: "CATALOG_INVALID";
  sku?: string;
  value?: string;
}

const ADDON_ANNUAL_REFUSAL: AddonRefusal = {
  code: API_ERROR_CODES.ADDON_ANNUAL_NOT_SUPPORTED,
  message: ADDON_ANNUAL_NOT_SUPPORTED,
};

/** SA-693: the fixed refusal of a tenant's quantity change on an ACTIVE comp row. */
const ADDON_COMP_REFUSAL: AddonRefusal = {
  code: API_ERROR_CODES.ADDON_COMP_MANAGED_BY_SUPPORT,
  message:
    "This add-on was set up for you by support, so its quantity can't be changed here. Please contact support.",
};

/** M11: the fixed refusal of a raise on an ACTIVE row that no Stripe item bills (the enable call and the preview agree). */
const ADDON_RAISE_UNBILLED_REFUSAL: AddonRefusal = {
  code: API_ERROR_CODES.ADDON_RAISE_UNBILLED_ROW,
  message: ADDON_RAISE_UNBILLED_ROW,
};

/** The fixed refusal for an add-on the tenant's plan already bundles (F3). */
function addonIncludedRefusal(addonName: string): AddonRefusal {
  return {
    code: API_ERROR_CODES.ADDON_INCLUDED_IN_PLAN,
    message: `${addonName} is already included in your plan.`,
  };
}

const refusalException = (r: AddonRefusal) => new ConflictException({ ...r });

/**
 * The ONE annual predicate for self-serve add-ons (enable of a new item AND a quantity raise on a
 * billed row both use it, and so does the preview): the tenant is billed through a live Stripe
 * subscription whose interval is not monthly. Interval = `billingInterval`, else the cycle.
 */
function isAnnualStripeBilled(
  mode: AddonBilling,
  sub: {
    stripeSubId?: string | null;
    billingInterval?: string | null;
    cycle?: string | null;
  } | null,
): boolean {
  if (mode !== "STRIPE" || !sub?.stripeSubId) return false;
  return billingIntervalOf(sub) !== "month";
}

/**
 * How a tenant's self-serve add-on is billed (owner rulings 2026-10-03):
 *  - STRIPE:   a Stripe subscription item (Stripe configured AND a `stripeSubId`).
 *  - MANUAL:   an `externalPayment` tenant the owner invoices by hand — on at the CATALOG price, counted as
 *              revenue, no Stripe call, and the platform is told to add it to the next manual invoice.
 *  - UNBILLED: a free pilot (no subscription / no `stripeSubId`), Stripe not configured, or a live
 *              Stripe subscription with `couponFull` (a 100% coupon, B1079) — on, priced 0, books no
 *              revenue, no Stripe item.
 */
export type AddonBilling = AddonBillingMode;

/**
 * Subscription state MUTATIONS (Plans & Billing Phase 4). Owns the tenant's
 * entitlement state — plan, add-ons, cycle, schedule — and emits a BillingEvent for
 * every transition (the MRR source of truth). Every emitted `amountDelta` is a signed
 * CHANGE to the monthly run-rate, so the Phase-6 rollup = Σ amountDelta. State-write
 * and audit-emit are wrapped in ONE transaction (all-or-nothing). Upgrades apply
 * INSTANTLY (prorated); downgrades + cancels are SCHEDULED at period end (applied by
 * the Phase-5 cron); disabling an add-on keeps its row (history read-only, never deletes).
 * subscribe() REFUSES an ACTIVE, same-cycle pick (B58): a different rank belongs on
 * upgrade()/downgrade(), which apply/schedule correctly instead of resetting the period, and
 * the same rank is the plan the tenant already has (under a renamed key) — nothing to change.
 * planChangePreview() is the read-only classifier the choose-plan quote uses to route between
 * those and resume() (KEEP_CURRENT), and it compares NORMALIZED plan keys, so a legacy alias
 * reads as the plan it was renamed to. At most ONE transition is ever armed: every committing
 * path here clears the markers the others write — as do platform-admin's plan writers and the
 * Stripe webhook writers (platform-admin.service.ts, billing.service.ts).
 *
 * Payment rails (Stripe card capture) are orthogonal (BillingService/StripeService);
 * this service owns the internal entitlement state.
 */
/**
 * AUTOPAY-1 PR-G / W2: the ONE 503 for a card-first switch that cannot be read when the pick would go to Checkout. The plan
 * gate and the quote both throw it; nothing copies its words (SA-C 7307573633).
 */
export function cardFirstUnavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException({
    code: API_ERROR_CODES.CARD_FIRST_UNAVAILABLE,
    message: "Couldn't change your plan right now. Nothing was changed. Try again in a moment.",
  });
}

@Injectable()
export class SubscriptionMutationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly catalog: PlanCatalogService,
    private readonly proration: ProrationService,
    private readonly subscription: SubscriptionService,
    private readonly entitlements: EntitlementsService,
    private readonly events: BillingEventService,
    private readonly tenantStatus: TenantStatusGuard,
    // STRIPE-CANCEL-1: cancel()/resume() must tell Stripe about a self-serve schedule change
    // for a row provisioned via a super-admin checkout link (stripeSubId set) — otherwise the
    // Stripe subscription keeps invoicing after our local cancellation. Already provided by
    // BillingModule; no module change needed.
    private readonly stripe: StripeService,
    private readonly billingNotification: BillingNotificationService,
    // Lane B A2b: downgrade -> snapshot the tenant's feature config, upgrade -> restore it, INSIDE
    // the same transaction as the plan write (live flag entitlements.configSnapshot, default off).
    private readonly planTransition: PlanTransitionConfigService,
    // R1 option B: `resume()` undoes a pre-renewal downgrade price push.
    @Optional() private readonly scheduledPrice?: ScheduledPriceChangeService,
    // SA-733r7 PR-B3: a paused tenant that cancels lands on READ_ONLY(subscription_cancelled); exits clear the pause.
    @Optional() private readonly dunning?: DunningService,
    // SA-775: the rollout pause also holds a tenant admin's own immediate trial-cancel lock.
    @Optional() private readonly autoLocks?: AutoLockSwitchService,
    // SA-774: the dark platform switch for the card-first gate (absent or off = today's behaviour).
    @Optional() private readonly cardFirst?: CardFirstFlagService,
    // W1 (COPY 2q): the owner's "plan change, no card" mail. Last and optional, like `dunning`, because many specs build this
    // service by position; owner-alert-routes.spec.ts pins that the real module graph supplies it.
    @Optional() private readonly ownerAlerts?: OwnerAlertService,
    // SA-1099 §6 (WP5) + B554: the ONE evaluation point for "does this workspace already hold what the SKU grants" and
    // "are the SKU's registry `requires` met", and the resolver cache an enable/disable must clear. Last and optional,
    // like `ownerAlerts`; EntitlementsModule provides it (pinned by a wiring spec).
    @Optional() private readonly authority?: EntitlementAuthority,
    // SA-1099 A-3 note 2 (F-WP5-1): `subscribe` judges a self-serve add-on on the TARGET plan, whose `effective` answer
    // is the preview's `after` side. Last and optional, like `authority`; EntitlementsModule provides it. Absent, the
    // check warns and the sale goes ahead (never refuse on a guess).
    @Optional() private readonly preview?: FeaturePreviewService,
    // B1371: the customer count the downgrade preview and notice compare to the target's allowance (the meter's own
    // where-clause, never a copy). Last and optional; EntitlementsModule provides it. Absent, the customer line is omitted.
    @Optional() private readonly meter?: MeterService,
  ) {}

  private readonly logger = new Logger(SubscriptionMutationService.name);

  /**
   * SA-1547 PR-5 (M1): after a PAID plan pick committed (the settled checkout apply moved the plan, its version and the
   * tenant's plan), drop the caches a plan change drops: entitlements, the feature resolver and the tenant-status guard. The
   * same calls subscribe and upgrade make; the plan-transition caches are dropped by the caller while that flag is on.
   */
  invalidatePlanCaches(tenantId: string): void {
    this.entitlements.invalidate(tenantId);
    this.authority?.invalidate(tenantId);
    this.tenantStatus.invalidate(tenantId);
  }

  /**
   * W1 (COPY 2q, PLAN F24): after a plan change COMMITTED, tell the owner when this account has no card. Each caller decides
   * from the row it read first whether the call changed anything, so a repeat sends nothing; the alert service itself sends
   * only for an ACTIVE account with no Stripe subscription. Never throws and never fails the change.
   */
  private async alertNoCard(tenantId: string, kind: PlanChangeKind): Promise<void> {
    try {
      await this.ownerAlerts?.planChangeNoCard(tenantId, kind);
    } catch (e) {
      this.logger.warn(
        `owner alert "${kind}" for tenant ${tenantId} threw: ${(e as Error)?.message ?? e}`,
      );
    }
  }

  /**
   * SA-774 (card first, then active): the ONE gate every self-serve plan entry point runs first. Off (the
   * default) it does nothing. On, a card payer proceeds, a payment in flight / manual pay / wrong entry point is
   * refused with a coded 409, and a card-less tenant is sent to Checkout. The Checkout builder lands in a later
   * chunk, so until then a card-less pick is refused rather than switched instantly; the flag must stay off until
   * that chunk ships.
   */
  private async enforceCardFirst(tenantId: string, op: PlanGateOp): Promise<void> {
    // AUTOPAY-1 PR-G: an unreadable flag still runs the gate; only its Checkout op is refused (below).
    const flag = this.cardFirst ? await this.cardFirst.read() : "off";
    if (flag === "off") return;
    const outcome = await this.planGateOutcome(tenantId, op);
    if (!outcome) return; // no tenant: the caller's own not-found handling owns this
    if (flag === "unknown") {
      // Checkout is the op that would make a card-less business ACTIVE for free; the rest answer as the flag off.
      if (outcome.kind !== "CHECKOUT") return;
      this.logger.error(
        `card-first flag unreadable: refused ${op} for tenant ${tenantId} (would activate with no card)`,
      );
      throw cardFirstUnavailable();
    }
    if (outcome.kind === "PROCEED") return;
    if (outcome.kind === "REFUSE") throw planGateRefusal(outcome.code);
    throw planGateRefusal(API_ERROR_CODES.CHOOSE_PLAN_AT_CHECKOUT);
  }

  /**
   * `selfServePlanGate`'s outcome for this tenant's `op`, from the facts it reads (status, card subscription, manual pay,
   * a payment in flight); null when there is no tenant. It reads no switch: `enforceCardFirst` and the quote's route
   * (AUTOPAY-1 PR-1, settings-billing.controller.ts) each check card-first first.
   */
  async planGateOutcome(tenantId: string, op: PlanGateOp): Promise<PlanGateOutcome | null> {
    const [tenant, sub] = await Promise.all([
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, readOnlyReason: true, trialEndsAt: true },
      }),
      this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        select: { stripeSubId: true, externalPayment: true },
      }),
    ]);
    if (!tenant) return null;
    const facts = {
      stripeSubId: sub?.stripeSubId ?? null,
      externalPayment: sub?.externalPayment ?? false,
    };
    const linkPending = await isLinkPending(this.prisma, tenantId, facts.stripeSubId);
    const trialLive = liveTrialEnd(tenant, new Date()) != null;
    return selfServePlanGate({ ...tenant, trialLive }, facts, linkPending, op);
  }

  /** SA-733r M1: a tenant that owes an overdue invoice gets 409 PAYMENT_OVERDUE on every plan-mutation entry point. */
  private assertNotOverdue(tenantId: string, entryPoint: OverdueEntryPoint): Promise<void> {
    return assertTenantNotPaymentOverdue(
      { prisma: this.prisma, stripe: this.stripe, logger: this.logger },
      tenantId,
      entryPoint,
      billingPauseMode(),
    );
  }

  /**
   * The plan the tenant is changing FROM. `TenantSubscription.planKey` is nullable — a
   * subscription that predates plans-as-data carries its plan only in the legacy
   * `Tenant.plan` enum — so resolve it the way `entitlements.service` and
   * `platform-pricing.service` already do before ranking. Reading `planKey` alone reads a
   * legacy row as "no plan at all" and drops it onto subscribe()'s period-resetting path,
   * which is the exact harm the B58 guard exists to prevent. Null only when there is neither
   * a subscription planKey nor a loaded tenant row — `Tenant.plan` is non-nullable
   * (`@default(STARTER)`), so a loaded tenant always resolves to a key. Callers must NOT use
   * its nullness as a "has a subscription" check: that is `sub.planKey` (plus the tenant's
   * status for a legacy row that carries its plan only in the enum).
   */
  private resolveFromPlanKey(
    subPlanKey: string | null | undefined,
    tenantPlan: string | null | undefined,
  ): string | null {
    return normalizePlanKey(subPlanKey) ?? (tenantPlan ? planKeyFromEnum(tenantPlan) : null);
  }

  /** W-3058: does this business hold a special monthly price for exactly `planKey`? Then a plan with no list price may be picked too. */
  private async holdsPriceOn(tenantId: string, planKey: string): Promise<boolean> {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        plan: true,
        subscription: {
          select: {
            planKey: true,
            priceOverrideMonthly: true,
            priceOverrideAnnual: true,
            priceOverridePlanKey: true,
          },
        },
      },
    });
    const sub = tenant?.subscription;
    return holdsPriceFor(sub, this.resolveFromPlanKey(sub?.planKey, tenant?.plan), planKey);
  }

  /** Log and throw a B58 refusal. A handled 4xx is otherwise invisible — SentryExceptionFilter
   *  captures >= 500 only and there is no access log — so a money-path refusal logs like
   *  addon.guard.ts's denials. */
  private refuseB58(
    tenantId: string,
    fromKey: string | null,
    input: SubscribeInput,
    refusal: { sameRank: boolean; message: string },
  ): never {
    this.logger.warn(
      `B58 guard refused subscribe tenant=${tenantId} from=${fromKey} to=${input.planKey} cycle=${input.cycle} sameRank=${refusal.sameRank}`,
    );
    throw new ConflictException(refusal.message);
  }

  private planMonthly(version: PlanVersionWithCatalog, planKey: string | null | undefined): number {
    if (!planKey) return 0;
    const d = findPlanDefinition(version.definitions, planKey);
    return d?.monthlyPrice != null ? Number(d.monthlyPrice) : 0;
  }

  /**
   * Commit a subscription / convert a trial by picking a plan (+ optional add-ons). W-1338: the whole change runs
   * under the `tenant-price` lock (like upgrade), so the open payment link is closed and the plan is written with
   * no Pay now able to open a session at the old terms in between.
   */
  async subscribe(tenantId: string, input: SubscribeInput, actorId?: string) {
    assertSubscribeNotAnnual(input.cycle);
    // The card-first gate runs BEFORE the tenant-price lock (never re-take it inside).
    await this.enforceCardFirst(tenantId, "subscribe");
    await this.assertNotOverdue(tenantId, "subscribe");
    return underTenantPriceLock(tenantId, () => this.subscribeLocked(tenantId, input, actorId), {
      waitMs: TENANT_PRICE_LOCK_SELF_SERVE_WAIT_MS,
      busyMessage: UPGRADE_BUSY,
    });
  }

  private async subscribeLocked(tenantId: string, input: SubscribeInput, actorId?: string) {
    const version = await this.catalog.getPublishedCatalog();
    // Unknown, custom, invite-only (S5/WP3a: never this self-service surface) and off-ladder (B218: a 400, not a 500
    // from planKeyToEnum() below) keys are refused: the ONE check, shared with the card-first checkout pick.
    const def = assertSelfServePlanDef(
      version,
      input.planKey,
      undefined,
      await this.holdsPriceOn(tenantId, input.planKey), // W-3058
    );
    const quote = await this.proration.quote({
      planKey: input.planKey,
      cycle: input.cycle,
      addons: input.addons,
    });

    // Pre-tx state — used ONLY for validation (the B58 guard below) and transition planning
    // (fromKey feeds `preparedTransition`). F1 (pre-merge review, SA-277/277b): NEVER a source
    // for a ledger amount — wasPaying / oldPlanMonthly / the prior add-on snapshots are re-read
    // UNDER the tenant lock inside the transaction below, because a concurrent committed write
    // (e.g. platform-admin's `activateManualSubscription`) between this read and the tx could
    // otherwise book against a stale baseline (double-booking the base price and any add-on
    // that write already priced).
    const [tenant, priorSub] = await Promise.all([
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, plan: true, class: true, deletedAt: true, readOnlyReason: true },
      }),
      this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        select: { planKey: true, cycle: true, periodEnd: true, billingInterval: true },
      }),
    ]);
    // #2583 / SA-513: a deleted tenant is refused before the transaction.
    if (!tenant || tenant.deletedAt) throw new NotFoundException("Tenant not found");
    // SA-832 / 453: a lock an admin set (or a CANCELLED tenant) is never lifted by a subscription pick - refused here,
    // BEFORE any Stripe side effect below (the add-on item removal), and again under the lock. See paymentReinstatable.
    if (!paymentReinstatable(tenant.status, tenant.readOnlyReason)) {
      this.logger.warn(
        `subscribe refused tenant=${tenantId}: status ${tenant.status}${tenant.readOnlyReason ? ` (${tenant.readOnlyReason})` : ""} is not payment-reinstatable`,
      );
      throw adminLockedRefusal();
    }
    // SA-1347: a yearly row is never changed by subscribe() (A5), refused before any Stripe side effect
    // below, and again under the lock.
    assertSubscribeNotYearlyRow(priorSub);

    // The plan we are changing FROM — resolved through the legacy enum, so a subscription
    // predating plans-as-data (planKey NULL) is ranked instead of read as "no plan".
    const fromKey = this.resolveFromPlanKey(priorSub?.planKey, tenant.plan);

    // B58 (see b58-guard.ts): the fast refusal on the pre-tx read. #2189 / SA-389: the SAME
    // guard runs again inside the transaction on the rows re-read under the tenant lock.
    const refusal = b58GuardRefusal({
      status: tenant.status,
      fromKey,
      sub: priorSub,
      toPlanKey: input.planKey,
      toCycle: input.cycle,
    });
    if (refusal) this.refuseB58(tenantId, fromKey, input, refusal);

    const now = new Date();
    const periodEnd = addCycle(now, input.cycle);

    const skuByCode = new Map(version.addonSkus.map((s) => [s.sku, s]));

    // Reconcile desired (from input) against prior-active add-ons. This is the same
    // TENANT_ADMIN self-service surface as enableAddon(), so an admin-only ("ships dark")
    // SKU is a 403 here too — otherwise subscribe() is a back door around that gate.
    const desired = new Map<string, number>();
    for (const a of input.addons ?? []) {
      if (!skuByCode.has(a.sku)) continue;
      if (!isSelfServiceAddon(a.sku)) throw new ForbiddenException(ADMIN_ONLY_ADDON_MESSAGE);
      desired.set(a.sku, Math.max(1, Math.trunc(a.quantity ?? 1)));
    }
    // SA-1099 A-3 note 2 (F-WP5-1): each self-serve add-on is judged on the plan this call lands on, with the same two
    // refusals, codes and sentences as `enableAddon`, BEFORE any Stripe call, lock or write below. The first refusal is
    // the one 409. A SKU the target plan bundles is `ADDON_INCLUDED_IN_PLAN`; one it already serves (courtesy, an
    // override, another SKU) is `ADDON_ALREADY_INCLUDED`.
    //
    // SA-1099 A-5: only a NEW line is judged. A SKU the workspace already holds an active row for is a keep, and goes to
    // the reconcile below exactly as before (an included row stays on at $0; a Stripe-held one is refused by the locked
    // re-read, PLAN_CHANGE_ADDONS_CHANGED). "Held" is read from this method's own prior-active read, the one the dropped
    // items use, so there is no second query; the locked re-read still catches a row that vanishes before the lock.
    const priorActive: any[] =
      keepsTrialAddons(tenant) && desired.size === 0
        ? []
        : await this.prisma.tenantAddon.findMany({ where: { tenantId, active: true } });
    const heldCodes = new Set(priorActive.map((row: any) => addonSkuCode(row)));
    for (const code of desired.keys()) {
      if (heldCodes.has(code)) continue;
      const judged = await this.judgeAddon(tenantId, skuByCode.get(code)!, version, input.planKey);
      if (judged.refusal) throw refusalException(judged.refusal);
      const held = await this.heldStateRefusal(tenantId, judged.def, {
        asPlan: { planKey: input.planKey, versionId: version.id },
      });
      if (held) throw refusalException(held);
    }

    // W-1338 L14: under the tenant-price lock; close the open payment link (completion writes planKey from its metadata).
    await expireOpenCheckoutSessions({ prisma: this.prisma, stripe: this.stripe }, tenantId);
    const transition = {
      tenantId,
      fromPlanKey: fromKey,
      toPlanKey: input.planKey,
      toPlanVersionId: version.id,
      actor: { id: actorId ?? null },
    };
    // Read the catalog BEFORE the transaction (pool starvation) — see PlanTransitionConfigService.
    const preparedTransition = await this.planTransition.prepare(transition);

    // B1: a self-serve add-on this subscribe() drops (a cycle switch on /choose-plan sends no add-ons)
    // is disabled below, but its Stripe item would keep billing and a later re-enable would add a
    // SECOND one. Remove the billed items FIRST (Stripe-first, exactly like disableAddon); a Stripe
    // failure refuses the whole subscribe before anything is written. Read pre-tx (no tx held open
    // across a network call); the locked re-read below refuses, retryably, if a billed row appeared.
    // SA-690: a TRIAL keeps its add-ons across the plan pick (see `toDisable` below) — and so does a lapsed
    // one (MUST-1, `keepsTrialAddons`) — so nothing is dropped and no item is removed for it.
    const droppedBilled = (keepsTrialAddons(tenant) ? [] : priorActive)
      .map((row: any) => ({ row, code: addonSkuCode(row) }))
      .filter(
        (x: any) =>
          x.code != null &&
          !desired.has(x.code) &&
          isSelfServiceAddon(x.code) &&
          !x.row.isComp &&
          x.row.stripeItemId,
      );
    for (const { row, code } of droppedBilled) {
      await this.removeStripeAddonItem(tenantId, code as string, row.stripeItemId);
    }
    const removedItemIds = new Set(droppedBilled.map((x: any) => x.row.stripeItemId as string));

    const exitBox: { exit: PauseExit | null } = { exit: null };
    // SA-787 C3: STRIPE rows an inclusion change prices; billed AFTER the commit below.
    let leavingToBill: LeavingAddon[] = [];
    let tenantLabelForNotice = tenantId;
    await this.prisma.$transaction(async (tx) => {
      // B865 / SA-277 FIX-2 (house lock order): tenant row lock FIRST, before any
      // subscription/add-on read or write in this tx.
      await lockTenantForLedger(tx, tenantId);

      // F1 (pre-merge review, SA-277/277b): re-read the paying-set inputs AND the before-state
      // for every ledger booking below UNDER this lock — never from the pre-tx snapshot above.
      // A concurrent tx (e.g. platform-admin `activateManualSubscription`) that commits between
      // the pre-tx read and this lock is now fully visible here, so it can never be double-booked.
      const [lockedTenant, lockedSub, lockedAddons] = await Promise.all([
        tx.tenant.findUnique({
          where: { id: tenantId },
          select: {
            status: true,
            plan: true,
            class: true,
            deletedAt: true,
            name: true,
            slug: true,
            readOnlyReason: true,
            planVersionId: true,
            trialEndsAt: true,
          },
        }),
        tx.tenantSubscription.findUnique({
          where: { tenantId },
          // #2189: planKey/cycle/periodEnd feed the B58 re-check under the lock. #2223 / SA-444c: the
          // negotiated fee this subscribe() must keep; #2460 / SA-464 (2): the stored snapshot the
          // ledger nets against.
          select: {
            planKey: true,
            planVersionId: true,
            cycle: true,
            periodEnd: true,
            billingInterval: true, // SA-1347: the yearly-row re-check under the lock
            priceOverrideMonthly: true,
            priceOverrideAnnual: true,
            priceOverridePlanKey: true,
            basePriceSnapshot: true,
            stripeSubId: true,
            externalPayment: true,
            // SA-736r M2: a coupon-unbilled row is never in the paying set.
            couponFull: true,
          },
        }),
        tx.tenantAddon.findMany({ where: { tenantId, active: true } }),
      ]);
      if (!lockedTenant) throw new NotFoundException("Tenant not found");
      // SA-832 / 453: the same predicate on the row re-read UNDER the tenant lock - an admin who locked the tenant
      // between the pre-tx read and here is honoured; nothing has been written yet.
      if (!paymentReinstatable(lockedTenant.status, lockedTenant.readOnlyReason)) {
        throw adminLockedRefusal();
      }
      const lockedFromKey = this.resolveFromPlanKey(lockedSub?.planKey, lockedTenant.plan);
      // #2189 / SA-389 (2): prepare(transition) ran pre-tx (pool reasons) on `fromKey`; if the
      // plan moved before this lock, the prepared transition is stale — refuse, retryable, with
      // nothing written (the caller re-runs subscribe(), which re-prepares). Both keys are
      // normalized by resolveFromPlanKey, so a legacy alias never reads as a change.
      if (lockedFromKey !== fromKey) {
        throw new ConflictException({
          code: API_ERROR_CODES.PLAN_CHANGED_DURING_SUBSCRIBE,
          retryable: true,
          message: "Your plan changed while this was being processed — please try again.",
        });
      }
      // SA-1347: the yearly-row refusal again, on the row re-read under the lock, before any write.
      assertSubscribeNotYearlyRow(lockedSub);
      // #2189 / SA-389 (1): the B58 guard again, on the LOCKED rows, before any write.
      const lockedRefusal = b58GuardRefusal({
        status: lockedTenant.status,
        fromKey: lockedFromKey,
        sub: lockedSub,
        toPlanKey: input.planKey,
        toCycle: input.cycle,
      });
      if (lockedRefusal) this.refuseB58(tenantId, lockedFromKey, input, lockedRefusal);
      // #2189 / SA-389 (3): one source — a trial converted concurrently is not converted again.
      const wasTrial = lockedTenant.status === "TRIAL";
      // W-2917 P3: with days left, a pick changes the plan and nothing else: the trial and its end stay until a card or a
      // recorded payment arrives. No period, no conversion, nothing booked, add-ons free as they are in any trial.
      const keepsTrial = liveTrialEnd(lockedTenant, now) != null;
      // Same paying-set basis as before (isPayingRow — class/deletedAt gate it too), now read
      // from the LOCKED row instead of the pre-tx one.
      const lockedCouponFull = lockedSub?.couponFull ?? false;
      const wasPaying = isPayingRow(lockedTenant, lockedSub?.planKey ?? null, lockedCouponFull);
      // Coming from a NON-paying status (READ_ONLY / SUSPENDED / CANCELLED / TRIAL) the tenant
      // still carries its old planKey but contributes 0 to the run-rate — so re-entry is a full
      // +base delta, mirroring the negative delta emitted when access ended (billing-cron
      // applyScheduledCancellations). Only an already-ACTIVE tenant nets against its old plan.
      // A row with a NULL planKey is excluded from `MrrService`'s snapshot the same way
      // (`planKey: { not: null }`) — e.g. a manual platform-admin activation — so it too
      // contributes 0 and writing a planKey onto it books the full base, even though
      // `lockedFromKey` resolves through the legacy enum for ranking.
      // #2460 / SA-464 (2): an ACTIVE row nets against what the MRR snapshot counted — its STORED
      // basePriceSnapshot (NULL ⇒ 0) — never the catalog price of the plan it holds.
      // #2583 / SA-513: the SAME paying predicate on both sides — a non-PRODUCTION or deleted row
      // was never counted (before = 0) and never will be after (after = 0), whatever its status.
      const oldPlanMonthly = wasPaying ? Number(lockedSub?.basePriceSnapshot ?? 0) : 0;
      const isPaying = isPayingRow(
        { ...lockedTenant, status: keepsTrial ? lockedTenant.status : "ACTIVE" },
        input.planKey,
        lockedCouponFull,
      );
      // #2188 / SA-385 (3): a code's prior is the SAME row findAddonRow re-activates below — the
      // oldest active row matching the shared predicate — so the ledger nets against that row.
      const byAge = [...lockedAddons].sort(
        (a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0),
      );
      // SA-693: an ACTIVE comp is a platform grant, not the tenant's to drop or re-price. A plan
      // choice / cycle switch (which sends no add-ons) must never remove it, and naming it in addons[]
      // must not turn it into a billable row: it is left exactly as it is, for support to manage.
      const compCodes = new Set<string>();
      for (const row of lockedAddons) {
        const code = addonSkuCode(row);
        if (code && row.isComp) compCodes.add(code);
      }
      const desiredNow = new Map([...desired].filter(([code]) => !compCodes.has(code)));
      const codes = new Set<string>(desiredNow.keys());
      for (const row of lockedAddons) {
        const code = addonSkuCode(row);
        if (code) codes.add(code);
      }
      const priorByCode = new Map<string, { id: string; qty: number; snapshot: unknown }>();
      for (const code of codes) {
        const row = byAge.find((r) => addonRowMatches(r, code));
        if (row)
          priorByCode.set(code, { id: row.id, qty: row.quantity, snapshot: row.priceSnapshot });
      }
      // Only self-service add-ons are the tenant's to drop: an admin-granted SKU the payload
      // is not even allowed to name must not be revoked by omitting it.
      // SA-690: and a TRIAL's add-ons (a lapsed trial's too, MUST-1 `keepsTrialAddons`) are never dropped here. The plan pick sends no add-ons (the
      // choose-plan call is `{planKey, cycle}`), so reading "none named" as "drop them" switched off
      // every add-on the trial had enabled — and the card checkout that bills them never saw one. They
      // stay on, price 0 and unbilled, until that checkout puts them on Stripe items; the crossing
      // below books them through `bookAddonsOnCrossing` like any other kept add-on.
      // SA-693: an ACTIVE comp is never the tenant's to drop either (`compCodes`).
      const toDisable = keepsTrialAddons(lockedTenant)
        ? []
        : [...priorByCode.keys()].filter(
            (c) => !desiredNow.has(c) && !compCodes.has(c) && isSelfServiceAddon(c),
          );

      // B1 guard: a dropped add-on whose Stripe item was NOT removed above (it appeared after the
      // pre-tx read) must never be switched off while its item keeps billing — refuse, retryable.
      for (const code of toDisable) {
        const itemId = lockedAddons.find((r) => r.id === priorByCode.get(code)?.id)?.stripeItemId;
        if (itemId && !removedItemIds.has(itemId)) {
          throw new ConflictException({
            code: API_ERROR_CODES.PLAN_CHANGED_DURING_SUBSCRIBE,
            retryable: true,
            message: "Your add-ons changed while this was being processed — please try again.",
          });
        }
      }

      // BO-13: the add-on rows this checkout activates are written AFTER the hook (the `desiredNow` loop below),
      // so the restore's fleet check is told about them and judges the end state. No fleet module is sold
      // through checkout today, so this is future-proofing, not a live path.
      await this.planTransition.onPlanChange(
        tx,
        { ...transition, pendingAddonKeys: [...desiredNow.keys()] },
        preparedTransition,
      );
      // SA-787 C3 / SA-786: a plan pick moves what the plan includes - the SAME two helpers every plan writer calls.
      // BEFORE the plan write, so "paying" is judged from the plan the tenant is leaving (a tenant coming from a
      // non-paying status books nothing here; the crossing below books each kept row at its adjusted price).
      const adjustedPrice = new Map<string, number>();
      tenantLabelForNotice = lockedTenant.name ?? lockedTenant.slug ?? tenantId;
      const addonMode = this.addonModeOf(lockedSub);
      // SA-815 / SA-815a: the plan being LEFT is judged by the tenant's own pinned catalog, as read under the lock
      // (sub pin, else tenant pin, else published); the target side is the published version the pick lands on.
      const fromVersion = await this.pinnedVersionOf(lockedSub, lockedTenant, version);
      for (const r of await stopBillingIncludedAddonsTx(tx, this.events, {
        tenantId,
        fromPlanKey: lockedFromKey,
        fromAddonSkus: fromVersion.addonSkus,
        toPlanKey: input.planKey,
        toPlanName: def.name,
        addonSkus: version.addonSkus,
        // subscribe() pushes nothing: a stored Stripe subscription may still hold a billed add-on item, which
        // the helper then refuses (409) rather than orphan.
        ctx: noPushCtx(lockedSub?.stripeSubId),
        manualPay: addonMode === "MANUAL",
        tenantLabel: tenantLabelForNotice,
        actorId,
        actorKind: "TENANT_USER",
      })) {
        adjustedPrice.set(r.id, 0);
      }
      const leaving = await repriceAddonsLeavingInclusionTx(tx, this.events, {
        tenantId,
        fromPlanKey: lockedFromKey,
        fromAddonSkus: fromVersion.addonSkus,
        toPlanKey: input.planKey,
        toPlanName: def.name,
        toAddonSkus: version.addonSkus,
        mode: addonMode,
        tenantLabel: tenantLabelForNotice,
        actorKind: "TENANT_USER",
        dateLabel:
          addonMode === "MANUAL"
            ? formatInZone(now, await dunningZone(tx as never, tenantId), {
                month: "long",
                day: "numeric",
                year: "numeric",
              })
            : "",
        actorId,
      });
      for (const r of leaving.repriced) adjustedPrice.set(r.id, r.monthlyPrice);
      leavingToBill = leaving.toBill;
      // #2223 / SA-444c (ii): a negotiated fee is what the tenant pays — a cycle change or re-subscribe
      // moves the plan/cycle, never the price. Both upsert branches write override ?? catalog.
      // W-3058: on another plan the business picks, the fee stays behind on the plan it was set for.
      const own =
        lockedSub &&
        afterOwnMove(lockedSub, {
          from: lockedFromKey,
          to: input.planKey,
          toHasNoPrice: lacksPrice(def),
        });
      const override = priceOverrideOf(own, input.planKey);
      const newBase = override ?? def.monthlyPrice;
      const period = keepsTrial ? {} : { cycle: input.cycle, periodStart: now, periodEnd };
      await tx.tenantSubscription.upsert({
        where: { tenantId },
        create: {
          tenantId,
          planKey: input.planKey,
          currentPlan: planKeyToEnum(input.planKey),
          ...period,
          basePriceSnapshot: newBase,
        },
        update: {
          planKey: input.planKey,
          currentPlan: planKeyToEnum(input.planKey),
          ...period,
          basePriceSnapshot: newBase,
          ...(own && { priceOverridePlanKey: own.priceOverridePlanKey }),
          cancelAtPeriodEnd: false,
          downgradeToPlanKey: null,
          downgradeEffectiveAt: null,
        },
      });
      // SA-1547 round 3 (same shape as the checkout completion's stamp): the conversion is a CONDITIONAL write, so a
      // webhook that stamped first leaves this one matching no row, and only the winner emits TRIAL_CONVERTED.
      let converted = false;
      if (wasTrial && !keepsTrial) {
        const stamped = await tx.tenantSubscription.updateMany({
          where: { tenantId, trialConvertedAt: null },
          data: { trialConvertedAt: now },
        });
        converted = stamped.count === 1;
      }
      // The ONE path to ACTIVE (SA-733r2 N5): it nulls the stale "trial_cancelled"/"trial_expired" reason (RO-1 ships
      // it to the client) and clears the dunning clock + pause in this tx.
      const plan = planKeyToEnum(input.planKey);
      if (keepsTrial) await tx.tenant.update({ where: { id: tenantId }, data: { plan } });
      else exitBox.exit = (await transitionToActiveTx(tx, tenantId, { data: { plan } })).exit;
      // SA-815a (G1c-1): both pins through the ONE writer, once the subscription row exists.
      await pinPlanVersionTx(tx, tenantId, version.id, {
        kind: "TENANT_USER",
        id: actorId ?? null,
        source: "subscribe",
      });
      const pickedPrice = (code: string) => (keepsTrial ? 0 : skuByCode.get(code)!.monthlyPrice);
      for (const [code, qty] of desiredNow) {
        // #2188 / SA-385: re-activate the tenant's row for this SKU IN PLACE — including one
        // the admin path keyed on a legacy addonKey, active or not — else create it.
        const row = await findAddonRow(tx, tenantId, code);
        await upsertAddonRowTx(tx, this.events, {
          tenantId,
          addonKey: row?.addonKey ?? code,
          create: {
            tenantId,
            addonKey: code,
            sku: code,
            quantity: qty,
            active: true,
            priceSnapshot: pickedPrice(code),
            isComp: false,
          },
          update: {
            sku: code,
            quantity: qty,
            active: true,
            priceSnapshot: pickedPrice(code),
            // SA-693: self-serve is billable; an INACTIVE comp row re-activated here stops being one.
            isComp: false,
          },
          actor: { kind: "TENANT_USER", id: actorId ?? null, source: "subscribe.pick" },
        });
      }
      for (const code of toDisable) {
        await updateAddonRowTx(tx, this.events, {
          id: priorByCode.get(code)!.id,
          data: { active: false, stripeItemId: null },
          actor: { kind: "TENANT_USER", id: actorId ?? null, source: "subscribe.drop" },
        });
      }

      // ── Events (MRR = signed CHANGE) inside the same transaction ──
      if (converted) {
        await this.events.emit(
          tenantId,
          BILLING_EVENTS.TRIAL_CONVERTED,
          { planKey: input.planKey },
          { actorId, tx },
        );
      }
      await this.events.emit(
        tenantId,
        BILLING_EVENTS.PLAN_CHANGED,
        { fromPlan: lockedSub?.planKey ?? null, toPlan: input.planKey, cycle: input.cycle },
        {
          // SA-444c + SA-464 (2): the new snapshot (override ?? catalog) minus what the MRR snapshot
          // counted — a consistent override row already paying books Δ0; one entering books the fee.
          amountDelta: roundMoney((isPaying ? Number(newBase ?? 0) : 0) - oldPlanMonthly),
          actorId,
          tx,
        },
      );
      // B865 / SA-277 FIX-4: every add-on booking here routes through the ONE ledger helper —
      // `before` is the prior stored state ONLY if the tenant was already paying (a genuinely
      // already-booked add-on nets its real change); otherwise {0,0}, since a non-paying
      // tenant's add-on never booked anything to begin with, so the crossing books its FULL
      // current contribution instead of the (unbooked) prior→new delta.
      for (const [code, qty] of desiredNow) {
        const prior = priorByCode.get(code);
        const before =
          wasPaying && prior
            ? { priceSnapshot: prior.snapshot, quantity: prior.qty }
            : { priceSnapshot: 0, quantity: 0 };
        await emitAddonDelta(tx, this.events, {
          tenantId,
          sku: code,
          before,
          after: { priceSnapshot: pickedPrice(code), quantity: qty },
          actorId,
          payload: { quantity: qty },
        });
        if (code === "SEAT_EXTRA" && !prior) {
          await this.events.emit(
            tenantId,
            BILLING_EVENTS.SEAT_ADDED,
            { quantity: qty },
            { actorId, tx },
          );
        }
      }
      // (c) A manually-invoiced tenant's dropped, priced add-on: tell the platform to stop invoicing it.
      const manualTenant = this.addonModeOf(lockedSub) === "MANUAL";
      for (const code of toDisable) {
        const prior = priorByCode.get(code)!;
        const before = wasPaying
          ? { priceSnapshot: prior.snapshot, quantity: prior.qty }
          : { priceSnapshot: 0, quantity: 0 };
        await emitAddonDelta(tx, this.events, {
          tenantId,
          sku: code,
          before,
          after: { priceSnapshot: 0, quantity: 0 },
          actorId,
        });
        if (manualTenant && Number(prior.snapshot ?? 0) > 0) {
          await this.writeManualInvoiceNotice(tx, {
            tenantId,
            actorId,
            action: AdminAuditAction.ADDON_MANUAL_INVOICE_STOP,
            sku: code,
            quantity: prior.qty,
            monthlyPrice: Number(prior.snapshot ?? 0),
            kind: "stop",
            addonName: skuByCode.get(code)?.name ?? code,
            fromQty: prior.qty,
            toQty: 0,
            message: `Add-on ${skuByCode.get(code)?.name ?? code} turned off for ${
              lockedTenant.name ?? lockedTenant.slug ?? tenantId
            }: stop invoicing it`,
          });
        }
        if (code === "SEAT_EXTRA") {
          await this.events.emit(
            tenantId,
            BILLING_EVENTS.SEAT_FREED,
            { quantity: prior.qty },
            { actorId, tx },
          );
        }
      }
      // SA-277b: a prior ACTIVE add-on that is neither picked again (`desired`) nor dropped
      // (`toDisable`) — an admin-granted add-on kept across the crossing — is priced through the
      // SAME crossing helper `activateManualSubscription` uses: booked once, in full, only if
      // this subscribe() is what moves the tenant into the paying set (`!wasPaying`); if the
      // tenant was already paying, its contribution is already on the ledger and nothing changes.
      // SA-693 / SHOULD-2: never a comp — a platform grant is not revenue, and a row that was billed before it
      // became a comp can still carry a stale snapshot.
      const kept = lockedAddons.filter((row) => {
        const code = addonSkuCode(row);
        return code != null && !row.isComp && !desiredNow.has(code) && !toDisable.includes(code);
      });
      if (kept.length > 0) {
        await bookAddonsOnCrossing(
          tx,
          this.events,
          tenantId,
          kept.map((row) => ({
            sku: addonSkuCode(row)!,
            priceSnapshot: adjustedPrice.get(row.id) ?? row.priceSnapshot,
            quantity: row.quantity,
          })),
          wasPaying || keepsTrial, // a trial that goes on crosses nothing: the card's completion books them
          actorId,
        );
      }
    }, this.planTransition.transactionOptions(preparedTransition));

    this.planTransition.invalidateCaches(tenantId, preparedTransition);
    this.entitlements.invalidate(tenantId);
    this.tenantStatus.invalidate(tenantId);
    // A repeat pick is refused by the B58 guard above, so reaching here is always a change (a first pick or a cycle switch).
    await this.alertNoCard(tenantId, "subscribe");
    await this.dunning?.clearPauseAfterCommit(exitBox.exit); // leaving a pause also leaves Stripe's pause_collection
    // SA-787 C3, STRIPE: an add-on the old plan included is billed after the commit (a throw flags the tenant).
    await billLeavingAddonsAfterCommit({ prisma: this.prisma, logger: this.logger }, this, {
      tenantId,
      tenantLabel: tenantLabelForNotice,
      fromPlanName: findPlanDefinition(version.definitions, fromKey)?.name ?? fromKey ?? "its plan",
      rows: leavingToBill,
      toSkus: version.addonSkus,
      opts: { prorationBehavior: "always_invoice" },
      actorId,
    });
    return { quote, subscription: await this.subscription.getSubscription(tenantId) };
  }

  /**
   * Classify what picking `planKey`/`cycle` would DO to the tenant's current subscription,
   * for /billing/quote's choose-plan routing (REG-B58): a fresh subscribe, an instant
   * prorated upgrade, a scheduled-at-period-end downgrade, a no-op, or KEEP_CURRENT —
   * re-picking the plan you are already on WHILE a downgrade or cancellation is armed,
   * which is the tenant's self-service undo (it clears the schedule via resume(), never by
   * re-subscribing, since that would reset the period). Never mutates anything — read-only,
   * safe to call on every quote.
   */
  async planChangePreview(
    tenantId: string,
    planKey: string,
    cycle: Cycle,
  ): Promise<PlanChangePreview> {
    const toKey = normalizePlanKey(planKey);

    const [tenant, priorSub] = await Promise.all([
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, plan: true, planVersionId: true, trialEndsAt: true },
      }),
      this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        select: {
          planKey: true,
          planVersionId: true,
          cycle: true,
          periodStart: true,
          periodEnd: true,
          downgradeToPlanKey: true,
          cancelAtPeriodEnd: true,
          priceOverrideMonthly: true, // #2223: an override row's upgrade quotes 0
          priceOverrideAnnual: true,
          priceOverridePlanKey: true,
          stripeSubId: true, // R2: a trialing / past_due / unpaid subscription quotes 0
          externalPayment: true, // SA-786 S6: the add-on billing mode (the sentence names the charge per mode)
          couponFull: true,
          billingInterval: true, // #4393 read B M-1: an annual Stripe subscription's add-ons stay unbilled
        },
      }),
    ]);

    // Ranking reads the plan through the legacy enum (a pre-plans-as-data row has a NULL
    // planKey). A subscription with no periodEnd has no cycle to upgrade within or schedule
    // against — the cron only ever picks up a non-null downgradeEffectiveAt — so it routes to
    // SUBSCRIBE, which is what sets the period.
    const fromKey = this.resolveFromPlanKey(priorSub?.planKey, tenant?.plan);
    // W-3058: the special price as this pick would leave it, and what the business then pays for the plan it picked.
    const published = () => this.catalog.getPublishedCatalog();
    const own =
      priorSub &&
      afterOwnMove(priorSub, {
        from: fromKey,
        to: planKey,
        toHasNoPrice:
          holdsPrice(priorSub) &&
          lacksPrice(findPlanDefinition((await published()).definitions, toKey)),
      });
    const ownPrice = ownFigure(own, planKey, cycle);
    // SA-1347: subscribe() refuses a yearly row (assertSubscribeNotYearlyRow), so the preview never routes
    // one to SUBSCRIBE: every pick that is not NOOP / KEEP_CURRENT is a contact-us.
    const yearlyRow = priorSub != null && billingIntervalOf(priorSub) !== "month";
    const yearlyContact = (): PlanChangePreview => ({
      action: "CONTACT_SALES",
      proratedNow: null,
      effectiveAt: null,
      keepsRenewalAt: null,
      fromPlanKey: fromKey,
      seatAckRequired: false,
      warning: SUBSCRIBE_YEARLY_PLAN_MESSAGE,
    });
    if (tenant?.status !== "ACTIVE" || !priorSub || !fromKey || priorSub.periodEnd == null) {
      if (yearlyRow) return yearlyContact();
      return {
        action: "SUBSCRIBE",
        proratedNow: null,
        effectiveAt: null,
        keepsRenewalAt: null,
        fromPlanKey: fromKey,
        seatAckRequired: false,
        ownPrice,
        ...(liveTrialEnd(tenant, new Date()) && { keepsTrial: true }),
      };
    }

    // A key outside PLAN_KEYS ranks -1 — "lower than every plan" — so ranking it would
    // classify it as a DOWNGRADE from anything, and downgrade() would accept the schedule the
    // cron then applies with a NULL base price. A published definition whose key is not in
    // PLAN_KEYS is a publishing error: refuse it at the seam instead of ranking it — but ONLY
    // on the paths that actually RANK. Refusing above the branch took the whole /billing/quote
    // down for every tenant on that card, including the fresh-subscribe path, which never ranks
    // and prices the definition correctly from the published catalog.
    // P-45 (R-58 F1): this is the off-ladder case, so the refusal prints no key.
    if (!toKey) throw new BadRequestException(OFF_LADDER_PLAN_MESSAGE);

    // Same-plan compares NORMALIZED keys on both sides: a tenant whose stored key is a legacy
    // alias (v7 BUSINESS) IS on the plan the catalog now lists as SCALE, so re-picking it is
    // "your current plan", never a change. Comparing the raw stored key made that pick fall
    // through to SUBSCRIBE, which resets periodStart/periodEnd (the B58 harm) and wipes a
    // pending downgrade — and left an alias tenant unable to reach NOOP/KEEP_CURRENT at all.
    const samePlan = fromKey === toKey;
    const sameCycle = priorSub.cycle === cycle;

    if (samePlan && sameCycle) {
      // Re-picking your own plan with a transition armed is the ONLY self-service way to call
      // one off: subscribe() used to clear these fields as a side effect, and nothing else
      // clears downgradeToPlanKey except the cron that applies it.
      if (priorSub.downgradeToPlanKey != null || priorSub.cancelAtPeriodEnd) {
        return {
          action: "KEEP_CURRENT",
          proratedNow: null,
          effectiveAt: null,
          // the window names the plan's price from this day; a 100% coupon pays nothing
          keepsRenewalAt: priorSub.couponFull ? null : priorSub.periodEnd,
          fromPlanKey: fromKey,
          seatAckRequired: false,
          ownPrice,
          warning: "A scheduled change is pending — keeping your current plan cancels it.",
        };
      }
      return {
        action: "NOOP",
        proratedNow: null,
        effectiveAt: null,
        keepsRenewalAt: null,
        fromPlanKey: fromKey,
        seatAckRequired: false,
        ownPrice,
      };
    }
    if (yearlyRow) return yearlyContact();

    // Fetched HERE, not at the top: `getPublishedCatalog()` is uncached and `proration.quote`
    // already runs it on every /billing/quote — the SUBSCRIBE/NOOP/KEEP_CURRENT returns above
    // must not pay for it a second time. Every branch below reads it.
    const version = await published();
    const publishedTargetDef = findPlanDefinition(version.definitions, toKey);
    const publishedSourceDef = findPlanDefinition(version.definitions, fromKey);
    // Custom (Enterprise) plans are negotiated, on BOTH sides: subscribe() and upgrade() already
    // refuse a custom target, and downgrade() now refuses a custom source — whose negotiated fee
    // lives in `priceOverrideMonthly` with a NULL catalog price, so ranking it would quote a
    // negative "due today" going in and book a POSITIVE MRR delta coming out. Screened before
    // ranking; a same-plan custom source still reaches NOOP/KEEP_CURRENT above.
    // W-3058: except the plan the business holds a special price for: what it pays there is agreed.
    if (
      (publishedTargetDef?.isCustom && !holdsPriceFor(priorSub, fromKey, toKey)) ||
      publishedSourceDef?.isCustom
    ) {
      return {
        action: "CONTACT_SALES",
        proratedNow: null,
        effectiveAt: null,
        keepsRenewalAt: null,
        fromPlanKey: fromKey,
        seatAckRequired: false,
        warning: CUSTOM_PLAN_MESSAGE,
      };
    }

    if (!sameCycle) {
      // A cycle switch is a residual (no self-service credited path yet) — routed through
      // subscribe() like a fresh pick, flagged so the UI can warn the tenant. Equal-rank pairs
      // reach SUBSCRIBE only HERE now: same rank means the same normalized plan, which with the
      // same cycle is NOOP/KEEP_CURRENT above.
      // subscribe()'s upsert `update` branch writes `cancelAtPeriodEnd: false`,
      // `downgradeToPlanKey: null` and `downgradeEffectiveAt: null`, so committing a cycle
      // switch disarms whatever transition was armed — the same silent revocation the
      // UPGRADE/DOWNGRADE branches warn about. Composed with the proration notice, never traded.
      const cycleWarnings = [
        "Switching billing cycle takes effect immediately and is not prorated.",
      ];
      if (priorSub.cancelAtPeriodEnd) cycleWarnings.push(CANCELLATION_REVOKED_WARNING);
      if (priorSub.downgradeToPlanKey != null) {
        cycleWarnings.push("A scheduled downgrade is pending — switching cycle cancels it.");
      }
      return {
        action: "SUBSCRIBE",
        proratedNow: null,
        effectiveAt: null,
        keepsRenewalAt: null,
        fromPlanKey: fromKey,
        seatAckRequired: false,
        ownPrice,
        warning: cycleWarnings.join(" "),
      };
    }

    const rankFrom = planRank(fromKey);
    const rankTo = planRank(toKey);
    if (rankTo > rankFrom) {
      const oldMonthly = this.planMonthly(version, fromKey);
      const newMonthly =
        publishedTargetDef?.monthlyPrice != null ? Number(publishedTargetDef.monthlyPrice) : 0;
      const fees = {
        before: priceOverrideOf(priorSub, fromKey),
        after: priceOverrideOf(own, toKey),
      };
      const proratedNow = (await this.stripeProrates(priorSub.stripeSubId))
        ? this.proration.proratedDiff(
            {
              cycle: priorSub.cycle,
              periodStart: priorSub.periodStart,
              periodEnd: priorSub.periodEnd,
            },
            monthlyStep(fees, { before: oldMonthly, after: newMonthly }),
          )
        : 0;
      // SA-786: the add-ons the new plan newly includes stop billing at commit and stay ON (free, still opt-in).
      const includedAddons = (
        await readEnteringInclusion(
          this.prisma,
          tenantId,
          (await this.pinnedVersionOf(priorSub, tenant, version)).addonSkus,
          fromKey,
          version.addonSkus,
          toKey,
        )
      ).map((a) => ({ sku: a.code, name: a.name }));
      // upgrade() writes `cancelAtPeriodEnd: false` — say so before the tenant commits.
      const notes = [
        ...(priorSub.cancelAtPeriodEnd ? [CANCELLATION_REVOKED_WARNING] : []),
        ...(includedAddons.length
          ? [
              `Now included in ${publishedTargetDef?.name ?? toKey} at no extra cost: ` +
                `${includedAddons.map((a) => a.name).join(", ")}.`,
            ]
          : []),
      ];
      return {
        action: "UPGRADE",
        proratedNow,
        effectiveAt: null,
        keepsRenewalAt: priorSub.periodEnd,
        fromPlanKey: fromKey,
        seatAckRequired: false,
        ownPrice,
        includedAddons,
        ...(notes.length ? { warning: notes.join(" ") } : {}),
      };
    }
    // B1371: there is no seat limit on any plan, so a downgrade never touches a login and the preview says nothing
    // about staff. The catalog version is still the PINNED one the cron reads (grandfathering), via `inclusionCatalogFor`.
    const downgradeVersion = await inclusionCatalogFor(this.catalog, priorSub, tenant);
    // downgrade() writes `cancelAtPeriodEnd: false` — the same silent revocation the UPGRADE
    // branch warns about. Both notices can apply at once, so they are composed, never traded.
    const warnings: string[] = [];
    if (priorSub.cancelAtPeriodEnd) warnings.push(CANCELLATION_REVOKED_WARNING);
    // SA-786 S6: the add-ons the target plan stops including start to bill at the TARGET version's catalog price,
    // named at the decision point. Priced from the same version the 02:00 sweep re-pins to (`targetVersionFor`).
    const repricedAddons = await this.previewRepricedAddons({
      tenantId,
      priorSub,
      fromKey,
      toKey,
      pinned: downgradeVersion,
      warnings,
    });
    // B1371 K3: the customers over the target's allowance, read from the version the cron applies.
    const customerNote = await this.downgradeCustomerNote(tenantId, downgradeVersion, toKey);
    if (customerNote) warnings.push(customerNote);
    return {
      action: "DOWNGRADE",
      proratedNow: null,
      effectiveAt: priorSub.periodEnd,
      keepsRenewalAt: null,
      fromPlanKey: fromKey,
      seatAckRequired: false,
      ownPrice,
      repricedAddons,
      ...(warnings.length ? { warning: warnings.join(" ") } : {}),
    };
  }

  /**
   * SA-787 C3: the tenant's catalog add-on SKUs and plan names (SA-815a: its pinned version, else the published one),
   * for the checkout-completed handler's inclusion step (BillingService holds no catalog of its own).
   */
  async inclusionCatalog(
    tenantId: string,
    /** SA-1547 PR-5: a pick session's own catalog version, so what it includes is judged on the terms that were paid. */
    planVersionId?: string | null,
  ): Promise<{
    addonSkus: readonly AddonSkuDef[];
    planNameOf(planKey: string): string;
  }> {
    // SA-815a: the tenant's own pinned catalog (sub pin, else tenant pin, else published). A plain checkout does not
    // re-pin, so both sides of the move are judged by the version the tenant sits on; a PAID pick session names its own.
    const [sub, tenant] = await Promise.all([
      this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        select: { planVersionId: true },
      }),
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { planVersionId: true } }),
    ]);
    // a pick session's own version wins (still through the ONE resolver: a sub pin, else the tenant's, else published)
    const pinned = await inclusionCatalogFor(
      this.catalog,
      planVersionId ? { planVersionId } : sub,
      tenant,
    );
    return {
      addonSkus: pinned.addonSkus,
      planNameOf: (planKey) =>
        findPlanDefinition(pinned.definitions ?? [], planKey)?.name ?? planKey,
    };
  }

  /**
   * SA-815a / G1a: the catalog an ADMIN-ONLY row's price is judged AND billed on - the tenant's own pinned version
   * (subscription pin, else tenant pin, else published). The checkout's (c) loop resolves it once and hands the same
   * version to the billing under the lock, so a pinned tenant is never judged on one version and billed on another.
   */
  private async addonPricingCatalog(tenantId: string): Promise<PlanVersionWithCatalog> {
    const [sub, tenant] = await Promise.all([
      this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        select: { planVersionId: true },
      }),
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { planVersionId: true } }),
    ]);
    return inclusionCatalogFor(this.catalog, sub, tenant);
  }

  /** The SKU as the tenant's own pinned version lists it (the published one when that version lacks it). */
  private async pinnedSkuOf(tenantId: string, sku: string): Promise<CatalogAddonSku | undefined> {
    const published = await this.catalog.getPublishedCatalog();
    const def = published.addonSkus.find((s) => s.sku === sku);
    return def ? (await this.judgeAddon(tenantId, def, published)).def : undefined;
  }

  /** The version a tenant is pinned to, or `published` when it is the same (no extra read). */
  private pinnedVersionOf(
    sub: { planVersionId?: string | null } | null | undefined,
    tenant: { planVersionId?: string | null } | null | undefined,
    published: PlanVersionWithCatalog,
  ): Promise<PlanVersionWithCatalog> {
    return inclusionCatalogFor(this.catalog, sub, tenant, published);
  }

  /**
   * B1371 K3: the customer sentence when the tenant's customers exceed what the TARGET plan includes (plus its active
   * Customer packs), else null. The target is resolved exactly as billing-cron does (`targetVersionFor`: the pinned
   * version, else the published one), and the count is MeterService's own. Null with no meter wired, an unlisted target
   * or an unlimited allowance (no count is read then).
   */
  private async downgradeCustomerNote(
    tenantId: string,
    pinned: PlanVersionWithCatalog,
    toKey: string,
  ): Promise<string | null> {
    if (!this.meter) return null;
    let target: Awaited<ReturnType<typeof targetVersionFor>>;
    try {
      target = await targetVersionFor(this.catalog, pinned, toKey);
    } catch (e) {
      if (e instanceof PlanNotInCatalogError) return null;
      throw e;
    }
    // The cap the cron's re-pin leaves: entitlements resolves a SKU from the new pin, else the published catalog.
    const published = await this.catalog.getPublishedCatalog();
    const skuIn = (v: PlanVersionWithCatalog, code: string) =>
      v.addonSkus.find((s) => s.sku === code);
    const cap = customerAllowanceOf(
      target.def,
      await readActiveRows(this.prisma, tenantId),
      (code) => skuIn(target.version, code) ?? skuIn(published, code),
    );
    if (cap == null) return null;
    return downgradeCustomerSentence(
      await this.meter.customersUsed(tenantId),
      target.def.name,
      cap,
    );
  }

  /** The monthly price the business is told when it schedules its move to `def`; `sub`: the row as the move leaves it. */
  private toldOnMove(
    sub: SpecialPriceRow,
    def: PlanVersionWithCatalog["definitions"][number],
  ): number | null {
    const override = priceOverrideOf(onArrival(sub, def), def.planKey);
    return override ?? (def.monthlyPrice != null ? Number(def.monthlyPrice) : null);
  }

  /** B1371 K9: what the "downgrade scheduled" email states: the new price, the add-ons that start billing, the customer sentence. */
  private async downgradeNoticeDetails(
    tenantId: string,
    /** The row as the scheduled move leaves it. */
    sub: Parameters<SubscriptionMutationService["previewRepricedAddons"]>[0]["priorSub"] &
      SpecialPriceRow & {
        cycle?: unknown;
        billingInterval?: string | null;
      },
    tenant: Parameters<typeof inclusionCatalogFor>[2],
    fromKey: string,
    toKey: string,
  ): Promise<DowngradeNoticeDetails> {
    const pinned = await inclusionCatalogFor(this.catalog, sub as never, tenant);
    const { def } = await targetVersionFor(this.catalog, pinned, toKey);
    const monthly = this.toldOnMove(sub, def);
    // #4393 L-4/N-1: annual is not paid monthly; read B L-4: a 100% coupon pays nothing.
    const price = billingIntervalOf(sub) === "month" && !sub.couponFull ? monthly : null;
    const addons = await this.previewRepricedAddons({
      tenantId,
      priorSub: sub,
      fromKey,
      toKey,
      pinned,
      warnings: [],
    });
    return {
      newMonthlyPrice: price == null ? null : roundMoney(price),
      addons: addons.map((a) => ({ name: a.name, monthlyPrice: a.monthlyPrice })),
      customerNote: await this.downgradeCustomerNote(tenantId, pinned, toKey),
    };
  }

  /**
   * SA-786 S6: the downgrade preview's add-on list and sentences (appended to `warnings`). One sentence per
   * add-on, by billing mode; UNBILLED has none because nothing is billed. A held add-on whose catalog
   * `includedAtPlan` names no plan fails the preview closed (409, B1102).
   */
  private async previewRepricedAddons(a: {
    tenantId: string;
    priorSub: {
      periodEnd: Date | null;
      stripeSubId?: string | null;
      externalPayment?: boolean | null;
      couponFull?: boolean | null;
      billingInterval?: string | null;
      cycle?: string | null;
    };
    fromKey: string;
    toKey: string;
    pinned: PlanVersionWithCatalog;
    warnings: string[];
  }): Promise<{ sku: string; name: string; monthlyPrice: number }[]> {
    const mode = addonBillingModeOf(this.stripe.isConfigured, a.priorSub);
    // #4393 read B M-1: billAddonsLeavingInclusion leaves an annual Stripe subscription's add-ons unbilled by policy,
    // so neither the preview nor the email may say they start billing.
    if (mode === "UNBILLED" || isAnnualStripeBilled(mode, a.priorSub)) return [];
    const { version: target, def: targetDef } = await targetVersionFor(
      this.catalog,
      a.pinned,
      a.toKey,
    );
    const leaving = addonsLeavingInclusion(
      await readActiveRows(this.prisma, a.tenantId),
      a.pinned.addonSkus,
      a.fromKey,
      target.addonSkus,
      a.toKey,
    ).filter((r) => !r.stripeItemId && Number(r.priceSnapshot ?? 0) === 0 && r.monthlyPrice > 0);
    if (leaving.length === 0) return [];
    const zone = await dunningZone(this.prisma, a.tenantId);
    const when = a.priorSub.periodEnd
      ? formatInZone(a.priorSub.periodEnd, zone, { month: "long", day: "numeric", year: "numeric" })
      : "the end of this period";
    for (const r of leaving) {
      a.warnings.push(
        `${r.name} isn't included in ${targetDef.name}. From ${when}, it's billed at ${usd(r.monthlyPrice)} a month` +
          (mode === "STRIPE"
            ? ", starting with a separate charge when the change takes effect."
            : "."),
      );
    }
    return leaving.map((r) => ({ sku: r.code, name: r.name, monthlyPrice: r.monthlyPrice }));
  }

  /**
   * Whether a mid-period upgrade on this Stripe subscription is prorated at all (read-only, best effort). A
   * trialing, past_due or unpaid subscription takes proration `none` (lead ruling R2), so the preview must not
   * quote a charge. No subscription, Stripe off or an unreadable Stripe keep the local estimate.
   */
  private async stripeProrates(stripeSubId: string | null | undefined): Promise<boolean> {
    if (!stripeSubId || !this.stripe.isConfigured) return true;
    try {
      return prorationAllowedFor((await this.stripe.getSubscription(stripeSubId)).status);
    } catch {
      return true;
    }
  }

  /**
   * Upgrade to a higher plan — instant, with the prorated price difference charged now. Serialised per tenant on
   * the `tenant-price` lock (SA-733 D8): every read below, the Stripe push, the local write and any revert run
   * inside it, so a second attempt sees the first one's result ("not an upgrade") instead of racing it.
   */
  async upgrade(tenantId: string, planKey: string, actorId?: string) {
    // SA-774: the card-first gate runs BEFORE the tenant-price lock (never re-take it inside).
    await this.enforceCardFirst(tenantId, "upgrade");
    // A tenant-facing endpoint: a SHORT wait (a double-click burst must not pin the small tenant-price pool for
    // the long admin wait) and tenant-safe copy on the retryable 409.
    return underTenantPriceLock(tenantId, () => this.upgradeLocked(tenantId, planKey, actorId), {
      waitMs: TENANT_PRICE_LOCK_SELF_SERVE_WAIT_MS,
      busyMessage: UPGRADE_BUSY,
    });
  }

  private async upgradeLocked(tenantId: string, planKey: string, actorId?: string) {
    await this.assertNotOverdue(tenantId, "upgrade");
    const version = await this.catalog.getPublishedCatalog();
    const def = version.definitions.find((d) => d.planKey === planKey);
    if (!def) throw new BadRequestException(`Unknown plan "${planKey}"`);
    // S5/WP3a: same invite-only gate as subscribe() — blocks moving TO an invite-only plan
    // (LITE) only; moving AWAY from one (the upsell path, R2.6) is never touched by this check.
    if (isInviteOnlyPlanKey(planKey)) {
      throw new BadRequestException(inviteOnlyRefusal(planKey));
    }

    const [sub, tenant] = await Promise.all([
      this.prisma.tenantSubscription.findUnique({ where: { tenantId } }),
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { plan: true, status: true, deletedAt: true, planVersionId: true },
      }),
    ]);
    const fromKey = this.resolveFromPlanKey(sub?.planKey, tenant?.plan);
    if (def.isCustom && !holdsPriceFor(sub, fromKey, planKey)) {
      throw new BadRequestException(CUSTOM_PLAN_MESSAGE);
    }
    // #2583 / SA-513: a deleted tenant is refused before the transaction.
    if (tenant?.deletedAt) throw new NotFoundException("Tenant not found");
    // `fromKey` is never null for a loaded tenant (Tenant.plan defaults to STARTER), so it is
    // NOT the precondition. A row with no planKey of its own is only a real subscription when
    // the tenant is already ACTIVE (the manual-activation shape); otherwise it is a stub minted
    // by Stripe-customer creation or the customer-cap grace window on a tenant that never
    // subscribed — upgrading that would convert a trial without ever setting a period.
    // (`!fromKey` retained only for the one case it can still be null — no tenant row at all —
    // which was refused before this guard existed, and it narrows the type.)
    if (!sub || !fromKey || (!sub.planKey && tenant?.status !== "ACTIVE")) {
      throw new BadRequestException("No active subscription — subscribe first.");
    }
    // W-1523 (SA-1332 follow-up): while a checkout's bank debit clears, its subscription's terms belong to that
    // checkout. The self-serve gate reads this only with card-first ON (enforceCardFirst), so the upgrade refuses on
    // its own, under its lock, before any Stripe call, whatever the flag says.
    if (sub.stripeSubId && (await isLinkPending(this.prisma, tenantId, sub.stripeSubId))) {
      throw planGateRefusal(API_ERROR_CODES.CHECKOUT_PAYMENT_PROCESSING);
    }
    // B218: this ALSO already refuses an off-catalog `planKey` before planKeyToEnum() is ever
    // called below — `planRank` normalizes and returns -1 for anything outside PLAN_KEYS /
    // LEGACY_PLAN_KEY_ALIASES, `fromKey` is always a real (non-negative) rank by this point
    // (guarded above), and -1 can never be > a real rank, so the check below rejects it as
    // "not an upgrade" rather than ranking it. The message doesn't name the real reason, but
    // no separate off-catalog guard is needed here — adding one would be redundant.
    if (planRank(planKey) <= planRank(fromKey)) {
      throw new BadRequestException("Target is not an upgrade — use downgrade for a lower plan.");
    }

    const oldMonthly = this.planMonthly(version, fromKey);
    const newMonthly = def.monthlyPrice != null ? Number(def.monthlyPrice) : 0;
    // The ledger nets against what the MRR snapshot actually counted, which excludes rows with
    // a NULL planKey (`MrrService` filters `planKey: { not: null }`) — such a row contributes 0
    // to the run-rate, so gaining a planKey books the FULL base. The prorated charge nets against
    // the entitlement instead: the tenant already holds `fromKey` and owes only the difference.
    // #2460 / SA-464 (2): for EVERY row the ledger nets against what the MRR snapshot counted — the
    // stored basePriceSnapshot, NULL ⇒ 0 (a NULL-snapshot row books the full new price and the two
    // figures re-agree). The prorated CHARGE below still nets against the catalog entitlement.
    // W-3058: the fee stays behind on the plan it was set for, or is found again there.
    const own = afterOwnMove(sub, { from: fromKey, to: planKey, toHasNoPrice: lacksPrice(def) });
    const fees = { before: priceOverrideOf(sub, fromKey), after: priceOverrideOf(own, planKey) };
    const override = fees.after;
    const newBase = override ?? newMonthly;
    const list = { before: oldMonthly, after: newMonthly };
    const quotedNow = this.proration.proratedDiff(sub, monthlyStep(fees, list));

    // W-1338 L14: under the tenant-price lock; close the open payment link first.
    await expireOpenCheckoutSessions({ prisma: this.prisma, stripe: this.stripe }, tenantId);
    const transition = {
      tenantId,
      fromPlanKey: fromKey,
      toPlanKey: planKey,
      toPlanVersionId: version.id,
      actor: { id: actorId ?? null },
    };
    const preparedTransition = await this.planTransition.prepare(transition);
    // R1 Option B: if a pre-renewal push already moved Stripe onto the scheduled DOWNGRADE's lower price, put the
    // current plan's price back FIRST. Disarming the schedule (below) would otherwise leave Stripe on the lowered
    // price and the upgrade would prorate from it - an overcharge. Fails closed (throws) before any upgrade push.
    if (sub.stripeSubId && sub.downgradeToPlanKey) {
      await this.scheduledPrice?.restoreIfPushedLocked(tenantId, sub.downgradeToPlanKey, {
        mustBeCleared: false,
      });
    }
    const { manualPay, tenantLabel } = await manualPayContext(
      this.prisma,
      tenantId,
      this.stripe.isConfigured,
      sub,
    );
    // SA-733r M7: Stripe FIRST (one update: new price + the included add-on items deleted); `flow.settle` puts it back if
    // the write below throws.
    const flow = await beginStripeFirstPlanChange(
      { prisma: this.prisma, stripe: this.stripe, logger: this.logger },
      planChangeArgs({
        tenantId,
        sub: own,
        version,
        def,
        proration: stepsDown(fees, list) ? "none" : "create_prorations",
        stopBillingAddons: true,
        fromPlanKey: fromKey,
        fromVersion: await this.pinnedVersionOf(sub, tenant, version),
        actorId,
      }),
    );
    // Lead ruling R2 / S1: Stripe sends proration `none` on a trialing, past_due or unpaid subscription, so
    // there is NO charge to quote - the response, the ledger payload and the email must not claim one.
    const proratedNow = flow.ctx.proration === "none" ? 0 : quotedNow;

    const written = this.prisma.$transaction(async (tx) => {
      // The hook FIRST, exactly like subscribe()/updatePlan()/the cron: every site takes the
      // snapshot/config row locks before the subscription/tenant rows, so two concurrent plan
      // changes for one tenant can never wait on each other in opposite orders (deadlock). If the
      // guard below then loses a race, the throw rolls the hook's writes back with it.
      await this.planTransition.onPlanChange(tx, transition, preparedTransition);
      // #2551 / SA-503a: the house order — Tenant row lock right after the hook, before the
      // subscription write (reconcile/updatePlan/Pricing hold Tenant, then write this row).
      await lockTenantForLedger(tx, tenantId);
      // #2583 / SA-513: "paying" decided with the shared isPayingRow on the row read UNDER that
      // lock — Δ = after − before, a non-paying side 0 (a TEST/DEMO-class, non-ACTIVE or deleted
      // tenant books nothing). The snapshot below is still written, so a later class flip rebases
      // from it (SA-464 (2)). The guarded write proves `sub` is still the committed row.
      const lockedTenant = await tx.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, class: true, deletedAt: true },
      });
      if (!lockedTenant) throw new NotFoundException("Tenant not found");
      // SA-736r M2: couponFull is read UNDER the lock (a coupon sync can overtake the pre-tx `sub`).
      const lockedCoupon = await tx.tenantSubscription.findUnique({
        where: { tenantId },
        select: { couponFull: true },
      });
      const couponFull = lockedCoupon?.couponFull ?? false;
      const wasPaying = isPayingRow(lockedTenant, sub.planKey ?? null, couponFull);
      const isPaying = isPayingRow(lockedTenant, planKey, couponFull);
      const amountDelta = roundMoney(
        (isPaying ? newBase : 0) - (wasPaying ? Number(sub.basePriceSnapshot ?? 0) : 0),
      );
      // B1103 / SA-786: the add-ons the new plan includes stop billing - price 0, item gone, MRR to 0 once, STOP
      // notice - and STAY ON (the row is the entitlement). BEFORE the plan write on purpose: "paying" is judged from
      // the plan the tenant is leaving, so a planKey-NULL (manual-activation) row, whose add-on never reached the
      // ledger, books nothing for it.
      await flow.stopBillingIncludedAddons(tx, this.events, { manualPay, tenantLabel, actorId });
      // Optimistic guard: only apply if still on the expected plan (blocks a concurrent
      // double-upgrade from re-emitting the delta). Matches the STORED key (null matches
      // IS NULL), never the resolved one. #2470: and the negotiated fee it read (null matches
      // IS NULL) — a concurrent Pricing change makes this lose the race, never write a stale fee.
      const applied = await tx.tenantSubscription.updateMany({
        where: {
          tenantId,
          planKey: sub.planKey,
          priceOverrideMonthly: sub.priceOverrideMonthly ?? null,
          priceOverridePlanKey: sub.priceOverridePlanKey ?? null,
          // #2470 Opus fold (1): and the snapshot it read — a Pricing change commits the fee, then
          // reconcile's snapshot; an upgrade reading between them must lose, never double-book.
          basePriceSnapshot: sub.basePriceSnapshot ?? null,
        },
        data: {
          planKey,
          currentPlan: planKeyToEnum(planKey),
          basePriceSnapshot: override ?? def.monthlyPrice, // SA-444a: what the tenant pays
          priceOverridePlanKey: own.priceOverridePlanKey,
          // Committing a plan change disarms every OTHER pending transition — the same fields
          // subscribe() clears. Leaving a downgrade armed would silently drop the tenant back
          // off the plan they just paid to upgrade to (billing-cron applyScheduledDowngrades
          // filters on downgradeEffectiveAt alone, never on rank or current plan), and a left
          // cancellation would take them READ_ONLY at period end.
          cancelAtPeriodEnd: false,
          downgradeToPlanKey: null,
          downgradeEffectiveAt: null,
        },
      });
      if (applied.count === 0) {
        // #2470: a lost race is a concurrency conflict (409), like the other plan paths.
        throw new ConflictException("Plan changed concurrently — please retry.");
      }
      await tx.tenant.update({
        where: { id: tenantId },
        data: { plan: planKeyToEnum(planKey) },
      });
      // SA-815a (G1c-1): both pins through the ONE writer (the lost-race guard above already threw).
      await pinPlanVersionTx(tx, tenantId, version.id, {
        kind: "TENANT_USER",
        id: actorId ?? null,
        source: "upgrade",
      });
      await this.events.emit(
        tenantId,
        BILLING_EVENTS.PLAN_CHANGED,
        {
          fromPlan: fromKey,
          toPlan: planKey,
          instant: true,
          prorated: proratedNow,
          ...(flow.ctx.idempotencyKey ? { stripeIdempotencyKey: flow.ctx.idempotencyKey } : {}),
        },
        { amountDelta, actorId, tx },
      );
    }, this.planTransition.transactionOptions(preparedTransition));
    await flow.settle(written);

    this.planTransition.invalidateCaches(tenantId, preparedTransition);
    this.entitlements.invalidate(tenantId);

    // A same-or-lower plan is refused above ("not an upgrade"), so reaching here is always a change.
    await this.alertNoCard(tenantId, "upgrade");

    // N3: best-effort admin notification, never blocks the upgrade above. `proratedNow` is
    // the SAME value just committed to the event/ledger above — never recomputed here.
    const fromDef = version.definitions.find((d) => d.planKey === fromKey);
    try {
      await this.billingNotification.notifyUpgradeConfirmed(
        tenantId,
        fromDef?.name ?? fromKey,
        def.name,
        proratedNow,
        sub.periodEnd,
      );
    } catch (e) {
      this.logger.error(
        `N3 notifyUpgradeConfirmed threw unexpectedly for tenant ${tenantId}`,
        e as Error,
      );
    }

    return {
      proratedNow,
      subscription: await this.subscription.getSubscription(tenantId),
    };
  }

  /** Schedule a downgrade at period end (no proration/credit; nothing deleted). Under the tenant-price lock (W-1338). */
  async downgrade(
    tenantId: string,
    targetPlanKey: string,
    retainedUserIds: string[],
    actorId?: string,
  ) {
    await this.enforceCardFirst(tenantId, "downgrade");
    await this.assertNotOverdue(tenantId, "downgrade");
    return underTenantPriceLock(
      tenantId,
      // W-3024: in the last hour before its date the hourly job may not come: a move due now goes on the card now
      () =>
        this.downgradeLocked(tenantId, targetPlanKey, retainedUserIds, actorId).finally(() =>
          this.scheduledPrice?.applyDueLocked(tenantId),
        ),
      { waitMs: TENANT_PRICE_LOCK_SELF_SERVE_WAIT_MS, busyMessage: UPGRADE_BUSY },
    );
  }

  private async downgradeLocked(
    tenantId: string,
    targetPlanKey: string,
    retainedUserIds: string[],
    actorId?: string,
  ) {
    const version = await this.catalog.getPublishedCatalog();
    const def = version.definitions.find((d) => d.planKey === targetPlanKey);
    if (!def) throw new BadRequestException(`Unknown plan "${targetPlanKey}"`);
    // A published key outside PLAN_KEYS ranks -1, which passes the rank check below against
    // every plan and schedules a downgrade the cron applies with a NULL base price (free
    // tenant). Refuse it here rather than letting -1 read as "the lowest plan".
    if (planRank(targetPlanKey) < 0) {
      // P-45 (R-58 F1): the off-ladder case, so the refusal prints no key.
      throw new BadRequestException(OFF_LADDER_PLAN_MESSAGE);
    }
    // S5/WP3a: same invite-only gate as subscribe()/upgrade() — a downgrade landing ON LITE is
    // still a self-service pick of an invite-only plan and must be refused the same way.
    if (isInviteOnlyPlanKey(targetPlanKey)) {
      throw new BadRequestException(inviteOnlyRefusal(targetPlanKey));
    }
    const [sub, tenant] = await Promise.all([
      this.prisma.tenantSubscription.findUnique({ where: { tenantId } }),
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { plan: true, status: true, planVersionId: true },
      }),
    ]);
    const fromKey = this.resolveFromPlanKey(sub?.planKey, tenant?.plan);
    // Same precondition as upgrade() (see there): a planKey-NULL row is a real subscription
    // only on an already-ACTIVE tenant, never a stub on one that never subscribed.
    if (!sub || !fromKey || (!sub.planKey && tenant?.status !== "ACTIVE")) {
      throw new BadRequestException("No active subscription.");
    }
    // Custom (Enterprise) on EITHER side is negotiated, exactly as subscribe()/upgrade() already
    // refuse a custom target. A custom SOURCE prices from `priceOverrideMonthly` with a NULL
    // catalog price, so the cron would book `0 − 0 = +targetPrice` as the "downgrade" delta and
    // overwrite the negotiated basePriceSnapshot with the catalog's.
    if (def.isCustom || findPlanDefinition(version.definitions, fromKey)?.isCustom) {
      throw new BadRequestException(CUSTOM_PLAN_MESSAGE);
    }
    if (planRank(targetPlanKey) >= planRank(fromKey)) {
      throw new BadRequestException("Target is not a downgrade — use upgrade for a higher plan.");
    }
    // A null periodEnd would persist `downgradeEffectiveAt: null`, which
    // applyScheduledDowngrades filters OUT — a schedule the UI reports as accepted and the
    // cron can never apply. Refuse instead of writing one.
    if (!sub.periodEnd) {
      throw new BadRequestException(
        "This subscription has no billing period end — subscribe to set one before scheduling a downgrade.",
      );
    }

    // W-3058: which plan the special price is for is settled when the move is scheduled, also for a price saved later.
    const own = afterOwnMove(sub, { from: fromKey, to: targetPlanKey, scheduled: true });
    // W-3090: what it is told now, kept for the next price mail (plan-move-notice.ts); unread, the move goes on without
    const monthly = await this.pinnedVersionOf(sub, tenant, version)
      .then((pinned) => targetVersionFor(this.catalog, pinned, targetPlanKey))
      .then((to) => this.toldOnMove(own, to.def))
      .catch(() => null);
    await expireOpenCheckoutSessions({ prisma: this.prisma, stripe: this.stripe }, tenantId); // W-1338 L14, under the lock
    // W-3024: a price already pushed for the old target comes off the card before the row points elsewhere
    if (sub.stripeSubId && sub.downgradeToPlanKey && sub.downgradeToPlanKey !== targetPlanKey)
      await this.scheduledPrice?.restoreBeforeRescheduleLocked(tenantId, sub.downgradeToPlanKey);
    await this.prisma.$transaction(async (tx) => {
      await lockTenantForLedger(tx, tenantId); // #2551 / SA-503a: Tenant before the subscription
      await tx.tenantSubscription.update({
        where: { tenantId },
        data: {
          downgradeToPlanKey: targetPlanKey,
          priceOverridePlanKey: own.priceOverridePlanKey,
          downgradeEffectiveAt: sub.periodEnd,
          // B1371: no seat limit, so no login is ever kept or cut; the argument is accepted and ignored
          // (the column is dropped in a later release).
          retainedUserIds: [],
          // Exactly one transition may be armed: scheduling a downgrade replaces a pending
          // cancellation rather than stacking on top of it.
          cancelAtPeriodEnd: false,
        },
      });
      await this.events.emit(
        tenantId,
        BILLING_EVENTS.PLAN_DOWNGRADE_SCHEDULED,
        { toPlan: targetPlanKey, effectiveAt: sub.periodEnd, retainedUserIds: [], monthly },
        { amountDelta: 0, actorId, tx },
      );
    });

    // Only a different target is a change: scheduling the same downgrade again sends nothing.
    if (sub.downgradeToPlanKey !== targetPlanKey) await this.alertNoCard(tenantId, "downgrade");

    // N3: best-effort admin notification, never blocks the schedule write above.
    const fromDefDown = version.definitions.find((d) => d.planKey === fromKey);
    try {
      // K9: the notice states the price, the add-ons that start billing and the customer sentence; a failure to
      // read them never blocks the email, which then goes with the dates alone.
      let details: DowngradeNoticeDetails = {
        newMonthlyPrice: null,
        addons: [],
        customerNote: null,
      };
      try {
        details = await this.downgradeNoticeDetails(tenantId, own, tenant, fromKey, targetPlanKey);
      } catch (e) {
        this.logger.warn(
          `N3 downgrade notice details unavailable for tenant ${tenantId}: ${(e as Error).message}`,
        );
      }
      // W-3058: another plan than the one waiting is told again, also one mailed before
      if (sub.downgradeToPlanKey !== targetPlanKey)
        await this.billingNotification.freeMoveMails(tenantId);
      await this.billingNotification.notifyDowngradeScheduled(
        tenantId,
        fromDefDown?.name ?? fromKey,
        def.name,
        sub.periodEnd,
        details,
      );
    } catch (e) {
      this.logger.error(
        `N3 notifyDowngradeScheduled threw unexpectedly for tenant ${tenantId}`,
        e as Error,
      );
    }

    // Entitlements unchanged until the cron applies it at period end.
    return this.subscription.getSubscription(tenantId);
  }

  /**
   * Schedule cancellation at period end (reversible via resume) — OR, for a tenant with no
   * `TenantSubscription` row (every fresh trial: `register()`/`createTenant()` write no row;
   * see build-plan.md S0), key on `Tenant.status` directly instead of 404ing.
   *
   * TRIAL-1: the no-row state is TEMPORARY (a Phase 0 reconciliation will backfill rows
   * later) — this must be correct in BOTH worlds, so it never assumes no-row is steady
   * state. READ_ONLY short-circuits FIRST, regardless of row: a read-only tenant is already
   * where cancellation lands, so a repeat call is an idempotent no-op — never a fresh write
   * or a fresh SUBSCRIPTION_CANCELED ledger row. `TRIAL` → end the trial now (mirrors
   * `billing-cron.service.ts` `expireTrials()`) via a compare-and-swap on `Tenant.status`,
   * deliberately leaving any `TenantSubscription` row untouched (see below for why). Any
   * other status with no row → the existing 404 (a genuine anomaly today).
   */
  async cancel(tenantId: string, actorId?: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true, class: true, trialEndsAt: true },
    });

    // Already read-only — with or without a row — is where cancellation lands. Checked
    // FIRST and unconditionally: the old with-row path below re-armed cancelAtPeriodEnd and
    // wrote a fresh SUBSCRIPTION_CANCELED ledger row on every repeat call.
    if (tenant?.status === "READ_ONLY") {
      // STRIPE-CANCEL-2: applyScheduledCancellations (billing-cron.service.ts) flips a tenant
      // to READ_ONLY without ever touching stripeSubId — a tenant cancelled locally BEFORE
      // STRIPE-CANCEL-1 existed is exactly this un-repaired legacy cohort, and the web hides
      // the Cancel control for READ_ONLY tenants, so there is no self-serve way out. Tell
      // Stripe FIRST, before returning the short-circuit — never touch the local row, which is
      // already correct either way. A row with no stripeSubId (the common, already-correct
      // case: self-serve cancel already propagated, or a plans-as-data tenant with no Stripe at
      // all) skips the Stripe call; the row is still read, because only it can say so.
      const sub = await this.prisma.tenantSubscription.findUnique({ where: { tenantId } });
      if (sub?.stripeSubId) {
        // CHANGE-1 RULING (2026-09-13, lead — overturnable, owner informed): this READ_ONLY
        // tenant already lost service at its LAST period end, so scheduling cancellation at
        // the NEXT one (propagateCancelToStripe()'s `cancel_at_period_end: true`, what every
        // other cancel() path uses) would let Stripe invoice a full period the tenant gets
        // nothing for — a charge that cannot be defended ("forfeiting a paid period" does not
        // apply: this cohort was suspended for non-payment). Cancel immediately instead.
        // Reversal is a ONE-LINE swap: replace the call below with
        // `await this.propagateCancelToStripe(tenantId, sub.stripeSubId);`.
        await this.cancelReadOnlyStripeSubImmediately(tenantId, sub.stripeSubId);
      }
      // SA-733r2 N1: a PAUSED tenant (payment_overdue) that cancels keeps its exports as READ_ONLY(
      // subscription_cancelled), never CANCELLED; the overdue invoice stays owed (the marker is kept). A no-op for
      // every other READ_ONLY reason. Local `pausedAt` clears; the immediate Stripe cancel supersedes the pause.
      await this.dunning?.markCancelledWhilePaused(tenantId);
      return { cancelled: "already_read_only" as const };
    }

    if (tenant?.status === "TRIAL") {
      const now = new Date();
      // SA-775 (row 381, an SA decision flagged for veto): the rollout pause also holds a tenant admin's own
      // immediate trial-cancel lock. While the switch is paused a PRODUCTION tenant is NOT locked at once; the
      // intent is the durable skip record + audit row (key = the trial's end, the user who clicked), and
      // trialEndsAt is untouched, so the trial ends and locks through the ordinary expiry once locks are unpaused.
      // The answer is a success shape (the web ignores the body and toasts); nothing is invented in the schema.
      if (
        !(await autoLockAllowed(
          this.autoLocks,
          { id: tenantId, class: tenant.class },
          "trial_cancelled",
        ))
      ) {
        await recordAutoLockSkip(
          this.prisma,
          {
            tenantId,
            kind: "trial_cancelled",
            key: tenant.trialEndsAt ? tenant.trialEndsAt.toISOString() : "",
            wouldHaveSet: {
              status: "READ_ONLY",
              readOnlyReason: "trial_cancelled",
              trialEndsAt: now.toISOString(),
            },
            actorId: actorId ?? null,
          },
          this.logger,
        );
        // W-2917: the lock waits, the card does not: they asked to stop, so nothing may be charged meanwhile.
        const end = await this.prisma.$transaction(async (tx) => {
          await lockTenantForLedger(tx, tenantId);
          return this.openTrialCardEndTx(tx, tenantId, actorId);
        });
        await finishCardBillingEnd({ prisma: this.prisma, stripe: this.stripe }, end);
        return { cancelled: "trial_recorded" as const };
      }
      const cardBox: { end: CardBillingEnd | null } = { end: null };
      const result = await this.prisma.$transaction(async (tx) => {
        await lockTenantForLedger(tx, tenantId); // #2551: Tenant before the subscription
        // Compare-and-swap: only end the trial if it is STILL TRIAL — a concurrent
        // cancel/webhook can race this call between the read above and here.
        const { count } = await tx.tenant.updateMany({
          where: { id: tenantId, status: "TRIAL" },
          data: { status: "READ_ONLY", readOnlyReason: "trial_cancelled", trialEndsAt: now },
        });
        if (count !== 1) {
          const current = await tx.tenant.findUnique({
            where: { id: tenantId },
            select: { status: true },
          });
          if (current?.status === "READ_ONLY") {
            // A concurrent cancel already won the race — already where this call wanted
            // to land.
            return { cancelled: "already_read_only" as const };
          }
          // A concurrent subscribe/webhook made the tenant ACTIVE in the meantime — never
          // overwrite a paying tenant with a stale trial-cancellation.
          throw new ConflictException(
            "Tenant status changed while ending the trial; refresh and try again.",
          );
        }
        // Leaves the TenantSubscription row's schedule untouched on purpose: the
        // scheduled-cancellation sweep filters tenant.status ACTIVE, so an armed
        // cancelAtPeriodEnd could never fire for this READ_ONLY tenant — but it WOULD
        // survive a later Stripe reactivation (onCheckoutCompleted clears only the
        // downgrade fields) and churn a paying tenant at period end, and it surfaces a
        // "Keep my plan" control that resume() cannot honour.
        await this.events.emit(
          tenantId,
          BILLING_EVENTS.TRIAL_CANCELLED,
          { at: now.toISOString() },
          { actorId, tx },
        );
        // W-2917: a bank payment under way, or an open pay page, must not charge a trial that just ended.
        cardBox.end = await this.openTrialCardEndTx(tx, tenantId, actorId);
        return { cancelled: "trial" as const };
      });
      // Invalidate only on the "trial" outcome — invalidating on already_read_only is
      // harmless but unnecessary (nothing changed).
      if (result.cancelled === "trial") {
        this.entitlements.invalidate(tenantId);
        this.tenantStatus.invalidate(tenantId);
      }
      await finishCardBillingEnd({ prisma: this.prisma, stripe: this.stripe }, cardBox.end);
      return result;
    }

    const sub = await this.prisma.tenantSubscription.findUnique({ where: { tenantId } });
    if (!sub) {
      // Any other status with no row is a genuine anomaly today (e.g. ACTIVE with a missing
      // row) — revisit when Phase 0 subscription reconciliation lands: this case should
      // become unreachable, not stay a 404 forever.
      throw new NotFoundException("No subscription to cancel.");
    }

    // STRIPE-CANCEL-1: a row provisioned by a super-admin checkout link carries a stripeSubId —
    // Stripe itself must be told, or its subscription keeps invoicing after this "cancellation"
    // only ever flips our local flag. Deliberately BEFORE the local write: if Stripe succeeds and
    // the DB write below then fails, Stripe has still stopped invoicing and the
    // subscription.deleted webhook (onSubscriptionDeleted) churns the tenant correctly at period
    // end. The reverse order would leave a tenant who thinks they cancelled still being charged.
    // A row with no stripeSubId (plans-as-data / manual) takes the path below byte-identically.
    if (sub.stripeSubId) {
      await this.propagateCancelToStripe(tenantId, sub.stripeSubId);
    }

    const saved = await this.prisma.$transaction(async (tx) => {
      await lockTenantForLedger(tx, tenantId); // #2551 / SA-503a: Tenant before the subscription
      const row = await tx.tenantSubscription.update({
        where: { tenantId },
        // A cancellation SUPERSEDES any scheduled downgrade — leaving one armed would let
        // applyScheduledDowngrades re-price the row (rewriting basePriceSnapshot) before
        // applyScheduledCancellations books the churn delta from it, so the negative MRR
        // delta would depend on which cron ran first. Book it from the plan the tenant is on.
        data: {
          cancelAtPeriodEnd: true,
          downgradeToPlanKey: null,
          downgradeEffectiveAt: null,
          retainedUserIds: [],
        },
      });
      await this.events.emit(
        tenantId,
        BILLING_EVENTS.SUBSCRIPTION_CANCELED,
        { effectiveAt: sub.periodEnd },
        { actorId, tx },
      );
      return row;
    });
    // Only an ACTIVE account's first cancel is a plan change: a trial's cancel (above) and a read-only no-op never reach
    // here, and a repeat finds it already armed.
    if (tenant?.status === "ACTIVE" && !sub.cancelAtPeriodEnd) {
      await this.alertNoCard(tenantId, "cancel");
    }
    await this.afterMoveDropped(tenantId, sub, saved);
    return this.subscription.getSubscription(tenantId);
  }

  /**
   * A cancel or an undo just cleared a scheduled downgrade. R1 option B: its LOWER price may already have been pushed
   * for the renewal (invoice.upcoming / the 48 h sweep), so put Stripe back on the current plan's price (best effort,
   * alerted on failure). W-3024: an open payment page may carry that price too: close it (best effort: it is saved).
   */
  private async afterMoveDropped(
    tenantId: string,
    sub: { downgradeToPlanKey: string | null },
    saved: { stripeSubId: string | null },
  ) {
    if (!sub.downgradeToPlanKey) return;
    // the saved row, not the one read before it: a finishing payment may have stored a card since
    if (saved.stripeSubId) {
      await this.scheduledPrice?.restoreAfterScheduleCleared(tenantId, sub.downgradeToPlanKey);
    }
    try {
      await expireOpenCheckoutSessions({ prisma: this.prisma, stripe: this.stripe }, tenantId);
    } catch (e) {
      this.logger.warn(
        `Tenant ${tenantId}: an open payment page could not be closed (${(e as Error).message})`,
      );
    }
  }

  /**
   * Undo a scheduled transition — a cancellation OR a scheduled downgrade. Nothing else
   * clears `downgradeToPlanKey` except the cron that applies it, so this is the tenant's
   * only self-service "keep my current plan"; it never touches planKey or the period.
   */
  async resume(tenantId: string, actorId?: string) {
    await this.assertNotOverdue(tenantId, "resume");
    const sub = await this.prisma.tenantSubscription.findUnique({ where: { tenantId } });
    if (!sub) throw new NotFoundException("No subscription.");

    // STRIPE-CANCEL-1: the mirror of cancel()'s Stripe-first write — undo the scheduled
    // cancellation with Stripe before touching our own row. A row with no stripeSubId takes the
    // existing path unchanged, and skips the tenant read below entirely: the `stripeSubId ==
    // null` branch is 100% of real production resumes today, so it must never pay for a query
    // it has no use for (a pool timeout on that read would 500 a resume that used to succeed).
    //
    // R1 (Opus F1+F2): call Stripe ONLY when cancelAtPeriodEnd is actually ARMED on a tenant
    // Stripe is still charging (tenant.status === "ACTIVE"). Two money defects otherwise:
    // (F1) a READ_ONLY tenant with a live Stripe sub — the un-repaired legacy cohort our cron
    // cancelled locally without ever telling Stripe — reaches resume() (the route is
    // allowlisted for READ_ONLY, and the web "Keep current plan" downgrade-undo control is
    // gated only on downgradeToPlanKey): an unconditional call here would RESUME Stripe
    // billing while resume() never restores tenant.status — the tenant pays for nothing.
    // (F2) when cancelAtPeriodEnd is already false (undoing a scheduled DOWNGRADE, never a
    // cancellation), calling Stripe here could silently revoke a cancellation the tenant made
    // in the Stripe customer portal that our local row never learned about — only
    // onSubscriptionUpdated syncs Stripe→local, and there is no ordering guard against this call.
    if (sub.stripeSubId && sub.cancelAtPeriodEnd === true) {
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true, readOnlyReason: true },
      });
      if (tenant?.status === "ACTIVE") {
        // W-1464 R-305 m2: resuming turns renewal charges back on, so it is walled (a request path: the coded 409).
        // Cancelling (cancel_at_period_end: true) only reduces what is charged and stays unwalled.
        await assertTenantLivePaymentsAllowed(this.prisma, tenantId);
        try {
          await this.stripe.updateSubscription(sub.stripeSubId, { cancel_at_period_end: false });
        } catch (err) {
          if (isStripeResourceMissing(err)) {
            // Nothing to resume — the provider subscription is gone, so there is no local write.
            throw new ConflictException(
              "The payment-provider subscription no longer exists — subscribe again to restore service.",
            );
          }
          this.logger.error(
            `STRIPE-CANCEL-1: resume() failed to resume the Stripe subscription for tenant ${tenantId} (stripeSubId ${sub.stripeSubId})`,
          );
          // R3: same UNCERTAIN-provider-outcome wording as cancel()'s 503.
          throw new ServiceUnavailableException(
            "The payment provider did not confirm the change — it may still apply. Check your subscription in a moment before retrying, or contact support.",
          );
        }
      } else {
        // STRIPE-RESUME-1: the tenant is not ACTIVE (e.g. READ_ONLY — the un-repaired legacy
        // cohort our cron cancelled locally without ever telling Stripe), so Stripe is
        // correctly skipped above — but there is nothing legitimate to "resume" locally
        // either: clearing cancelAtPeriodEnd here with nothing having changed at Stripe would
        // disarm the exact guard onPaymentSucceeded() reads (billing.service.ts), reinstating
        // the tenant ACTIVE (and booking a +1 MRR delta) the next time Stripe happens to fire
        // an invoice.payment_succeeded webhook for a subscription it was never told to stop.
        // Refuse instead, mirroring cancel()'s own handling of a state it cannot honour.
        // SA-832b: "subscribe again" is a dead end for a workspace a payment may not reinstate (subscribe() refuses it
        // with the coded 409), so say so - fixed copy that names no cause.
        if (tenant && !paymentReinstatable(tenant.status, tenant.readOnlyReason)) {
          throw new ConflictException(
            "The subscription cannot be resumed while the workspace is locked. Please contact support.",
          );
        }
        throw new ConflictException(
          "The subscription cannot be resumed while the workspace is read-only; subscribe again to restore service.",
        );
      }
    }

    const saved = await this.prisma.$transaction(async (tx) => {
      await lockTenantForLedger(tx, tenantId); // #2551 / SA-503a: Tenant before the subscription
      const row = await tx.tenantSubscription.update({
        where: { tenantId },
        data: {
          cancelAtPeriodEnd: false,
          downgradeToPlanKey: null,
          downgradeEffectiveAt: null,
          retainedUserIds: [],
        },
      });
      await this.events.emit(tenantId, BILLING_EVENTS.SUBSCRIPTION_RESUMED, {}, { actorId, tx });
      return row;
    });
    // Only undoing something armed is a change: an undo with nothing armed sends nothing.
    if (sub.cancelAtPeriodEnd || sub.downgradeToPlanKey) await this.alertNoCard(tenantId, "resume");
    await this.afterMoveDropped(tenantId, sub, saved);
    const view = await this.subscription.getSubscription(tenantId);
    // W-3058: the page's own figure. The plan is kept whether the mail goes out or not.
    const yearly = billingIntervalOf(saved) === "year";
    const price = yearly ? view.annualPrice : view.monthlyPrice;
    if ((sub.cancelAtPeriodEnd || sub.downgradeToPlanKey) && saved.periodEnd && price != null)
      await this.billingNotification
        .notifyPlanKept(tenantId, {
          version: sub.updatedAt,
          planName: view.planName,
          price,
          yearly,
          from: saved.periodEnd,
        })
        .catch((e) => this.logger.warn(`plan kept mail, tenant ${tenantId}: ${e.message}`));
    return view;
  }

  /**
   * STRIPE-CANCEL-2: the shared Stripe-propagation call `cancel()` makes both from the
   * READ_ONLY short-circuit (a live sub the cron cancelled locally without ever telling
   * Stripe) and from the ordinary with-row cancellation path — same call, same B107 error
   * semantics, one place to keep them identical.
   */
  private async propagateCancelToStripe(tenantId: string, stripeSubId: string): Promise<void> {
    try {
      await this.stripe.updateSubscription(stripeSubId, { cancel_at_period_end: true });
    } catch (err) {
      if (isStripeResourceMissing(err)) {
        // The Stripe subscription is already gone — nothing left to stop invoicing; the
        // deleted-subscription webhook handles the churn. Proceed with the local cancellation.
        this.logger.warn(
          `STRIPE-CANCEL-1: cancel() found Stripe subscription already gone for tenant ${tenantId} (stripeSubId ${stripeSubId}) — proceeding with local cancellation`,
        );
      } else {
        // Never log the raw error (may carry Stripe request/auth details) — tenantId +
        // stripeSubId only.
        this.logger.error(
          `STRIPE-CANCEL-1: cancel() failed to schedule the Stripe cancellation for tenant ${tenantId} (stripeSubId ${stripeSubId})`,
        );
        // R3: the local row really is unchanged, but claiming Stripe changed nothing too is
        // false on a timeout Stripe actually applied — describe the provider outcome as
        // UNCERTAIN instead.
        throw new ServiceUnavailableException(
          "The payment provider did not confirm the change — it may still apply. Check your subscription in a moment before retrying, or contact support.",
        );
      }
    }
  }

  /**
   * CHANGE-1 RULING (2026-09-13, lead — overturnable, owner informed): the READ_ONLY cohort's
   * ONLY Stripe instrument — cancels the subscription IMMEDIATELY (`stripe.cancelSubscription`)
   * rather than scheduling at period end, because this cohort already lost service at its last
   * period end and a period-end cancellation would let Stripe invoice a full period of nothing.
   * Every other cancel() path keeps using `propagateCancelToStripe()` unchanged. Same B107
   * error semantics as that helper: `resource_missing` logs and proceeds to the local
   * short-circuit; anything else throws a 503 with nothing written locally. Never log the raw
   * error. If this ruling is overturned, swap the ONE call site in `cancel()` back to
   * `propagateCancelToStripe()` — this method can then be deleted.
   */
  private async cancelReadOnlyStripeSubImmediately(
    tenantId: string,
    stripeSubId: string,
  ): Promise<void> {
    if (!(await endStripeSubscriptionNow(this.stripe, stripeSubId))) {
      // Never log the raw error (may carry Stripe request/auth details) — tenantId + stripeSubId only.
      this.logger.error(
        `STRIPE-CANCEL-2: cancel() failed to cancel the Stripe subscription immediately for tenant ${tenantId} (stripeSubId ${stripeSubId})`,
      );
      // Same UNCERTAIN-provider-outcome wording as propagateCancelToStripe()'s 503. Nothing
      // has been written locally at this point, and nothing below runs.
      throw new ServiceUnavailableException(
        "The payment provider did not confirm the change — it may still apply. Check your subscription in a moment before retrying, or contact support.",
      );
    }

    // FINDING-2: the pointer is dead once the subscription is confirmed cancelled or gone.
    // Dropping it makes a repeat cancel() short-circuit without touching Stripe at all, which
    // is what makes this branch idempotent rather than merely tolerant of a second call. Scoped
    // to the SAME stripeSubId so a concurrent re-subscribe that already wrote a new pointer is
    // never clobbered. This is the one local write the READ_ONLY branch makes, and it happens
    // only after a confirmed provider outcome.
    // ONE tx (Tenant lock first): the pointer release and the coupon reset commit together - a crash can
    // never leave a released pointer that still carries the old subscription's coupon columns.
    await this.prisma.$transaction(async (tx) => {
      await lockTenantForLedger(tx, tenantId);
      // A READ_ONLY tenant is not paying, so the coupon reset inside books 0.
      await releaseStripeSubscriptionTx(tx, this.events, tenantId, stripeSubId);
    });
  }

  /** W-2917: what an ended trial still has at Stripe (the stored subscription, open pay pages). */
  private openTrialCardEndTx(tx: Prisma.TransactionClient, tenantId: string, actorId?: string) {
    return openCardBillingEndTx(
      tx,
      { stripe: this.stripe, events: this.events },
      {
        tenantId,
        door: "trial_cancelled",
        actor: { kind: "TENANT_USER", id: actorId ?? null, source: "lock.cancel_clear_item" },
      },
    );
  }

  /**
   * Enable an add-on (prorated for the current cycle; SEAT_EXTRA adds seats).
   *
   * F1 (W1 review-fix round): the existence read, the delta-quantity computation, the row
   * write and the ledger emit below are a check-then-act sequence — without serialisation,
   * two concurrent calls for the same (tenantId, sku) can both read `priorQty` from the
   * pre-write state and both emit `ADDON_ENABLED` at the full delta, overstating MRR by a
   * ledger entry that never self-heals (the ledger is a running Σ amountDelta). This is the
   * SAME race `AddonService.enableAddon` (`addon.service.ts`) closed for the platform-admin
   * grant path — this tenant self-serve path (`POST /billing/addons/:sku/enable`, callable
   * by any OPERATOR) is more exposed and had no lock at all. The whole window is now wrapped
   * in `withAdvisoryLock`, on the SAME `"billing"` lock family and the SAME
   * `addon:<tenantId>:<sku>` key shape as the admin path, so an admin enable and a tenant
   * enable of the same add-on serialise against EACH OTHER too, not merely against
   * themselves. A second, now-serialised call re-reads the first call's committed write, so
   * `priorQty` already reflects it — an identical re-enable still nets `deltaQty === 0` and
   * emits nothing (the existing idempotent-repeat behaviour, unchanged: this method has no
   * "already active" refusal the way the admin path's boolean enable/disable does), and a
   * genuine quantity bump nets only the real incremental delta. Never add a second,
   * in-process lock on top of this (see `common/db-locks.ts`).
   */
  async enableAddon(
    tenantId: string,
    sku: string,
    quantity: number | undefined,
    actorId?: string,
    expectedQuantity?: number,
  ) {
    const version = await this.catalog.getPublishedCatalog();
    const skuDef = version.addonSkus.find((s) => s.sku === sku);
    if (!skuDef) throw new BadRequestException(`Unknown add-on "${sku}"`);
    if (!isSelfServiceAddon(sku)) throw new ForbiddenException(ADMIN_ONLY_ADDON_MESSAGE);
    const qty = Math.max(1, Math.trunc(quantity ?? 1));
    // M11: a one-per-workspace SKU is a boolean grant; a quantity above 1 is refused, never silently stored.
    if (!skuDef.stackable && qty > 1) {
      throw new BadRequestException({
        code: API_ERROR_CODES.ADDON_NOT_STACKABLE,
        message: ADDON_NOT_STACKABLE_MESSAGE,
      });
    }

    // F3 (#3129 sandbox checklist): an add-on the tenant's plan already bundles is never sold
    // again. Refused before the lock and before ANY Stripe call, row write or ledger event.
    const judged = await this.judgeAddon(tenantId, skuDef, version);
    if (judged.refusal) throw refusalException(judged.refusal);
    // SA-1099 §6 (WP5) + B554: what the workspace already holds / lacks, also before the lock and before Stripe.
    const held = await this.heldStateRefusal(tenantId, judged.def);
    if (held) throw refusalException(held);

    // FINDING-3 (round 3 review): same family and the same SKU-keyed shape as the admin path in
    // addon.service.ts, so the two paths serialise against each other and not merely within
    // themselves. This side is already SKU-native; the admin side normalises its addonKey
    // through LEGACY_ADDON_KEY_TO_SKU to land on this same key.
    const lockKey = `addon:${tenantId}:${sku}`;
    try {
      const result = await withAdvisoryLock(
        { family: "billing", key: lockKey, mode: "wait", waitMs: 10_000 },
        () => this.enableAddonLocked(tenantId, sku, judged.def, qty, actorId, expectedQuantity),
      );

      if (!result.acquired) {
        // Unreachable under `mode: "wait"` (it either acquires or the catch below maps a
        // `LockTimeoutError`) — kept only so this exhaustively narrows `LockResult` without
        // a cast, matching `addon.service.ts`'s own shape.
        throw new ServiceUnavailableException(
          `Could not enable add-on "${sku}" for tenant ${tenantId} — lock unavailable`,
        );
      }
      const outcome = result.value;
      if (outcome.changed) {
        this.entitlements.invalidate(tenantId);
        // B554: the feature resolver keeps its own 30 s cache; a stale one would show the next preview a workspace
        // that does not hold the add-on it just bought.
        this.authority?.invalidate(tenantId);
      }
      return {
        // Billed: what STRIPE prorated (authoritative; null when it could not be read back).
        // Unbilled: 0. The local `prorationPreview` is only an estimate and is never returned here.
        proratedNow: outcome.proratedNow,
        billing: outcome.billing,
        subscription: await this.subscription.getSubscription(tenantId),
      };
    } catch (e) {
      if (e instanceof LockTimeoutError || e instanceof LockUnavailableError) {
        this.logger.error(
          `Add-on "${sku}" lock unavailable for tenant ${tenantId}: ${(e as Error).message}`,
        );
        throw new ServiceUnavailableException(
          `Could not serialise enabling add-on "${sku}" for tenant ${tenantId} — retry shortly`,
        );
      }
      throw e;
    }
  }

  /**
   * How this tenant's self-serve add-ons are billed. Read-only; the preview uses it to word the
   * confirm sheet ("included at no charge" / "will appear on your next invoice" / a card charge).
   * The ONE place the billing mode is decided — switch the manual / pilot treatment here.
   */
  async addonBillingMode(tenantId: string): Promise<AddonBilling> {
    return (await this.addonBillingContext(tenantId)).mode;
  }

  private async addonBillingContext(tenantId: string) {
    const sub = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: {
        stripeSubId: true,
        stripeCustomerId: true,
        billingInterval: true,
        cycle: true,
        externalPayment: true,
        // B1079: read here so the mode decision (addonModeOf) honours a 100%-coupon (unbilled) tenant.
        couponFull: true,
      },
    });
    return { sub, mode: this.addonModeOf(sub) };
  }

  /**
   * Would a self-serve ENABLE be refused for this tenant, and why? The preview reads this so it can
   * never disagree with `enableAddon`, which throws the SAME objects: plan-included first (the
   * add-on is bundled, nothing to buy), then annual (a monthly item can't join a yearly Stripe
   * subscription online). Row-independent on purpose: the preview carries no quantity, and on
   * annual both a new item and a raise are refused. Never throws for an unknown SKU (null).
   */
  async addonEnableRefusal(tenantId: string, sku: string): Promise<AddonRefusal | null> {
    const version = await this.catalog.getPublishedCatalog();
    const skuDef = version.addonSkus.find((s) => s.sku === sku);
    if (!skuDef) return null;
    const judged = await this.judgeAddon(tenantId, skuDef, version);
    if (judged.refusal) return judged.refusal;
    // SA-1099 §6 (WP5) + B554: the same held-state refusals the enable throws (see heldStateRefusal).
    const held = await this.heldStateRefusal(tenantId, judged.def);
    if (held) return held;
    // SA-693: an ACTIVE comp is the platform's to manage, so the preview shows the same refusal the enable
    // call throws (and therefore no charge line), never a price for something that would not be billed.
    const row = await findAddonRow(this.prisma, tenantId, sku);
    if (row?.active && row.isComp) return ADDON_COMP_REFUSAL;
    const { sub, mode } = await this.addonBillingContext(tenantId);
    // M11: an ACTIVE row that no Stripe item bills can't be raised on a Stripe-billed tenant (the only
    // reason the preview is opened for an active row is a buy-more). Refused here so no quote is shown.
    if (row?.active && !row.stripeItemId && mode === "STRIPE") return ADDON_RAISE_UNBILLED_REFUSAL;
    return isAnnualStripeBilled(mode, sub) ? ADDON_ANNUAL_REFUSAL : null;
  }

  /** True when the tenant's status is TRIAL (the add-on preview words its copy for a first card charge). */
  async isTrialTenant(tenantId: string): Promise<boolean> {
    const t = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { status: true },
    });
    return t?.status === "TRIAL";
  }

  /**
   * SA-690 option A — the checkout lines for the add-ons no Stripe item bills yet.
   *
   * A trial's (or a pilot's) self-serve add-on is on at price 0 with no Stripe item. The card
   * checkout is where it starts to cost money, so each such SKU becomes ONE extra monthly line at the
   * CATALOG price and the row's quantity (never the stored 0 snapshot), tagged so the completion can
   * adopt the item (see `adoptCheckoutAddons`). Every ACTIVE billable self-serve SKU gets its line,
   * whatever `stripeItemId` its rows carry: the checkout is only ever created for a tenant with NO live
   * Stripe subscription (createCheckoutSession refuses one that has), so a pointer cannot be on a live
   * subscription — it is the stale remnant of a cancelled one, and the row must be billed on the new
   * subscription (a SKU held by several rows is still ONE line). Admin-granted SKUs, a SKU the plan
   * already bundles (F3) and a SKU the catalog no longer prices get no line.
   *
   * An ANNUAL checkout that would bill an add-on is refused (the same coded 409 the enable path
   * throws) — online add-ons are monthly items. Runs before ANY Stripe call.
   */
  async checkoutAddonLines(
    tenantId: string,
    interval: "month" | "year",
    // SA-733 D7: the catch-up DRY-RUN reads the same lines but writes nothing (no platform notice).
    // SA-1547 PR-5: `asPlanKey` judges inclusion on a plan the business is only PICKING (its published version), not the one it is on.
    opts: { quiet?: boolean; readOnly?: boolean; asPlanKey?: string } = {},
  ): Promise<{
    lineItems: ReturnType<typeof checkoutAddonLineItem>[];
    skus: string[];
    /** The catalog name of each line, `names[i]` for `lineItems[i]` (the pick confirm lists them). */
    names: string[];
    /** Quiet reads only: add-ons dropped for an unparseable includedAtPlan (a user's checkout throws instead). */
    invalid: { sku: string; value: string }[];
  }> {
    const invalid: { sku: string; value: string }[] = [];
    const none = { lineItems: [], skus: [], names: [], invalid };
    // SA-693: a comp is a platform grant — never billed, so never a line and never a reason to refuse.
    const active = await this.prisma.tenantAddon.findMany({
      where: billableAddonWhere({ tenantId, active: true }),
    });
    const bySku = new Map<string, any[]>();
    for (const row of active) {
      const code = addonSkuCode(row);
      if (!code || !isSelfServiceAddon(code)) continue;
      bySku.set(code, [...(bySku.get(code) ?? []), row]);
    }
    const toBill = [...bySku.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
    if (toBill.length === 0) return none;

    const version = await this.catalog.getPublishedCatalog();
    const billable: Array<{ def: PlanVersionWithCatalog["addonSkus"][number]; quantity: number }> =
      [];
    for (const [code, rows] of toBill) {
      const publishedDef = version.addonSkus.find((s) => s.sku === code);
      if (!publishedDef) {
        this.logger.error(
          `Checkout for tenant ${tenantId}: active add-on "${code}" is not in the published catalog — no line, it stays unbilled`,
        );
        continue;
      }
      // A plan-bundled SKU is never sold again: no line, nothing to announce. SA-815e: the line is priced at the
      // SKU of the tenant's own pinned version (the version its rows were written and will be billed at).
      const { refusal: included, def } = await this.judgeAddon(
        tenantId,
        publishedDef,
        version,
        opts.asPlanKey,
      );
      if (included) {
        if (included.reason !== "CATALOG_INVALID") continue;
        // B1102: an unparseable includedAtPlan fails closed — a user's checkout is refused (409); the quiet
        // catch-up read drops just this line (never billed) and carries on.
        if (!opts.quiet) throw refusalException(included);
        await this.skipInvalidCatalogAddon(tenantId, def.sku, included.value, false);
        invalid.push({ sku: def.sku, value: String(included.value) });
        continue;
      }
      // The row findAddonRow picks (oldest) decides the quantity — the same row the completion adopts onto.
      const oldest = [...rows].sort(
        (x, y) => Number(x.createdAt ?? 0) - Number(y.createdAt ?? 0),
      )[0];
      const quantity = Math.trunc(Number(oldest.quantity));
      if (!(quantity >= 1)) {
        // NIT1: nothing to bill. A line for it would charge one unit now and have the completion delete the item
        // and credit it straight back (a row below 1 is deleted Stripe-first) — and could refuse an annual
        // checkout over an add-on that bills nothing. NIT3: and, like the manual-activation path, the platform is
        // told its quantity is missing (once per row, best-effort) instead of the SKU vanishing from the checkout.
        this.logger.warn(
          `Checkout for tenant ${tenantId}: add-on "${code}" has quantity ${String(oldest.quantity)} — no line`,
        );
        if (!opts.quiet)
          await this.announceCheckoutQuantityMissing(tenantId, code, def.name, oldest);
        continue;
      }
      billable.push({ def, quantity });
    }
    if (billable.length === 0) return none;
    if (interval === "year") {
      // Same code as every annual refusal (the web keys on it), but this one says WHICH add-ons are in the way:
      // an owner staring at a refused checkout link needs the names to switch off, not "contact support".
      throw refusalException({
        code: API_ERROR_CODES.ADDON_ANNUAL_NOT_SUPPORTED,
        message:
          `Add-ons can't be billed on an annual plan online yet. Switch off ` +
          `${billable.map((b) => b.def.name).join(", ")} to continue, choose monthly billing, or contact support.`,
      });
    }
    return {
      lineItems: await Promise.all(
        billable.map(async (b) =>
          checkoutAddonLineItem({
            sku: b.def.sku,
            // a readOnly call (plan, census, payment-due) never touches Stripe: the id is deterministic
            productId: opts.readOnly
              ? stripeProductId("addon", b.def.sku)
              : await ensureAddonProduct(this.stripe.client, b.def.sku, b.def.name),
            monthlyPrice: b.def.monthlyPrice,
            quantity: b.quantity,
          }),
        ),
      ),
      skus: billable.map((b) => b.def.sku),
      names: billable.map((b) => b.def.name),
      invalid,
    };
  }

  /**
   * B1102: the catch-up open() met add-ons the quiet read dropped for an unparseable includedAtPlan. Writes the
   * same deduped platform notice the background billers write (best-effort, never throws).
   */
  async recordInvalidCatalogAddons(
    tenantId: string,
    invalid: readonly { sku: string; value: string }[],
  ): Promise<void> {
    for (const i of invalid) await this.skipInvalidCatalogAddon(tenantId, i.sku, i.value, true);
  }

  /**
   * SA-690 option A — the completion half. Called by `checkout.session.completed` AFTER the
   * activation crossing, with the subscription retrieved with its items' products expanded.
   *
   * For each add-on SKU (the checkout's tagged items, plus any active unbilled row the session had no
   * line for), under the shared `addon:<tenant>:<sku>` billing lock:
   *  - adopt: the ACTIVE row with no item takes the item — stripeItemId, Stripe's actual unit price as
   *    its priceSnapshot, the item's quantity — by compare-and-swap, and books its ONE stored → actual
   *    delta. A redelivery finds the item already set and does nothing, books nothing. The trial
   *    period is never retro-billed.
   *  - (a) the row is inactive or missing: the item is deleted Stripe-first, with prorations.
   *  - (b) the row already holds a DIFFERENT item: the row's item stays, the new one is deleted.
   *  - (c) an active row with no item and no line (enabled after the session was created): the enable
   *    path — adopt an unreferenced matching item, else create one.
   * Never two items for one SKU. One SKU failing does not strand the others; the first failure is
   * rethrown AFTER them so the webhook fails and Stripe redelivers (the whole thing is idempotent).
   */
  async adoptCheckoutAddons(
    tenantId: string,
    stripeSub: any,
    ctx: { sessionId?: string | null; listedSkus?: readonly string[] } = {},
  ): Promise<void> {
    const subId: string | null = typeof stripeSub?.id === "string" ? stripeSub.id : null;
    if (!subId) return;
    const bySku = new Map<string, CheckoutAddonItem[]>();
    for (const item of checkoutAddonItems(stripeSub)) {
      bySku.set(item.sku, [...(bySku.get(item.sku) ?? []), item]);
    }
    // Every item on the subscription this checkout made (the base plan's too): a row pointing at an item that
    // is NOT among them points at a dead subscription — it is STALE (the checkout only ever runs for a tenant
    // with no live subscription), whatever the row says.
    const currentItemIds = new Set<string>(
      ((stripeSub?.items?.data ?? []) as Array<{ id?: unknown }>)
        .map((i) => i.id)
        .filter((id): id is string => typeof id === "string"),
    );
    const billableRows = await this.prisma.tenantAddon.findMany({
      where: billableAddonWhere({ tenantId }),
      // oldest first: which row gets the item, and which the notice, must not depend on storage order
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    });
    const active = billableRows.filter((r) => r.active);
    const unbilledOnThisSub = (r: { stripeItemId?: string | null }) =>
      !r.stripeItemId || !currentItemIds.has(r.stripeItemId);
    // SHOULD-1: a SKU the checkout LISTED (session/subscription metadata) must have a recognised item. One that
    // has none (the product not expanded, an unrecognised shape) is an anomaly: its item may well exist and bill,
    // so it must NEVER fall into (c) below — that would create a SECOND item. It fails the webhook, loudly.
    // S1: but only while a row could still be owed that item. A SKU whose billable rows are all inactive (or
    // gone), whose quantity is below 1, or whose row holds a pointer that is live on this subscription has
    // nothing to attach: its item was legitimately deleted (an earlier delivery's orphan cleanup) or never
    // needed — so a redelivery must not alert, and must not 409-loop for days.
    const missing = (ctx.listedSkus ?? []).filter(
      (sku) =>
        !bySku.has(sku) &&
        active.some(
          (r) => addonSkuCode(r) === sku && Number(r.quantity) >= 1 && unbilledOnThisSub(r),
        ),
    );
    // (c): active rows nothing bills on THIS subscription (no item, or a stale one) and this checkout had no line for.
    // A self-serve row is billed at its catalog price (a trial's is still $0 here). An ADMIN-ONLY row is billed only
    // when {@link isStripeBillableAddonRow} accepts it (SA-815d: priced above zero AND equal to its billing catalog
    // price; active, not a comp, not seat plumbing) - the cancellation lock leaves such a row ON, so this is the
    // checkout that brings it back to a bill. An admin-priced row that does NOT match (a catalog-$0 SKU, a custom
    // price above or below the catalog) is skipped untouched - no item, no snapshot rewrite - and one platform
    // notice per row asks for its billing to be set up at the agreed price. A $0 admin-only row stays unbilled.
    // SA-815a: resolved ONCE per checkout, from the tenant's pin; the same version prices the judge here and the
    // re-judge + bill under the SKU's lock (adoptCheckoutSku -> billUnbilledRow).
    let pricing: PlanVersionWithCatalog | null = null;
    // The admin-only row this loop ACCEPTED per SKU: adoptCheckoutSku bills exactly that row (never a re-selection
    // by SKU, which could pick an older row of the same family the predicate rejected).
    const acceptedRowOf = new Map<string, string>();
    const mismatched = new Set<string>();
    for (const row of active) {
      const code = addonSkuCode(row);
      if (!(unbilledOnThisSub(row) && code && !bySku.has(code) && !missing.includes(code)))
        continue;
      if (isSelfServiceAddon(code)) {
        bySku.set(code, []);
        continue;
      }
      if (!isPricedBillableCandidate(row)) continue;
      pricing ??= await this.addonPricingCatalog(tenantId);
      const def = (await pricedAddonSku(this.catalog, pricing, code)) ?? undefined;
      if (isStripeBillableAddonRow(row, def?.monthlyPrice)) {
        bySku.set(code, []);
        acceptedRowOf.set(code, row.id);
      } else {
        await this.noteAddonPricedNotBilled(tenantId, row.id, code, def?.name ?? code, subId);
        mismatched.add(code);
      }
    }
    // G1a: a SKU whose only candidate row is a mismatch bills nothing here, so an item an earlier delivery left
    // for it (adopted on a lost claim, or created whose strict delete threw) is removed - under the SKU's lock.
    for (const code of [...mismatched].sort()) {
      if (!bySku.has(code)) await this.sweepStrandedUnderLock(tenantId, code, subId);
    }
    if (bySku.size === 0 && missing.length === 0) return;

    let changed = false;
    let firstError: Error | null = null;
    // Set (and logged once) by the first SKU that finds the tenant no longer stores this subscription.
    const state: {
      superseded: boolean;
      mode?: AddonBilling;
      pricing?: PlanVersionWithCatalog;
    } = { superseded: false, pricing: pricing ?? undefined };
    for (const sku of [...bySku.keys()].sort()) {
      try {
        const adopted = await this.runUnderAddonLock(tenantId, sku, () =>
          this.adoptCheckoutSku(
            tenantId,
            sku,
            bySku.get(sku) ?? [],
            subId,
            currentItemIds,
            ctx,
            state,
            acceptedRowOf.get(sku),
          ),
        );
        changed = changed || adopted;
      } catch (err) {
        // W-1464: the wall holds the change for a business that is not PRODUCTION. A webhook never throws that 409
        // (Stripe would retry an event that cannot succeed): it is recorded as held and acknowledged.
        if (isLivePaymentsRefusal(err)) {
          await recordLivePaymentsHeld(
            { prisma: this.prisma, logger: this.logger },
            {
              tenantId,
              entityType: "stripe_checkout_session",
              entityId: ctx.sessionId ?? null,
              what: `checkout add-on ${sku} quantity change`,
            },
          );
          continue;
        }
        firstError ??= err instanceof Error ? err : new Error(String(err));
        this.logger.error(
          `Checkout add-on "${sku}" tenant ${tenantId}: adoption failed (the webhook is retried): ${(err as Error).message}`,
        );
      }
    }
    if (changed) {
      this.entitlements.invalidate(tenantId);
      this.authority?.invalidate(tenantId); // B554: the resolver's own cache, as in enableAddon
    }
    // a superseded subscription's items are not this tenant's business any more: no "missing item" alert for them
    if (missing.length > 0 && !state.superseded) {
      await this.alertListedAddonItemsMissing(tenantId, subId, missing, ctx.sessionId ?? null);
      firstError ??= new ConflictException({
        code: API_ERROR_CODES.ADDON_CHECKOUT_ITEM_MISSING,
        message:
          "The checkout listed add-ons that no recognised subscription item carries, so they were not attached. The checkout is retried.",
      });
    }
    if (firstError) throw firstError;
  }

  /**
   * SHOULD-1: ONE platform notice per checkout session (a redelivery of the same session writes none) naming
   * the SKUs that were listed but had no recognised item. Never fails the webhook by itself — the caller is
   * already throwing the coded refusal.
   */
  private async alertListedAddonItemsMissing(
    tenantId: string,
    subId: string,
    skus: readonly string[],
    sessionId: string | null,
  ): Promise<void> {
    const label = await this.tenantLabelOf(tenantId);
    const message =
      `Checkout ${sessionId ?? "(unknown session)"} for ${label} listed add-ons ${skus.join(", ")} but no Stripe item for ` +
      `them was recognised on ${subId} — they were NOT billed here and no second item was created; check the ` +
      `subscription in Stripe.`;
    this.logger.error(`Tenant ${tenantId}: ${message}`);
    await this.raiseAdminAlertOnce(
      tenantId,
      AdminAuditAction.ADDON_CHECKOUT_ITEMS_UNRECOGNISED,
      `${AdminAuditAction.ADDON_CHECKOUT_ITEMS_UNRECOGNISED}:${sessionId ?? subId}`,
      message,
      { skus: [...skus], subscriptionId: subId, checkoutSessionId: sessionId },
    );
  }

  /**
   * A platform notice written at most once per `dedupeKey` (the advisory lock serialises two deliveries, the
   * second sees the first's committed row). Best-effort: a failure is logged and never thrown.
   */
  private async raiseAdminAlertOnce(
    tenantId: string,
    action: string,
    dedupeKey: string,
    message: string,
    meta: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"admin-alert"}), hashtext(${dedupeKey}))`;
        const seen = await tx.auditLog.findFirst({
          where: {
            tenantId,
            entityType: ADMIN_AUDIT_ENTITY,
            action,
            meta: { path: ["dedupeKey"], equals: dedupeKey },
          },
          select: { id: true },
        });
        if (seen) return;
        await writeAdminNotice(tx, { tenantId, action, message, meta: { ...meta, dedupeKey } });
      });
    } catch (err) {
      this.logger.error(
        `Tenant ${tenantId}: the platform notice "${action}" could not be written: ${(err as Error).message}`,
      );
    }
  }

  /** The `addon:<tenant>:<sku>` billing lock enable/disable and the admin path hold, as a 503 on timeout. */
  private async runUnderAddonLock<T>(
    tenantId: string,
    sku: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      const result = await withAdvisoryLock(
        { family: "billing", key: `addon:${tenantId}:${sku}`, mode: "wait", waitMs: 10_000 },
        fn,
      );
      if (!result.acquired) {
        throw new ServiceUnavailableException(
          `Could not serialise add-on "${sku}" for tenant ${tenantId} — lock unavailable`,
        );
      }
      return result.value;
    } catch (e) {
      if (e instanceof LockTimeoutError || e instanceof LockUnavailableError) {
        this.logger.error(
          `Add-on "${sku}" lock unavailable for tenant ${tenantId}: ${(e as Error).message}`,
        );
        throw new ServiceUnavailableException(
          `Could not serialise add-on "${sku}" for tenant ${tenantId} — retry shortly`,
        );
      }
      throw e;
    }
  }

  /** One SKU of `adoptCheckoutAddons`, inside its lock. True when a row was written. */
  private async adoptCheckoutSku(
    tenantId: string,
    sku: string,
    items: CheckoutAddonItem[],
    subId: string,
    currentItemIds: ReadonlySet<string>,
    ctx: { sessionId?: string | null },
    state: { superseded: boolean; mode?: AddonBilling; pricing?: PlanVersionWithCatalog },
    /** An ADMIN-ONLY SKU: the one row the (c) loop accepted. Billed as itself, re-judged under the lock. */
    acceptedRowId?: string,
  ): Promise<boolean> {
    // Under this SKU's add-on lock: is this subscription still the one the tenant stores? A newer one may have
    // replaced it since the caller looked (A applied, sub_A paused, B applied — or B committing between the
    // caller's read and now). Then NOTHING is written for the SKU: no item created or touched on the old
    // subscription, no pointer moved off the new one's items, nothing booked.
    const stored = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: { stripeSubId: true },
    });
    if ((stored?.stripeSubId ?? null) !== subId) {
      if (!state.superseded) {
        state.superseded = true;
        this.logger.warn(
          `Checkout add-ons tenant ${tenantId}: subscription ${subId} is no longer the stored one ` +
            `(${stored?.stripeSubId ?? "none"}) — nothing adopted, created or touched on it`,
        );
      }
      return false;
    }
    // SA-693: only a BILLABLE row (never a comp) can own an item. A SKU whose only rows are comps has
    // no row here, so a checkout item for it is an orphan (deleted), and no item is ever created for it.
    const rowWhere = acceptedRowId ? { id: acceptedRowId, tenantId } : addonRowWhere(tenantId, sku);
    const rowOrder = [{ active: "desc" as const }, { createdAt: "asc" as const }];
    // A redelivery: when this SKU has items on the subscription, the row that already OWNS one of them is the
    // row in question - never an older row of the same SKU family, which would be handed the same item.
    const owner =
      !acceptedRowId && items.length > 0 && currentItemIds.size > 0
        ? await this.prisma.tenantAddon.findFirst({
            where: billableAddonWhere({
              ...rowWhere,
              active: true,
              stripeItemId: { in: [...currentItemIds] },
            }),
            orderBy: rowOrder,
          })
        : null;
    const row =
      owner ??
      (await this.prisma.tenantAddon.findFirst({
        where: billableAddonWhere(rowWhere),
        orderBy: rowOrder,
      }));
    // A pointer that is not on the current subscription is STALE: the row is as good as unbilled, and every
    // write below swaps it by compare-and-swap on that very value (`pointer`). `currentItemIds` is only the
    // snapshot this delivery took BEFORE it got the lock — a racing delivery may have created the item and
    // stored its pointer since — so a pointer the snapshot lacks is confirmed against Stripe's LIVE list,
    // under this lock, before it is ever treated as stale (never a second item, never a swap on a guess).
    const pointer: string | null = row?.stripeItemId ?? null;
    const stale =
      pointer != null &&
      !currentItemIds.has(pointer) &&
      !(await this.itemIsOnSubscription(tenantId, sku, pointer, subId));
    // B1079: a couponFull tenant is UNBILLED (the ONE mode decision). The checkout's own add-on LINES made
    // items, so they go (Stripe-first, prorated, strict) exactly like an orphan: the row stays as it is - on,
    // priced 0, no item - and no item is ever adopted or created for it. Read once per completion; a Stripe
    // read failure throws (the webhook is retried), never a guess.
    if (items.length > 0 && row?.active) {
      state.mode ??= await this.checkoutAddonMode(tenantId, subId);
      if (state.mode !== "STRIPE") {
        this.logger.warn(
          `Checkout add-on "${sku}" tenant ${tenantId}: add-on billing mode ${state.mode} (a 100% coupon) — the checkout's item is removed, the add-on stays unbilled`,
        );
        for (const i of items)
          await this.deleteOrphanItem(i.itemId, tenantId, sku, STRICT_PRORATED);
        return false;
      }
    }
    if (items.length === 0) {
      return row?.active && (!pointer || stale)
        ? this.billUnbilledRow(
            tenantId,
            sku,
            row,
            subId,
            pointer,
            ctx,
            acceptedRowId ? { adminOnly: true, pricing: state.pricing } : {},
          )
        : false;
    }
    if (!row?.active) {
      // (a) nothing owns these items any more (switched off between session and completion).
      for (const i of items) await this.deleteOrphanItem(i.itemId, tenantId, sku, STRICT_PRORATED);
      return false;
    }
    if (pointer && !stale) {
      // A redelivery (the row already holds this item) or (b) (it holds a DIFFERENT one that IS on the
      // current subscription): the row's item stays and every other item of the SKU goes — never two
      // items per SKU. A stale pointer never gets here: it is replaced by the adoption below.
      for (const i of items.filter((x) => x.itemId !== pointer)) {
        await this.deleteOrphanItem(i.itemId, tenantId, sku, STRICT_PRORATED);
      }
      return false;
    }
    const [keep, ...extra] = items;
    // PERMANENT (S4 refinement): a quantity below 1 — the row's, or a readable item's own — can never be
    // billed and a retry cannot fix it. The items go (Stripe-first, prorated, strict), the platform is told,
    // and the webhook RESOLVES: throwing here would only redeliver the same unusable state for days.
    if (!(row.quantity >= 1) || (keep.quantityReadable && keep.quantity < 1)) {
      await this.removeUnusableCheckoutItems(
        tenantId,
        sku,
        items,
        row.quantity,
        keep.quantity,
        subId,
        ctx,
      );
      return false;
    }
    // TRANSIENT: the item exists and BILLS but its price/quantity cannot be read from what Stripe sent — a
    // retry may read it. It can never be skipped quietly: refuse with a code (the webhook is retried and the
    // failure is loud) rather than leave a live item nothing owns.
    if (keep.unitAmountCents == null || !keep.quantityReadable) {
      this.logger.error(
        `Checkout add-on "${sku}" tenant ${tenantId}: item ${keep.itemId} has no readable price/quantity — refused`,
      );
      throw new ConflictException({
        code: API_ERROR_CODES.ADDON_CHECKOUT_ITEM_UNREADABLE,
        message:
          "A checkout add-on item has no readable price or quantity, so it was not attached. The checkout is retried.",
      });
    }
    const price = fromCents(keep.unitAmountCents);
    // The ROW's quantity wins (SA ruling): the tenant may have changed it after the session was
    // created, and an entitlement is never quietly cut down to what the session carried. Stripe is
    // brought to the row's quantity first (Stripe-first, prorated — a raise bills, a reduce credits),
    // exactly the billed quantity-change path; a failure fails the webhook with nothing written.
    if (keep.quantity !== row.quantity) {
      // W-1464 R-282 M2: raising or cutting a billed item changes what the subscription charges. Not a test business,
      // before the Stripe call and outside the try below.
      await assertTenantLivePaymentsAllowed(this.prisma, tenantId);
      try {
        await this.stripe.client.subscriptionItems.update(keep.itemId, {
          quantity: row.quantity,
          proration_behavior: "create_prorations",
        });
      } catch (err) {
        this.logger.error(
          `Checkout add-on "${sku}" tenant ${tenantId}: could not set item ${keep.itemId} to the row's quantity ${row.quantity}: ${(err as Error).message}`,
        );
        throw new ServiceUnavailableException(ADDON_ENABLE_BILLING_FAILED);
      }
    }
    const adopted = await this.claimAddonItem(
      tenantId,
      sku,
      row.id,
      keep.itemId,
      price,
      keep.quantity,
      row.quantity,
      pointer,
      subId,
      ctx,
    );
    // The row changed under us (switched off / given another item / another quantity): fail so the
    // retry re-reads it and lands on (a), (b) or a fresh reconcile — the item is never left unowned
    // and billing.
    if (!adopted) throw new ConflictException(ADDON_ENABLE_BILLING_FAILED);
    for (const i of extra) await this.deleteOrphanItem(i.itemId, tenantId, sku, STRICT_PRORATED);
    return true;
  }

  /**
   * Is `itemId` on the subscription RIGHT NOW? A live listing — not an earlier snapshot. When the subscription
   * has more items than one page shows and the item is not on it, the answer is "yes" (cannot say it is absent:
   * never replace on a guess); a Stripe failure fails the call (the webhook is retried).
   */
  private async itemIsOnSubscription(
    tenantId: string,
    sku: string,
    itemId: string,
    subId: string,
  ): Promise<boolean> {
    try {
      const list = await this.stripe.client.subscriptionItems.list({
        subscription: subId,
        limit: 100,
      });
      if ((list.data as Array<{ id?: string }>).some((i) => i.id === itemId)) return true;
      return list.has_more === true;
    } catch (err) {
      this.logger.error(
        `Checkout add-on "${sku}" tenant ${tenantId}: could not list ${subId}'s items to check ${itemId}: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(ADDON_ENABLE_BILLING_FAILED);
    }
  }

  /**
   * NIT3: an active billable self-serve row with a quantity below 1 was left off a checkout. One platform notice
   * per ROW (the dedupe key is its id, so repeated checkout links do not repeat it), same wording class as the
   * manual-activation path's "quantity missing". Best-effort: it never fails the checkout.
   */
  private async announceCheckoutQuantityMissing(
    tenantId: string,
    sku: string,
    addonName: string,
    row: { id: string; quantity: unknown },
  ): Promise<void> {
    const label = await this.tenantLabelOf(tenantId);
    const quantity = Number(row.quantity);
    const shown = Number.isFinite(quantity) ? quantity : 0;
    await this.raiseAdminAlertOnce(
      tenantId,
      AdminAuditAction.ADDON_CHECKOUT_ITEM_UNUSABLE,
      `${AdminAuditAction.ADDON_CHECKOUT_ITEM_UNUSABLE}:quantity_missing:${tenantId}:${sku}:${row.id}`,
      `Add-on ${addonName} for ${label} was left off the checkout: quantity missing (row ${shown}) — set it, then send a new checkout link. Nothing is billed for it until then.`,
      { reason: "quantity_missing", sku, rowQuantity: shown, rowId: row.id },
    );
  }

  /**
   * The permanent half of S4: every Stripe item of `sku` on the checkout subscription is deleted (strictly:
   * a Stripe failure fails the webhook BEFORE anything is written), then ONE platform notice names the
   * tenant, the SKU, both quantities and the removed item ids. A notice that cannot be written is logged
   * with the ids and never fails the webhook — the items are already gone, so a retry could not repair it.
   */
  private async removeUnusableCheckoutItems(
    tenantId: string,
    sku: string,
    items: CheckoutAddonItem[],
    rowQuantity: number,
    itemQuantity: number,
    subId: string,
    ctx: { sessionId?: string | null },
  ): Promise<void> {
    for (const i of items) await this.deleteOrphanItem(i.itemId, tenantId, sku, STRICT_PRORATED);
    const itemIds = items.map((i) => i.itemId);
    const label = await this.tenantLabelOf(tenantId);
    const message =
      `Checkout add-on ${sku} for ${label} has no usable quantity (row ${rowQuantity}, item ${itemQuantity}): ` +
      `its Stripe item${itemIds.length === 1 ? "" : "s"} ${itemIds.join(", ")} ${itemIds.length === 1 ? "was" : "were"} ` +
      `removed and nothing is billed for it — fix the quantity.`;
    this.logger.error(`Tenant ${tenantId}: ${message}`);
    try {
      await this.prisma.$transaction((tx) =>
        writeAdminNotice(tx, {
          tenantId,
          action: AdminAuditAction.ADDON_CHECKOUT_ITEM_UNUSABLE,
          message,
          meta: {
            sku,
            rowQuantity,
            itemQuantity,
            itemIds,
            subscriptionId: subId,
            checkoutSessionId: ctx.sessionId ?? null,
          },
        }),
      );
    } catch (err) {
      this.logger.error(
        `Tenant ${tenantId}: the notice for the removed checkout add-on items ${itemIds.join(",")} could not be written: ${(err as Error).message}`,
      );
    }
  }

  /**
   * The adoption write: under the tenant row lock (house order), re-read the row and — only while it
   * is still ACTIVE, still holds EXACTLY the pointer it was judged on (`expectedItemId`: none, or a stale
   * one) and still has the quantity Stripe was just set to — set its item and price and book its ledger delta. Compare-and-swap, so a redelivery (or a racing writer)
   * books nothing twice. The row KEEPS its own quantity (`rowQuantity`); `itemQuantity` is what the
   * Stripe item carried when it was adopted:
   *  1. adoption: stored → actual (price × itemQuantity), then
   *  2. when the two quantities differ, the quantity change at the actual price (itemQuantity →
   *     rowQuantity) — the +/- the reconcile above bills or credits in Stripe.
   * Both are signed amounts of the one run-rate; their sum is actual price × rowQuantity − stored.
   */
  private async claimAddonItem(
    tenantId: string,
    sku: string,
    rowId: string,
    itemId: string,
    price: number,
    itemQuantity: number,
    rowQuantity: number,
    expectedItemId: string | null,
    subId: string,
    ctx: { sessionId?: string | null; source?: "checkout" | "plan_change" },
    /** The price the caller judged the row at (when it judged one): a different stored price loses the claim. */
    expectedPriceSnapshot?: unknown,
  ): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      await lockTenantForLedger(tx, tenantId);
      // Under the tenant row lock: still the subscription the tenant stores? (a newer one may have committed
      // since adoptCheckoutSku's own read, between its Stripe calls and this write) — never adopt onto a
      // superseded subscription: a lost claim fails the call, the webhook is retried, and the redelivery skips.
      const stored = await tx.tenantSubscription.findUnique({
        where: { tenantId },
        select: { stripeSubId: true },
      });
      if ((stored?.stripeSubId ?? null) !== subId) return false;
      const current = await tx.tenantAddon.findUnique({ where: { id: rowId } });
      if (
        !current?.active ||
        (current.stripeItemId ?? null) !== expectedItemId ||
        current.isComp ||
        current.quantity !== rowQuantity ||
        (expectedPriceSnapshot !== undefined &&
          toCents(Number(current.priceSnapshot ?? 0)) !==
            toCents(Number(expectedPriceSnapshot ?? 0)))
      ) {
        return false;
      }
      const { count } = await updateAddonRowsTx(tx, this.events, {
        where: billableAddonWhere({
          id: rowId,
          active: true,
          stripeItemId: expectedItemId,
          quantity: rowQuantity,
          priceSnapshot: current.priceSnapshot,
        }),
        data: { stripeItemId: itemId, priceSnapshot: price },
        actor: { kind: "SYSTEM", id: null, source: "checkout.adopt" },
      });
      if (count !== 1) return false;
      const payload = {
        billed: true,
        source: ctx.source ?? "checkout",
        ...(ctx.sessionId ? { sessionId: ctx.sessionId } : {}),
      };
      await emitAddonDelta(tx, this.events, {
        tenantId,
        sku,
        before: { priceSnapshot: current.priceSnapshot, quantity: rowQuantity },
        after: { priceSnapshot: price, quantity: itemQuantity },
        payload: { quantity: itemQuantity, ...payload },
      });
      if (itemQuantity !== rowQuantity) {
        await emitAddonDelta(tx, this.events, {
          tenantId,
          sku,
          before: { priceSnapshot: price, quantity: itemQuantity },
          after: { priceSnapshot: price, quantity: rowQuantity },
          payload: { quantity: rowQuantity, reconciled: true, ...payload },
        });
      }
      return true;
    });
  }

  /**
   * SA-786: a plan move below the including plan, STRIPE mode, AFTER the plan change committed. For each row that
   * is STILL an active, non-comp, quantity-1 row at $0 with no item (re-read now, so a replay makes ZERO Stripe
   * calls), creates ONE monthly item at the catalog price of the TARGET version and claims it onto the row
   * (`billUnbilledRow`: adopt-or-create plus the guarded claim, the annual skip, strict orphan deletion).
   *
   * `prorationDate` (a scheduled downgrade) is the new period's start: Stripe's live `current_period_start` must
   * equal it to the second, else Stripe has not renewed yet or has drifted and this THROWS before any item is
   * created (never prorated from a guessed date). The caller turns a throw into `markNeedsReconcile` plus a notice.
   */
  async billAddonsLeavingInclusion(
    tenantId: string,
    rows: readonly { id: string; code: string; quantity: number }[],
    toSkus: readonly AddonSkuDef[],
    source: "plan_change",
    opts: LeavingBillOpts,
  ): Promise<{ billed: string[]; skipped: string[] }> {
    const out = { billed: [] as string[], skipped: [] as string[] };
    const due: { id: string; code: string; quantity: number }[] = [];
    for (const r of rows) {
      const cur = await this.prisma.tenantAddon.findUnique({ where: { id: r.id } });
      if (isLeavingDue(tenantId, cur)) due.push(r);
      else out.skipped.push(r.code);
    }
    if (due.length === 0) return out;
    const sub = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: {
        stripeSubId: true,
        externalPayment: true,
        couponFull: true,
        billingInterval: true,
        cycle: true,
      },
    });
    const subId = sub?.stripeSubId;
    // Only a live, monthly, non-coupon Stripe subscription is billed through an item; every other mode was
    // handled at the plan write (MANUAL re-priced, UNBILLED stays at $0) or stays unbilled by policy (annual).
    const mode = addonBillingModeOf(this.stripe.isConfigured, sub);
    if (!subId || mode !== "STRIPE" || isAnnualStripeBilled(mode, sub)) {
      out.skipped.push(...due.map((r) => r.code));
      return out;
    }
    if (opts.prorationDate) {
      const live = stripeSubscriptionPeriod(await this.stripe.getSubscription(subId));
      const want = Math.floor(opts.prorationDate.getTime() / 1000);
      if (!live || Math.floor(live.periodStart.getTime() / 1000) !== want) {
        throw new ConflictException(
          `Stripe's current period start is not ${opts.prorationDate.toISOString()}: not renewed yet or drifted; add-on not billed`,
        );
      }
    }
    for (const r of due) {
      const skuDef = toSkus.find((s) => s.sku === r.code);
      if (!skuDef) {
        out.skipped.push(r.code);
        continue;
      }
      // G1a: create-and-claim under the SKU's add-on lock, like enable / disable / checkout adoption, so a
      // stranded-item sweep (which runs under it) never sees this item created but not yet claimed. Lock order:
      // tenant-price (the callers may hold it) BEFORE addon:<tenant>:<sku>, never the reverse (db-locks.ts).
      // One row at a time, never nested in another add-on lock. The row is re-judged under the lock: an enable or
      // a checkout that ran first may already have billed or changed it (then nothing is created).
      const billed = await this.runUnderAddonLock(tenantId, r.code, async () => {
        const cur = await this.prisma.tenantAddon.findUnique({ where: { id: r.id } });
        if (!isLeavingDue(tenantId, cur)) return false;
        return this.billUnbilledRow(
          tenantId,
          r.code,
          { id: r.id, quantity: r.quantity },
          subId,
          null,
          { source },
          { skuDef, prorationBehavior: opts.prorationBehavior, prorationDate: opts.prorationDate },
        );
      });
      (billed ? out.billed : out.skipped).push(r.code);
    }
    return out;
  }

  /**
   * (c) An ACTIVE row with no Stripe item and no checkout line (enabled after the session was
   * created): bill it through the enable path — adopt an unreferenced matching item, else create one
   * (catalog price, the row's quantity) — then adopt it onto the row. Skipped, with a log, when the
   * subscription is annual (online add-ons are monthly items), the plan already bundles the SKU, or
   * the catalog no longer prices it: the row stays as it is, never retro-billed. A lost compare-and-swap
   * (the row changed after the item exists) FAILS the call (MUST-2) so the webhook is retried — never a
   * quiet 200 with an item nothing owns.
   */
  private async billUnbilledRow(
    tenantId: string,
    sku: string,
    row: {
      id: string;
      quantity: number;
      priceSnapshot?: unknown;
      addonKey?: string;
      sku?: string | null;
      active?: boolean | null;
      isComp?: boolean | null;
    },
    subId: string,
    expectedItemId: string | null,
    ctx: { sessionId?: string | null; source?: "checkout" | "plan_change" },
    o: {
      /**
       * SA-815d: an ADMIN-ONLY row. {@link isStripeBillableAddonRow} is re-applied HERE, under the add-on lock, to
       * the row actually being billed: a mismatch takes the skip path (no item, no rewrite, the idempotent notice).
       */
      adminOnly?: boolean;
      /**
       * An ADMIN-ONLY row's price catalog: the version the (c) loop judged it on (the tenant's pinned one). It is
       * re-resolved from the same pin when absent. The row is judged AND billed at this version's SKU price.
       */
      pricing?: PlanVersionWithCatalog;
      /** SA-786: priced from the TARGET version's SKU instead of the published one. */
      skuDef?: AddonSkuDef;
      prorationBehavior?: LeavingBillOpts["prorationBehavior"];
      prorationDate?: Date;
    } = {},
  ): Promise<boolean> {
    // SA-815e: the row's price is the SKU of the tenant's own pinned version ({@link pricedAddonSku}) - for an
    // ADMIN-ONLY row the very version the (c) loop judged it on; a plan change prices its TARGET (`o.skuDef`).
    const skuDef = o.adminOnly
      ? ((await pricedAddonSku(
          this.catalog,
          o.pricing ?? (await this.addonPricingCatalog(tenantId)),
          sku,
        )) ?? undefined)
      : ((o.skuDef as CatalogAddonSku | undefined) ?? (await this.pinnedSkuOf(tenantId, sku)));
    if (!skuDef) {
      // N1: the catalog no longer lists the SKU. A row with a stored price above zero has been booked at that
      // price by the reactivation crossing while nothing can bill it: say so, never drop out silently.
      this.logger.error(
        `Add-on "${sku}" tenant ${tenantId}: the tenant's catalog has no such SKU - not billed`,
      );
      if (Number(row.priceSnapshot ?? 0) > 0) {
        await this.noteAddonPricedNotBilled(tenantId, row.id, sku, sku, subId);
      }
      return false;
    }
    if (o.adminOnly) {
      const judged = { addonKey: "", ...row };
      if (!isStripeBillableAddonRow(judged, skuDef.monthlyPrice)) {
        if (isPricedBillableCandidate(judged)) {
          await this.noteAddonPricedNotBilled(tenantId, row.id, sku, skuDef.name, subId);
        }
        // G1a: an item an earlier delivery adopted (lost claim) or created (strict delete threw) for this SKU
        // would otherwise keep billing: nothing holds it and this path now bills nothing.
        await this.removeStrandedAddonItems(tenantId, sku, subId);
        return false;
      }
    }
    const included = await this.planIncludedRefusal(tenantId, skuDef);
    if (included) {
      // B1102: background path, no user to refuse — never bill it, say so, never throw the billing.
      if (included.reason === "CATALOG_INVALID") {
        await this.skipInvalidCatalogAddon(tenantId, sku, included.value, true);
      }
      return false;
    }
    // B1079: the ONE mode decision (`addonModeOf`), like enable/disable. A couponFull tenant is UNBILLED:
    // the row stays as it is (price 0, no item) - this is the only place a checkout completion CREATES an item.
    // A plan change decides the mode from the stored row (the caller already did); a checkout reads Stripe.
    const mode =
      ctx.source === "plan_change"
        ? addonBillingModeOf(
            this.stripe.isConfigured,
            await this.prisma.tenantSubscription.findUnique({
              where: { tenantId },
              select: { stripeSubId: true, externalPayment: true, couponFull: true },
            }),
          )
        : await this.checkoutAddonMode(tenantId, subId);
    if (mode !== "STRIPE") {
      this.logger.warn(
        `Checkout add-on "${sku}" tenant ${tenantId}: add-on billing mode ${mode} (a 100% coupon, or no live Stripe billing) — no Stripe item, the add-on stays unbilled`,
      );
      return false;
    }
    const sub = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: { billingInterval: true, cycle: true },
    });
    if (isAnnualStripeBilled(mode, { stripeSubId: subId, ...sub })) {
      this.logger.warn(
        `Checkout add-on "${sku}" tenant ${tenantId}: annual subscription — the add-on stays unbilled`,
      );
      return false;
    }
    if (!(row.quantity >= 1)) return false; // a row always carries at least one unit
    const quantity = row.quantity;
    const billed = await this.adoptOrCreateAddonItem(tenantId, sku, skuDef, subId, quantity, {
      prorationBehavior: o.prorationBehavior,
      prorationDate: o.prorationDate,
    });
    let adopted: boolean;
    try {
      adopted = await this.claimAddonItem(
        tenantId,
        sku,
        row.id,
        billed.itemId,
        // The same cents the item was created at, through the pricing helpers (never inline rounding).
        fromCents(toCents(Number(skuDef.monthlyPrice))),
        quantity,
        row.quantity,
        expectedItemId,
        subId,
        ctx,
        // The price the row was JUDGED at: a re-price after the judgement loses the compare-and-swap.
        row.priceSnapshot,
      );
    } catch (err) {
      // MUST-2: the item THIS call created is removed STRICTLY — a failed removal fails the webhook,
      // never a customer billed for an item nothing tracks.
      if (billed.createdItemId) {
        await this.deleteOrphanItem(billed.createdItemId, tenantId, sku, STRICT_PRORATED);
      }
      throw err;
    }
    if (!adopted) {
      // MUST-2: the row changed under us (switched off / another quantity / given another item). An item is
      // live in Stripe — created just now, or an unreferenced one adopted above — and no row owns it, so
      // this can never answer 200: remove what THIS call created (strictly), then fail the webhook so the
      // retry re-reads the row and lands on a clean case. An adopted orphan is left for that retry.
      if (billed.createdItemId) {
        await this.deleteOrphanItem(billed.createdItemId, tenantId, sku, STRICT_PRORATED);
      }
      throw new ConflictException(ADDON_ENABLE_BILLING_FAILED);
    }
    return true;
  }

  /**
   * The "already in your plan" refusal: the SKU's `includedAtPlan` (the plan at and above which the
   * catalog bundles it free, the same rule the choose-plan quote prices with) is at or below the
   * tenant's CURRENT plan. The plan resolves as everywhere else here: the subscription's planKey,
   * else the legacy `Tenant.plan` enum.
   *
   * SA-815a: "included" is judged by the tenant's OWN catalog version (`inclusionCatalogFor`: subscription pin, else
   * tenant pin, else published), not by the `skuDef` the caller read from the published catalog. A SKU the pinned
   * version predates falls back to the caller's definition (as the entitlement resolver does). `published` is the
   * published version the caller already holds (reused when it is the resolved one); an UNPINNED tenant reads
   * nothing extra, because the caller's definition IS its version's.
   */
  private async planIncludedRefusal(
    tenantId: string,
    skuDef: CatalogAddonSku,
    published?: PlanVersionWithCatalog | null,
  ): Promise<AddonRefusal | null> {
    return (await this.judgeAddon(tenantId, skuDef, published)).refusal;
  }

  /**
   * SA-1099 §6 (WP5, R22) and B554: the two refusals of a SELF-SERVE enable that come from what the workspace holds
   * today rather than from its plan's catalog. The enable throws them and the proration preview returns the SAME
   * object, so the confirm sheet can never promise a sale the call refuses. Nothing is written or called first.
   *
   *  1. `ADDON_ALREADY_INCLUDED`: every flag the SKU grants is already effective without it (a courtesy flag, an
   *     override, another SKU). Owner Q4 (2026-11-04): stop selling Forecasting to a workspace that already has it;
   *     any credit for past sales is the owner's own action from `report-noop-addons.mjs`. Self-serve only (the back
   *     office enable never comes through here); a workspace that already holds this SKU's row is the idempotent
   *     repeat / buy-more path and is left as it was; an empty `grantsFlags` and a capacity SKU are never refused
   *     (see {@link addonOfferState}, the one state the add-on list reads too); a resolver that cannot answer sells, as before, with a warning.
   *  2. `FEATURE_REQUIRES_UNMET` (B554): a registry row this SKU bills (`billing.skus`) declares a `requires` the
   *     workspace does not meet. The tenant cannot acknowledge it, so it is a plain refusal here (the back office
   *     can, through `acknowledgeUnmetRequires`). No self-serve SKU's row declares one today; the check is what
   *     stops the first one that does from selling a feature that cannot work. A check that fails any other way
   *     (a read error, an unknown key) warns and sells, like the resolver outage in 1.
   */
  private async heldStateRefusal(
    tenantId: string,
    def: CatalogAddonSku,
    opts?: { asPlan?: { planKey: string; versionId: string } },
  ): Promise<AddonRefusal | null> {
    if (!this.authority) return null;
    const wantsFlagCheck = (def.grantsFlags?.length ?? 0) > 0 && !isCapacityAddon(def);
    const billedRows = FEATURE_REGISTRY.filter(
      (f) => f.requires && f.billing.skus.includes(def.sku),
    );
    if (!wantsFlagCheck && billedRows.length === 0) return null;

    const held = await findAddonRow(this.prisma, tenantId, def.sku);
    if (wantsFlagCheck && !held?.active) {
      const effective = await this.effectiveForOfferState(tenantId, def, opts?.asPlan);
      if (effective && addonOfferState(def, effective, held?.active === true) === "already-have") {
        return addonAlreadyIncludedRefusal(def.name);
      }
    }
    for (const feature of billedRows) {
      try {
        await this.authority.assertFeatureRequiresMet(tenantId, feature.key, false);
      } catch (err) {
        const body = (
          err as { getResponse?: () => { code?: string; missing?: string } }
        ).getResponse?.();
        if (body?.code !== API_ERROR_CODES.FEATURE_REQUIRES_UNMET) {
          // SA-1099 A-3 note 5 (R-3): the requires check failing is not a refusal. Same stance as the resolver above:
          // an outage warns and the sale goes ahead; only a real unmet `requires` stops it.
          this.logger.warn(
            `Add-on "${def.sku}" tenant ${tenantId}: the requires check for ${feature.key} could not run (${(err as Error)?.message ?? "unknown error"}) - the sale goes ahead`,
          );
          continue;
        }
        return {
          code: API_ERROR_CODES.FEATURE_REQUIRES_UNMET,
          message: `${def.name} needs ${body.missing ?? "another feature"} first, which your workspace does not have yet.`,
        };
      }
    }
    return null;
  }

  /**
   * What is effective for {@link heldStateRefusal}'s flag half, keyed by feature key, or null when it cannot be read
   * (never a refusal: the caller sells, with the warning written here).
   *
   * Without `asPlan` it is the workspace's CURRENT answer (`resolveAll`), the enable's question. With `asPlan` (SA-1099
   * A-3 note 2, F-WP5-1: `subscribe` changes the plan, so the question is "does the plan this call lands on already
   * serve it?") it is the TARGET plan's answer from `FeaturePreviewService.preview(...)`'s `after` side, the one
   * preview home SV-12 pins, never a second resolver copy. `serving` is the resolver's `effective`, courtesy included.
   */
  private async effectiveForOfferState(
    tenantId: string,
    def: CatalogAddonSku,
    asPlan?: { planKey: string; versionId: string },
  ): Promise<EffectiveByKey | null> {
    if (!asPlan) {
      const resolved = await this.authority?.resolveAll(tenantId);
      if (resolved) return resolved.byKey;
      this.logger.warn(
        `Add-on "${def.sku}" tenant ${tenantId}: the resolver could not answer - the already-included check is skipped`,
      );
      return null;
    }
    try {
      if (!this.preview) throw new Error("no preview service wired");
      const { after } = await this.preview.preview(tenantId, {
        planKey: asPlan.planKey,
        versionId: asPlan.versionId,
      });
      return new Map(after.map((f) => [f.key, { effective: f.serving }]));
    } catch (err) {
      this.logger.warn(
        `Add-on "${def.sku}" tenant ${tenantId}: the preview of plan ${asPlan.planKey} could not answer (${(err as Error)?.message ?? "unknown error"}) - the already-included check is skipped`,
      );
      return null;
    }
  }

  /**
   * {@link planIncludedRefusal}'s verdict AND the definition it was judged on (SA-815e): the SKU as the tenant's own
   * pinned version lists it ({@link pricedAddonSku}), which is also the version an enable writes, a preview quotes and
   * a checkout bills the row's price at.
   */
  private async judgeAddon(
    tenantId: string,
    skuDef: CatalogAddonSku,
    published?: PlanVersionWithCatalog | null,
    asPlanKey?: string,
  ): Promise<{ refusal: AddonRefusal | null; def: CatalogAddonSku }> {
    if (asPlanKey !== undefined) {
      // SA-1099 A-3 note 2 (F-WP5-1): `subscribe` lands on the PUBLISHED version of the TARGET plan, so that is what is
      // judged: the caller's published definition, the target's key, never the workspace's current plan or pin.
      if (skuDef.includedAtPlan == null) return { refusal: null, def: skuDef };
      const verdict = inclusionOf(skuDef, asPlanKey);
      if (verdict.kind === "CATALOG_INVALID") {
        return { refusal: addonCatalogInvalid(verdict.sku, verdict.value), def: skuDef };
      }
      return {
        refusal: verdict.kind === "INCLUDED" ? addonIncludedRefusal(skuDef.name) : null,
        def: skuDef,
      };
    }
    const [sub, tenant] = await Promise.all([
      this.prisma.tenantSubscription.findUnique({
        where: { tenantId },
        select: { planKey: true, planVersionId: true },
      }),
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { plan: true, planVersionId: true },
      }),
    ]);
    const pinned = resolvePlanVersionId(sub, tenant)
      ? await inclusionCatalogFor(this.catalog, sub, tenant, published)
      : null;
    const def = pinned
      ? ((await pricedAddonSku(this.catalog, pinned, skuDef.sku, published)) ?? skuDef)
      : skuDef;
    if (def.includedAtPlan == null) return { refusal: null, def };
    const planKey = this.resolveFromPlanKey(sub?.planKey, tenant?.plan);
    // B1102: one parser. A key no plan answers to FAILS CLOSED (reason CATALOG_INVALID), never "not included".
    const verdict = inclusionOf(def, planKey);
    if (verdict.kind === "CATALOG_INVALID") {
      return { refusal: addonCatalogInvalid(verdict.sku, verdict.value), def };
    }
    return { refusal: verdict.kind === "INCLUDED" ? addonIncludedRefusal(def.name) : null, def };
  }

  /**
   * SA-815d: an add-on row an admin priced above zero that no card item bills (the catalog prices its SKU at $0 or
   * not at all, or the row carries a custom price): logged, and ONE platform notice per row (a redelivery writes
   * none). Nothing is created, rewritten or booked. The notice reads the row's CURRENT price at send time (it never
   * shows a price the row no longer has) and is skipped when the row is no longer an active priced billable row, or
   * when `subId` is no longer the subscription the tenant stores (a replaced checkout has nothing to say).
   * Best-effort: never throws.
   */
  private async noteAddonPricedNotBilled(
    tenantId: string,
    rowId: string,
    sku: string,
    name: string,
    subId: string | null,
  ): Promise<void> {
    try {
      const [cur, stored] = await Promise.all([
        this.prisma.tenantAddon.findUnique({
          where: { id: rowId },
          select: { active: true, isComp: true, priceSnapshot: true },
        }),
        this.prisma.tenantSubscription.findUnique({
          where: { tenantId },
          select: { stripeSubId: true },
        }),
      ]);
      if ((stored?.stripeSubId ?? null) !== subId) {
        this.logger.warn(
          `Add-on "${sku}" tenant ${tenantId}: subscription ${subId} is no longer the stored one - no priced-not-billed notice`,
        );
        return;
      }
      if (!cur?.active || cur.isComp || !(Number(cur.priceSnapshot ?? 0) > 0)) return;
      const price = `$${roundMoney(Number(cur.priceSnapshot)).toFixed(2)}`;
      this.logger.error(
        `Add-on "${sku}" tenant ${tenantId}: priced at ${price} but no card item bills it (not at the catalog price) - skipped, not billed`,
      );
      await this.raiseAdminAlertOnce(
        tenantId,
        AdminAuditAction.ADDON_PRICED_NOT_BILLED,
        `${AdminAuditAction.ADDON_PRICED_NOT_BILLED}:${rowId}`,
        `${name} is priced at ${price} for this workspace but has no card billing. Set up its billing at the agreed price.`,
        { sku, rowId, priceSnapshot: Number(cur.priceSnapshot) },
      );
    } catch (err) {
      this.logger.error(
        `Add-on "${sku}" tenant ${tenantId}: the priced-not-billed notice could not be written: ${(err as Error).message}`,
      );
    }
  }

  /**
   * B1102: a BACKGROUND reader met an add-on whose catalog `includedAtPlan` names no plan. Its Stripe item is
   * not created (the caller returns without billing it), the sku is logged (no tenant slug), and — unless the
   * caller is a dry-run — one deduped platform notice names it. Best-effort: never throws.
   */
  private async skipInvalidCatalogAddon(
    tenantId: string,
    sku: string,
    value: string | undefined,
    audit: boolean,
  ): Promise<void> {
    this.logger.error(
      `Add-on "${sku}": catalog includedAtPlan "${value}" names no plan — skipped, not billed`,
    );
    if (!audit) return;
    const label = await this.tenantLabelOf(tenantId);
    await this.raiseAdminAlertOnce(
      tenantId,
      AdminAuditAction.ADDON_CATALOG_INVALID,
      `${AdminAuditAction.ADDON_CATALOG_INVALID}:${sku}:${value}`,
      `Add-on ${sku} was not billed for ${label}: the catalog's includedAtPlan "${value}" is not a plan — fix the catalog entry.`,
      { sku, value },
    );
  }

  /**
   * The ONE place a tenant's add-on billing mode is decided. STRIPE is checked FIRST: nothing ever
   * clears `externalPayment`, so a tenant that was manually activated and LATER pays by card carries
   * both, and must be billed through Stripe (same order as onboarding's payment.recorded). Only
   * without a live Stripe subscription does `externalPayment` mean "the owner invoices by hand".
   * A live Stripe subscription with `couponFull` is the exception: UNBILLED (B1079).
   */
  private addonModeOf(
    sub:
      | {
          stripeSubId?: string | null;
          externalPayment?: boolean | null;
          couponFull?: boolean | null;
        }
      | null
      | undefined,
  ): AddonBilling {
    // ONE rule, shared with the plan-move helpers (addon-inclusion.ts): B1079 - a live Stripe subscription with
    // `couponFull` (a 100% coupon) is UNBILLED; STRIPE is checked before `externalPayment`.
    return addonBillingModeOf(this.stripe.isConfigured, sub);
  }

  /** Display name of the tenant for platform notices (never throws; falls back to the id). */
  private async tenantLabelOf(tenantId: string): Promise<string> {
    try {
      const t = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { slug: true, name: true },
      });
      return t?.name ?? t?.slug ?? tenantId;
    } catch {
      return tenantId;
    }
  }

  /** A platform notice for a manually-invoiced tenant (see manual-invoice-notice.ts). */
  private writeManualInvoiceNotice(tx: any, n: ManualInvoiceNotice): Promise<void> {
    return writeManualInvoiceNotice(tx, n);
  }

  /**
   * The pending proration invoice items of `itemId` on the customer's next invoice, as Stripe holds
   * them right now. API 2026-08-26.dahlia (pinned, verified against the sandbox + the SDK types): an
   * InvoiceItem has NO `created` field (its creation time is `date`), and the subscription item a
   * proration line belongs to is `parent.subscription_details.subscription_item` (the old top-level
   * `subscription_item` is gone). null when Stripe cannot be read. Never throws.
   */
  private async pendingProrationLines(
    sub: { stripeCustomerId?: string | null } | null,
    itemId: string,
  ): Promise<any[] | null> {
    if (!sub?.stripeCustomerId) return null;
    try {
      const list = await this.stripe.client.invoiceItems.list({
        customer: sub.stripeCustomerId,
        pending: true,
        limit: 100,
      });
      return (list?.data ?? []).filter(
        (ii: any) =>
          ii?.proration === true && ii?.parent?.subscription_details?.subscription_item === itemId,
      );
    } catch (err) {
      this.logger.warn(
        `Could not read Stripe's pending proration for item ${itemId}: ${(err as Error).message}`,
      );
      return null;
    }
  }

  /**
   * The ids of `itemId`'s pending proration lines BEFORE a change — the baseline `readStripeProration`
   * diffs against. null when unreadable (the figure is then null too, never a guess).
   */
  private async pendingProrationIds(
    sub: { stripeCustomerId?: string | null } | null,
    itemId: string,
  ): Promise<Set<string> | null> {
    const lines = await this.pendingProrationLines(sub, itemId);
    return lines ? new Set(lines.map((l: any) => String(l.id))) : null;
  }

  /**
   * What Stripe actually prorated for `itemId` in THIS call — the pending proration lines of that
   * subscription item that were not there before the call (`before`, from `pendingProrationIds`), in
   * dollars. B1110 / F6: told apart by id, not by a time window: a clock window (the old `now - 2 s`)
   * let a change made within seconds of the previous one pull that change's lines into its own
   * figure (147.20 for 98.13, 49.06 for -49.07). A brand-new item has no prior lines, so `before` is
   * empty. null when it cannot be read (the add-on is on and billed regardless; the amount then simply
   * shows on the next invoice). Never throws.
   */
  private async readStripeProration(
    sub: { stripeCustomerId?: string | null } | null,
    itemId: string,
    before: ReadonlySet<string> | null,
  ): Promise<number | null> {
    if (!before) return null;
    const lines = await this.pendingProrationLines(sub, itemId);
    const mine = (lines ?? []).filter((ii: any) => !before.has(String(ii.id)));
    if (mine.length === 0) return null;
    const cents = mine.reduce((sum: number, ii: any) => sum + Number(ii.amount ?? 0), 0);
    return fromCents(cents);
  }

  /**
   * ORPHAN adoption. If Stripe created an item but every response was lost (timeout), we returned a
   * 503 with no item id and never cleaned up — a user retry would then create a SECOND item. So,
   * under the add-on lock and BEFORE creating, list the subscription's items and adopt a matching
   * (metadata {tenantId, sku}) item no row of this tenant references; delete any extra matching
   * unreferenced items. Returns the adopted item id, or null when there is nothing to adopt.
   * A listing failure refuses the enable (fail closed): we cannot rule out an orphan.
   */
  private async adoptOrphanItem(
    tenantId: string,
    sku: string,
    stripeSubId: string,
    qty: number,
  ): Promise<string | null> {
    try {
      const list = await this.stripe.client.subscriptionItems.list({
        subscription: stripeSubId,
        limit: 100,
      });
      const mine = (list?.data ?? []).filter((i: any) => isOwnedAddonItem(i, tenantId, sku));
      if (mine.length === 0) return null;
      const referenced = await this.prisma.tenantAddon.findMany({
        where: { tenantId, stripeItemId: { in: mine.map((i: any) => i.id) } },
        select: { stripeItemId: true },
      });
      const refIds = new Set(referenced.map((r: any) => r.stripeItemId));
      const orphans = mine.filter((i: any) => !refIds.has(i.id));
      if (orphans.length === 0) return null;
      const [keep, ...extra] = orphans;
      for (const e of extra) await this.deleteOrphanItem(e.id, tenantId, sku);
      if (Number(keep.quantity) !== qty) {
        await this.stripe.client.subscriptionItems.update(keep.id, {
          quantity: qty,
          proration_behavior: "create_prorations",
        });
      }
      this.logger.warn(
        `Add-on "${sku}" tenant ${tenantId}: adopted unreferenced Stripe item ${keep.id} instead of creating another`,
      );
      return keep.id as string;
    } catch (err) {
      this.logger.error(
        `Add-on "${sku}" tenant ${tenantId}: could not check Stripe for an orphaned item: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(ADDON_ENABLE_BILLING_FAILED);
    }
  }

  /**
   * B1079: the add-on billing mode for a checkout COMPLETION, decided by `addonModeOf` like every other
   * path. At completion `couponFull` is not synced yet (the handler syncs it LAST), so it is read the way
   * the sync reads it - Stripe's retrieve + upcoming-invoice preview (`readCouponStateFromStripe`, never
   * the webhook payload) - and the stored column is the fallback only when Stripe has nothing to say
   * (an ended subscription / no upcoming invoice). A `externalPayment` row is never couponFull (as in the
   * sync). A Stripe failure THROWS: the webhook is retried, no item is ever created on a guess.
   */
  private async checkoutAddonMode(tenantId: string, subId: string): Promise<AddonBilling> {
    const stored = await this.prisma.tenantSubscription.findUnique({
      where: { tenantId },
      select: { externalPayment: true, couponFull: true },
    });
    const externalPayment = stored?.externalPayment === true;
    let couponFull = !externalPayment && stored?.couponFull === true;
    if (!externalPayment) {
      const reading = await readCouponStateFromStripe(this.stripe, subId);
      if (reading.kind === "state") couponFull = reading.state.full;
    }
    return this.addonModeOf({ stripeSubId: subId, externalPayment, couponFull });
  }

  /**
   * G1a: the admin-only skip path bills nothing, so an item RouteFlow owns for THIS SKU that no row holds is
   * stranded: an orphan an earlier delivery adopted (its claim was lost) or created (its strict delete threw)
   * keeps charging the customer. Called UNDER the add-on lock of `sku` (the checkout, enable, disable and the
   * plan-change bill all create-and-claim under it, so none is mid-flight) and only for items older than
   * {@link STRANDED_ITEM_MIN_AGE_SECONDS} (belt and braces). Removes
   * (strict, prorated: the customer is credited) every item of this tenant and SKU (`isOwnedAddonItem`, the
   * recognizer `adoptOrphanItem` uses: never the plan item, never another SKU) that NO TenantAddon row of the
   * tenant, active or not, holds. One audit notice per removed item. A listing or delete failure flags the
   * tenant (`markNeedsReconcile`) and raises a notice naming the items; it never throws out of the webhook.
   */
  private async removeStrandedAddonItems(
    tenantId: string,
    sku: string,
    subId: string,
  ): Promise<void> {
    let stranded: string[] = [];
    try {
      const ids: string[] = []; // owned and old enough to remove
      const young: string[] = []; // owned, but too new (or of unreadable age) to remove
      const cutoff = Math.floor(Date.now() / 1000) - STRANDED_ITEM_MIN_AGE_SECONDS;
      let after: string | undefined;
      for (let page = 0; page < 10; page++) {
        const list: any = await this.stripe.client.subscriptionItems.list({
          subscription: subId,
          limit: 100,
          ...(after ? { starting_after: after } : {}),
        });
        const data: any[] = list?.data ?? [];
        for (const i of data) {
          if (!isOwnedAddonItem(i, tenantId, sku)) continue;
          // an item without a readable creation time is spared too (never guess it is old)
          if (typeof i.created === "number" && i.created < cutoff) ids.push(i.id as string);
          else young.push(i.id as string);
        }
        if (list?.has_more !== true || data.length === 0) break;
        after = data[data.length - 1].id as string;
      }
      const owned = [...ids, ...young];
      if (owned.length === 0) return;
      const held = new Set(
        (
          await this.prisma.tenantAddon.findMany({
            where: { tenantId, stripeItemId: { in: owned } },
            select: { stripeItemId: true },
          })
        ).map((r: { stripeItemId: string | null }) => r.stripeItemId),
      );
      const spared = young.filter((id) => !held.has(id));
      if (spared.length > 0) await this.flagSparedYoungItems(tenantId, sku, subId, spared);
      stranded = ids.filter((id) => !held.has(id));
      for (const itemId of [...stranded]) {
        await this.deleteOrphanItem(itemId, tenantId, sku, STRICT_PRORATED);
        stranded = stranded.filter((id) => id !== itemId);
        await this.raiseAdminAlertOnce(
          tenantId,
          AdminAuditAction.ADDON_STRANDED_ITEM_REMOVED,
          `${AdminAuditAction.ADDON_STRANDED_ITEM_REMOVED}:${itemId}`,
          `Add-on ${sku} had a card item (${itemId}) that no add-on row held: it was removed and the customer credited.`,
          { sku, itemId, subscriptionId: subId, reason: STRANDED_ITEM_REASON },
        );
      }
    } catch (err) {
      await this.flagStrandedFailure(tenantId, sku, subId, stranded, err);
    }
  }

  /**
   * G1a: owned, unheld card items the sweep spared ONLY because they are younger than
   * {@link STRANDED_ITEM_MIN_AGE_SECONDS}. They are most likely a concurrent delivery's item, but if one is a real
   * strand nothing else would ever revisit it, so it is never silent: the tenant is flagged for reconcile and ONE
   * notice per item (idempotent) names it. Never throws (a redelivery storm is not wanted).
   */
  private async flagSparedYoungItems(
    tenantId: string,
    sku: string,
    subId: string,
    itemIds: readonly string[],
  ): Promise<void> {
    this.logger.warn(
      `Add-on "${sku}" tenant ${tenantId}: unheld card item(s) ${itemIds.join(",")} are younger than ${STRANDED_ITEM_MIN_AGE_SECONDS}s - not removed, flagged for reconcile`,
    );
    await markNeedsReconcile(
      { prisma: this.prisma, logger: this.logger },
      {
        tenantId,
        stripeSubId: subId,
        local: { youngUnheldAddonItems: [...itemIds], sku },
        error: SPARED_ITEM_REASON,
      },
    );
    for (const itemId of itemIds) {
      await this.raiseAdminAlertOnce(
        tenantId,
        AdminAuditAction.ADDON_STRANDED_ITEM_SPARED,
        `${AdminAuditAction.ADDON_STRANDED_ITEM_SPARED}:${itemId}`,
        `A card item for ${sku} (${itemId}) may be stranded; it was too new to remove safely. Check it in Stripe.`,
        { sku, itemId, subscriptionId: subId, reason: SPARED_ITEM_REASON },
      );
    }
  }

  /**
   * G1a: {@link removeStrandedAddonItems} under the SKU's add-on lock, for a caller that holds none (the (c) loop's
   * mismatch branch). Does nothing when `subId` is no longer the stored subscription. A lock that cannot be taken
   * is handled like a failed delete (flag + notice), never thrown.
   */
  private async sweepStrandedUnderLock(
    tenantId: string,
    sku: string,
    subId: string,
  ): Promise<void> {
    try {
      await this.runUnderAddonLock(tenantId, sku, async () => {
        const stored = await this.prisma.tenantSubscription.findUnique({
          where: { tenantId },
          select: { stripeSubId: true },
        });
        if ((stored?.stripeSubId ?? null) !== subId) return;
        await this.removeStrandedAddonItems(tenantId, sku, subId);
      });
    } catch (err) {
      await this.flagStrandedFailure(tenantId, sku, subId, [], err);
    }
  }

  /** A stranded item that could not be removed (or read): flag the tenant, one notice, never throw. */
  private async flagStrandedFailure(
    tenantId: string,
    sku: string,
    subId: string,
    itemIds: readonly string[],
    err: unknown,
  ): Promise<void> {
    this.logger.error(
      `Add-on "${sku}" tenant ${tenantId}: a stranded Stripe item could not be removed (${itemIds.join(",") || "items unread"}): ${(err as Error).message}`,
    );
    await markNeedsReconcile(
      { prisma: this.prisma, logger: this.logger },
      {
        tenantId,
        stripeSubId: subId,
        local: { strandedAddonItems: [...itemIds], sku },
        error: err,
      },
    );
    // No item id to name (the lock or the listing failed): the log and the reconcile flag are the record.
    if (itemIds.length === 0) return;
    await this.raiseAdminAlertOnce(
      tenantId,
      AdminAuditAction.ADDON_STRANDED_ITEM_STUCK,
      `${AdminAuditAction.ADDON_STRANDED_ITEM_STUCK}:${tenantId}:${sku}:${itemIds.join(",")}`,
      `Add-on ${sku} may still bill a card item no add-on row holds (${itemIds.join(", ")}). Remove it in Stripe.`,
      { sku, itemIds: [...itemIds], subscriptionId: subId, reason: STRANDED_ITEM_REASON },
    );
  }

  /**
   * Removal of a Stripe item no row owns. Default: best-effort (an item THIS call created but could
   * not commit a row for). `prorate` credits the unused time (`create_prorations`); `rethrow` fails the
   * caller on a Stripe error other than "already gone" — a checkout webhook must be retried, never
   * leave the customer billed for an item nothing tracks.
   */
  private async deleteOrphanItem(
    itemId: string,
    tenantId: string,
    sku: string,
    opts: { prorate?: boolean; rethrow?: boolean } = {},
  ): Promise<void> {
    try {
      if (opts.prorate) {
        await this.stripe.client.subscriptionItems.del(itemId, {
          proration_behavior: "create_prorations",
        });
      } else {
        await this.stripe.client.subscriptionItems.del(itemId);
      }
    } catch (err) {
      if (!isStripeResourceMissing(err)) {
        this.logger.error(
          `Add-on "${sku}" for tenant ${tenantId}: could not remove orphan Stripe item ${itemId}: ${(err as Error).message}`,
        );
        if (opts.rethrow) throw err;
      }
    }
  }

  /**
   * ONE Stripe item for a self-serve add-on on a live subscription: adopt a matching unreferenced
   * item (a previous attempt whose response was lost), else create the product + monthly item at the
   * CATALOG price with `create_prorations`. `createdItemId` is set only for an item THIS call created
   * (the caller removes it if no row can take it). A failure refuses with fixed copy (503).
   */
  private async adoptOrCreateAddonItem(
    tenantId: string,
    sku: string,
    skuDef: PlanVersionWithCatalog["addonSkus"][number],
    subId: string,
    qty: number,
    opts: {
      prorationBehavior?: LeavingBillOpts["prorationBehavior"];
      /** Pinned proration instant (a plan change bills one full period from the new period start). */
      prorationDate?: Date;
    } = {},
  ): Promise<{ itemId: string; createdItemId: string | null }> {
    // W-1464 R-282 M2: adopting an orphan item (a quantity update) and creating one both change what the subscription
    // charges; adoptOrphanItem is reached only through here. Not a test business, before the first Stripe call.
    await assertTenantLivePaymentsAllowed(this.prisma, tenantId);
    const adopted = await this.adoptOrphanItem(tenantId, sku, subId, qty);
    if (adopted) return { itemId: adopted, createdItemId: null };
    try {
      const productId = await ensureAddonProduct(this.stripe.client, sku, skuDef.name);
      const item = await this.stripe.client.subscriptionItems.create(
        {
          subscription: subId,
          quantity: qty,
          proration_behavior: opts.prorationBehavior ?? "create_prorations",
          ...(opts.prorationDate
            ? { proration_date: Math.floor(opts.prorationDate.getTime() / 1000) }
            : {}),
          price_data: {
            currency: "usd",
            unit_amount: toCents(Number(skuDef.monthlyPrice)),
            recurring: { interval: "month" },
            product: productId,
          },
          metadata: { tenantId, sku },
        },
        // Per-ATTEMPT key: protects this one request against a transport retry creating a second
        // item, yet a later attempt (e.g. after an orphan was cleaned up) is never answered with
        // the earlier, deleted item.
        { idempotencyKey: `addon-item:${tenantId}:${sku}:${randomUUID()}` },
      );
      return { itemId: item.id as string, createdItemId: item.id as string };
    } catch (err) {
      this.logger.error(
        `Add-on "${sku}" tenant ${tenantId}: Stripe item create failed: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException(ADDON_ENABLE_BILLING_FAILED);
    }
  }

  /**
   * The enable critical section (runs under the `addon:<tenant>:<sku>` advisory lock).
   *
   * BILLED = Stripe configured AND the tenant has a `stripeSubId`. Then, for a new / re-activated
   * add-on, ONE Stripe subscription item is created (inline `price_data`, explicit
   * `create_prorations`) BEFORE any row is written; a Stripe failure refuses the call with fixed
   * copy and leaves no enabled row and no ledger event. The ledger books the add-on only after
   * Stripe succeeded, inside the same transaction as the row.
   *
   * UNBILLED (a free pilot with no `stripeSubId`, or Stripe not configured): the add-on is on, the
   * row's `priceSnapshot` is explicitly 0 and the ledger books nothing — never revenue we do not bill.
   * A row that was ALREADY active is never retro-billed: a same-qty re-enable is a no-op and a row
   * with no Stripe item keeps its stored snapshot.
   */
  private async enableAddonLocked(
    tenantId: string,
    sku: string,
    skuDef: PlanVersionWithCatalog["addonSkus"][number],
    qty: number,
    actorId?: string,
    expectedQuantity?: number,
  ): Promise<{ changed: boolean; proratedNow: number | null; billing: AddonBilling }> {
    const { sub, mode } = await this.addonBillingContext(tenantId);
    const existing = await findAddonRow(this.prisma, tenantId, sku);
    const existingBilling: AddonBilling = existing?.stripeItemId ? "STRIPE" : mode;

    // M11 compare-and-set. `qty` is the TARGET total, so a page that showed a stale owned count could cut
    // a pack. A caller that sends `expectedQuantity` (the web's buy-more / first purchase) says what it saw:
    // read here, under the add-on lock and before ANY Stripe call, row write or ledger event.
    if (expectedQuantity !== undefined) {
      const current = existing?.active ? existing.quantity : 0;
      if (current !== expectedQuantity) {
        throw new ConflictException({
          code: API_ERROR_CODES.ADDON_QUANTITY_CHANGED,
          message: ADDON_QUANTITY_CHANGED_MESSAGE,
        });
      }
      // ...and a call that carries it is a buy-more / first purchase: it only ever RAISES the quantity.
      if (qty <= current) {
        throw new ConflictException({
          code: API_ERROR_CODES.ADDON_QUANTITY_NOT_INCREASED,
          message: ADDON_QUANTITY_NOT_INCREASED_MESSAGE,
        });
      }
    }

    // Idempotent: already on at this quantity — nothing to create, update or book.
    if (existing?.active && existing.quantity === qty) {
      return { changed: false, proratedNow: 0, billing: existingBilling };
    }

    // SA-693: an ACTIVE comp is a platform grant: its quantity is support's to manage, never the
    // tenant's (a change here would otherwise start billing a row nobody agreed to bill). Refused
    // before any Stripe call, write or ledger event. A DISABLED comp falls through and re-bills below.
    if (existing?.active && existing.isComp) throw refusalException(ADDON_COMP_REFUSAL);

    let stripeItemId: string | null = null;
    let createdItemId: string | null = null;
    let proratedNow: number | null = 0;
    let priceSnapshot: number;
    // Set only for a MANUAL tenant: what the owner must change on the manual invoice.
    let manualNotice: { action: string; kind: "enable" | "reduce" } | null = null;

    if (existing?.active && existing.stripeItemId) {
      // F2 (B1088): a quantity RAISE on an annual Stripe subscription is refused exactly like a new
      // item (same predicate, same coded 409), before any Stripe call, write or ledger event. A
      // decrease (and a disable) stay allowed so the tenant can always shrink what it pays for.
      if (qty > existing.quantity && isAnnualStripeBilled(mode, sub)) {
        throw refusalException(ADDON_ANNUAL_REFUSAL);
      }
      // Billed row, new quantity: update the item (prorated). Its price stays the one it was
      // created at (grandfathered) — only the quantity moves.
      if (!this.stripe.isConfigured) {
        throw new ServiceUnavailableException(ADDON_ENABLE_BILLING_FAILED);
      }
      // What is already pending for this item BEFORE the change (B1110): this call's own lines are the
      // ones that appear after it.
      // W-1464 R-282 M2: a quantity change on a billed item changes what the subscription charges. Not a test business,
      // before the first Stripe call and outside the try below.
      await assertTenantLivePaymentsAllowed(this.prisma, tenantId);
      const priorLines = await this.pendingProrationIds(sub, existing.stripeItemId);
      try {
        await this.stripe.client.subscriptionItems.update(existing.stripeItemId, {
          quantity: qty,
          proration_behavior: "create_prorations",
        });
      } catch (err) {
        this.logger.error(
          `Add-on "${sku}" tenant ${tenantId}: Stripe quantity update failed: ${(err as Error).message}`,
        );
        throw new ServiceUnavailableException(ADDON_ENABLE_BILLING_FAILED);
      }
      stripeItemId = existing.stripeItemId;
      priceSnapshot = Number(existing.priceSnapshot ?? 0);
      proratedNow = await this.readStripeProration(sub, stripeItemId, priorLines);
    } else if (existing?.active) {
      // Already on with NO Stripe item (a legacy / pilot / manual row): never retro-bill.
      if (mode === "STRIPE" && qty > existing.quantity) {
        // Raising billable quantity on a Stripe-billed tenant's OLD unbilled row would book MRR with
        // no Stripe charge. Refuse until that row is billed (support moves it onto an item).
        throw refusalException(ADDON_RAISE_UNBILLED_REFUSAL);
      }
      const stored = Number(existing.priceSnapshot ?? 0);
      if (mode === "MANUAL" && qty > existing.quantity) {
        // An INCREASE re-prices a $0 row to the catalog price and tells the owner to invoice it.
        priceSnapshot = stored > 0 ? stored : Number(skuDef.monthlyPrice);
        proratedNow = null;
        manualNotice = { action: AdminAuditAction.ADDON_MANUAL_INVOICE_DUE, kind: "enable" };
      } else {
        // A DECREASE (or any non-manual change) never re-prices: it reverses at the row's OWN price
        // (a $0 row books nothing). The owner is told to reduce the invoice only if it was invoiced.
        // UNBILLED (a pilot / Stripe not configured): nothing is billed, so ANY change stores snapshot 0
        // and books no revenue (a legacy non-zero snapshot is withdrawn, never grown).
        priceSnapshot = mode === "UNBILLED" ? 0 : stored;
        if (mode === "MANUAL" && stored > 0) {
          manualNotice = { action: AdminAuditAction.ADDON_MANUAL_INVOICE_STOP, kind: "reduce" };
        }
      }
    } else if (mode === "STRIPE" && sub?.stripeSubId) {
      if (isAnnualStripeBilled(mode, sub)) {
        // Online add-ons are monthly items; an annual subscription is refused by policy (support
        // sets it up). Fail closed, no Stripe call.
        throw refusalException(ADDON_ANNUAL_REFUSAL);
      }
      // A previous attempt may have created an item whose response was lost: adopt it, never add a second.
      const billed = await this.adoptOrCreateAddonItem(tenantId, sku, skuDef, sub.stripeSubId, qty);
      stripeItemId = billed.itemId;
      createdItemId = billed.createdItemId;
      priceSnapshot = Number(skuDef.monthlyPrice);
      // An adopted item's proration happened in an earlier attempt: no figure to show for it.
      proratedNow = createdItemId
        ? await this.readStripeProration(sub, createdItemId, new Set()) // a new item has no earlier lines
        : null;
    } else if (mode === "MANUAL") {
      // Manually-invoiced tenant (owner ruling 2026-10-03): on at the CATALOG price, counted as
      // revenue, NO Stripe call; the owner adds it to the next manual invoice (notice below).
      priceSnapshot = Number(skuDef.monthlyPrice);
      proratedNow = null;
      manualNotice = { action: AdminAuditAction.ADDON_MANUAL_INVOICE_DUE, kind: "enable" };
    } else {
      // Free pilot / Stripe not configured: on, unbilled, priced explicitly at 0 (books nothing).
      priceSnapshot = 0;
    }

    // Tenant label for the platform notice (read outside the transaction; display only).
    const tenantName = manualNotice ? await this.tenantLabelOf(tenantId) : null;

    try {
      await this.prisma.$transaction(async (tx) => {
        // B865 / SA-277 FIX-2/FIX-3 (house lock order): tenant row lock FIRST, and the existence
        // read INSIDE the tx, AFTER the lock, so `before` can never observe a stale pre-lock state.
        await lockTenantForLedger(tx, tenantId);
        // #2188 / SA-385: finds a row the admin path keyed on a legacy addonKey too.
        const current = await findAddonRow(tx, tenantId, sku);
        if (createdItemId && current?.active) {
          // Lost a race against an unlocked writer (subscribe): never leave two billing handles.
          throw new ConflictException(ADDON_ENABLE_BILLING_FAILED);
        }
        const before = current?.active
          ? { priceSnapshot: current.priceSnapshot, quantity: current.quantity }
          : { priceSnapshot: 0, quantity: 0 };

        // Re-activate an existing row IN PLACE (whichever key it carries); else create.
        await upsertAddonRowTx(tx, this.events, {
          tenantId,
          addonKey: current?.addonKey ?? sku,
          create: {
            tenantId,
            addonKey: sku,
            sku,
            quantity: qty,
            active: true,
            priceSnapshot,
            stripeItemId,
            isComp: false,
          },
          update: {
            sku,
            quantity: qty,
            active: true,
            priceSnapshot,
            // SA-693: self-serve is billable: it never writes a comp and resets a re-activated one.
            isComp: false,
            ...(stripeItemId ? { stripeItemId } : {}),
          },
          actor: { kind: "TENANT_USER", id: actorId ?? null, source: "tenant.enable" },
        });
        await emitAddonDelta(tx, this.events, {
          tenantId,
          sku,
          before,
          after: { priceSnapshot, quantity: qty },
          actorId,
          payload: { quantity: qty, prorated: proratedNow ?? 0, billed: stripeItemId != null },
        });
        if (sku === "SEAT_EXTRA" && !current?.active) {
          await this.events.emit(
            tenantId,
            BILLING_EVENTS.SEAT_ADDED,
            { quantity: qty },
            { actorId, tx },
          );
        }
        if (manualNotice) {
          const reduce = manualNotice.kind === "reduce";
          await this.writeManualInvoiceNotice(tx, {
            tenantId,
            actorId,
            action: manualNotice.action,
            sku,
            quantity: qty,
            monthlyPrice: priceSnapshot,
            kind: reduce || current?.active ? "change" : "add",
            addonName: skuDef.name,
            fromQty: current?.active ? current.quantity : 0,
            toQty: qty,
            message: reduce
              ? `Add-on ${skuDef.name} reduced to ${qty} for ${tenantName}: reduce their next manual invoice to ${qty}`
              : `Add-on ${skuDef.name} enabled for ${tenantName}: add to their next manual invoice`,
          });
        }
      });
    } catch (err) {
      // The item exists in Stripe but no row points at it: remove it so nothing bills unowned.
      if (createdItemId) await this.deleteOrphanItem(createdItemId, tenantId, sku);
      throw err;
    }

    return {
      changed: true,
      proratedNow,
      billing: stripeItemId ? "STRIPE" : mode === "MANUAL" ? "MANUAL" : "UNBILLED",
    };
  }

  /**
   * Remove a billed add-on's Stripe item (prorated credit). `resource_missing` = already gone =
   * success; ANY other failure refuses with fixed copy so we never keep billing for an add-on the
   * tenant no longer has. A no-op without an item. With an item but Stripe NOT configured we cannot
   * remove it, so the call is refused (fixed copy) and the handle is kept: dropping the pointer would
   * leave the item billing in Stripe with nothing left to stop it.
   */
  private async removeStripeAddonItem(
    tenantId: string,
    code: string,
    itemId: string | null | undefined,
  ): Promise<void> {
    if (!itemId) return;
    if (!this.stripe.isConfigured) {
      this.logger.error(
        `Add-on "${code}" tenant ${tenantId}: Stripe item ${itemId} cannot be removed — Stripe is not configured; keeping the handle`,
      );
      throw new ServiceUnavailableException(ADDON_DISABLE_BILLING_FAILED);
    }
    try {
      await this.stripe.client.subscriptionItems.del(itemId, {
        proration_behavior: "create_prorations",
      });
    } catch (err) {
      if (!isStripeResourceMissing(err)) {
        this.logger.error(
          `Add-on "${code}" tenant ${tenantId}: Stripe item ${itemId} removal failed: ${(err as Error).message}`,
        );
        throw new ServiceUnavailableException(ADDON_DISABLE_BILLING_FAILED);
      }
      this.logger.warn(
        `Add-on "${code}" tenant ${tenantId}: Stripe item ${itemId} was already removed; clearing the pointer`,
      );
    }
  }

  /** Disable an add-on. Keeps the row (history read-only); nav/flag simply drops. */
  async disableAddon(tenantId: string, sku: string, actorId?: string) {
    // The SAME `addon:<tenant>:<sku>` advisory lock enableAddon (and the admin path) holds, so a
    // disable can never interleave with an enable of the same add-on (two items / a stale pointer).
    const lockKey = `addon:${tenantId}:${addonCodeOf(sku)}`;
    try {
      const result = await withAdvisoryLock(
        { family: "billing", key: lockKey, mode: "wait", waitMs: 10_000 },
        () => this.disableAddonLocked(tenantId, sku, actorId),
      );
      if (!result.acquired) {
        throw new ServiceUnavailableException(
          `Could not disable add-on "${sku}" for tenant ${tenantId} — lock unavailable`,
        );
      }
      return result.value;
    } catch (e) {
      if (e instanceof LockTimeoutError || e instanceof LockUnavailableError) {
        this.logger.error(
          `Add-on "${sku}" lock unavailable for tenant ${tenantId}: ${(e as Error).message}`,
        );
        throw new ServiceUnavailableException(
          `Could not serialise disabling add-on "${sku}" for tenant ${tenantId} — retry shortly`,
        );
      }
      throw e;
    }
  }

  private async disableAddonLocked(tenantId: string, sku: string, actorId?: string) {
    // #2188 / SA-385: the shared lookup (legacy addonKey or SKU) — its deterministic pick
    // (active first, then oldest) — refused unless that row is active.
    const addon = await findAddonRow(this.prisma, tenantId, sku);
    if (!addon?.active) throw new NotFoundException(`Active add-on "${sku}" not found.`);
    // Resolve the CANONICAL code (bridges legacy addonKey like tobacco_dealer → REGULATED_ITEMS).
    const code = addonSkuCode(addon) ?? sku;
    // Symmetric with enableAddon: an admin-granted ("ships dark") add-on is revocable only by
    // platform-admin — self-disabling one is a dead end, since re-enabling it is a 403.
    if (!isSelfServiceAddon(code)) throw new ForbiddenException(ADMIN_ONLY_ADDON_MESSAGE);

    // A billed add-on carries a Stripe subscription item: it must actually be removed (or already
    // gone) BEFORE the entitlement is turned off. Any other Stripe failure refuses the call.
    await this.removeStripeAddonItem(tenantId, code, addon.stripeItemId);

    // MANUAL tenant (owner invoices by hand): tell the platform to stop invoicing it. Only a row that
    // was actually priced (> 0) was ever invoiced.
    const { mode } = await this.addonBillingContext(tenantId);
    const manualStopName =
      mode === "MANUAL" && !addon.stripeItemId && Number(addon.priceSnapshot ?? 0) > 0
        ? await this.tenantLabelOf(tenantId)
        : null;
    const stopSkuName = manualStopName
      ? ((await this.catalog.getPublishedCatalog()).addonSkus.find((x) => x.sku === code)?.name ??
        code)
      : code;

    await this.prisma.$transaction(async (tx) => {
      // FIX-864 r2 finding #0: `addon` above was read outside the transaction and before any
      // lock — two concurrent self-serve disables could both observe active=true and both emit
      // a −snapshot×qty ledger delta. Mirror addon.service.ts's admin-path fix (FIX-865B): lock
      // the row FIRST, re-read it INSIDE the transaction, and gate the update + emit on THAT
      // read, so a losing concurrent call sees active=false already and no-ops.
      // B865 / SA-277 FIX-2 (house lock order): tenant row lock FIRST, before the TenantAddon
      // row lock.
      await lockTenantForLedger(tx, tenantId);
      await tx.$queryRaw`SELECT id FROM "TenantAddon" WHERE id = ${addon.id} FOR UPDATE`;
      const current = await tx.tenantAddon.findUnique({ where: { id: addon.id } });
      if (!current?.active) return; // already disabled by a concurrent call that won the race
      await updateAddonRowTx(tx, this.events, {
        id: addon.id,
        data: { active: false, stripeItemId: null },
        actor: { kind: "TENANT_USER", id: actorId ?? null, source: "tenant.disable" },
      });
      await emitAddonDelta(tx, this.events, {
        tenantId,
        sku: code,
        before: { priceSnapshot: current.priceSnapshot, quantity: current.quantity },
        after: { priceSnapshot: 0, quantity: 0 },
        actorId,
      });
      if (code === "SEAT_EXTRA") {
        await this.events.emit(
          tenantId,
          BILLING_EVENTS.SEAT_FREED,
          { quantity: current.quantity },
          { actorId, tx },
        );
      }
      if (manualStopName) {
        await this.writeManualInvoiceNotice(tx, {
          tenantId,
          actorId,
          action: AdminAuditAction.ADDON_MANUAL_INVOICE_STOP,
          sku: code,
          quantity: current.quantity,
          monthlyPrice: Number(current.priceSnapshot ?? 0),
          kind: "stop",
          addonName: stopSkuName,
          fromQty: current.quantity,
          toQty: 0,
          message: `Add-on ${stopSkuName} turned off for ${manualStopName}: stop invoicing it`,
        });
      }
    });

    this.entitlements.invalidate(tenantId);
    return this.subscription.getSubscription(tenantId);
  }
}
