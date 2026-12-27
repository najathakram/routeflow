// `@LeaderCron` wraps every cron tick in a Postgres advisory lock (common/cron-lock.ts).
// These specs invoke the tick directly and have no database, so the lock is a PASS-THROUGH here:
// it must still call the body — a mock that skipped it would make every assertion below measure
// a tick that never ran.
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

jest.mock("./needs-reconcile", () =>
  require("../testing/needs-reconcile-mock").needsReconcileMock(),
);
import { Test, TestingModule } from "@nestjs/testing";
import {
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { isLinkPending } from "./link-pending";
import { SubscriptionService } from "./subscription.service";
import { armNeedsReconcile, clearNeedsReconcile } from "./needs-reconcile";
import { isPricePushFailure } from "./price-override";
import { toCents } from "@routeflow/pricing";
import { PlanTransitionConfigService } from "./plan-transition-config.service";
import { normalizePlanKey, planKeyFromEnum } from "./plan-catalog.constants";
import { PlanCatalogService } from "./plan-catalog.service";
import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { BillingService } from "./billing.service";
import { AUTO_LOCK_SKIP_AUDIT_ACTION } from "./auto-lock-gate";
import { paymentReinstatableWhere } from "./dunning-config";
import {
  STRIPE_CHECKOUT_APPLIED_ACTION,
  STRIPE_CHECKOUT_ASYNC_FAILED_ACTION,
  STRIPE_CHECKOUT_LINK_ENTITY,
  STRIPE_CHECKOUT_LINKED_ACTION,
  STRIPE_CHECKOUT_UNLINKED_ACTION,
} from "./config-snapshot-audit.constants";
import { BILLING_EVENTS } from "./plan-catalog.constants";
import * as couponState from "./coupon-state";
import { PrismaService } from "../prisma/prisma.service";
import { StripeService } from "./stripe.service";
import { EmailService } from "../email/email.service";
import { TenantStatusGuard } from "../tenant/tenant-status.guard";
import { BillingEventService } from "./billing-event.service";
import { PlatformPricingService } from "./platform-pricing.service";
import { BillingNotificationService } from "./billing-notification.service";
import { SubscriptionMutationService } from "./subscription-mutation.service";

/** SA-736r: an upcoming-invoice preview that bills (one recurring subscription line, no discount). */
const pricedPreview = () => ({
  lines: {
    has_more: false,
    data: [
      {
        amount: 34_900,
        discount_amounts: [],
        parent: {
          type: "subscription_item_details",
          subscription_item_details: { proration: false },
        },
      },
    ],
  },
  total_discount_amounts: [],
});

/** SA-690: the add-on checkout/adoption seam of SubscriptionMutationService — inert by default (no
 *  add-ons), so every pre-existing assertion in this file measures exactly what it did before. */
const mutationsStub = () =>
  ({
    checkoutAddonLines: jest.fn().mockResolvedValue({ lineItems: [], skus: [] }),
    adoptCheckoutAddons: jest.fn().mockResolvedValue(undefined),
  }) as any;

/**
 * MRR-ledger reconciliation for the LEGACY Stripe lifecycle (Plans & Billing P6 follow-up).
 * Stripe churn (cancel/suspend) and reactivation (payment/checkout) must emit SIGNED
 * BillingEvent deltas mirroring MrrService's paying predicate, so `ledgerMrr`/`momDelta` track
 * the snapshot. Each transition is an ATOMIC compare-and-swap on tenant.status inside one
 * transaction — the conditional updateMany (`count === 1`) is the idempotency key, so duplicate /
 * concurrent / reordered webhooks (e.g. the paired checkout + invoice.payment_succeeded) can't
 * double-emit. Gated on `planKey != null` → pure legacy-Stripe tenants (planKey null) are no-ops.
 */
function make(
  overrides: {
    sub?: any;
    addons?: any[];
    stripeStatus?: string;
    /** count returned by the CAS updateMany — 1 = this call won the transition, 0 = lost/no-op. */
    transitionCount?: number;
    /** WP14 (B445): PlatformPricingService stand-in — defaults to a resolvable catalog price. */
    pricing?: any;
    /** count of the checkout's compare-and-swap on the plan (0 = the plan moved concurrently). */
    casCount?: number;
    /** #2440: count of the plain SUSPENDED → CANCELLED compare-and-swap (no ledger delta). */
    plainCasCount?: number;
  } = {},
) {
  const sub = overrides.sub ?? {
    tenantId: "t1",
    planKey: "BUSINESS",
    basePriceSnapshot: 349,
    discount: 0,
    stripeSubId: null,
    // SA-690: a checkout completion writes nothing unless the session's customer is the one stored
    // for the tenant (and the subscription's) — the legitimate case every checkout fixture here is.
    stripeCustomerId: "cus_1",
  };
  const tx = {
    tenant: {
      update: jest.fn().mockResolvedValue({}), // SA-1547 PR-5: a PAID pick session writes the tenant's plan
      updateMany: jest.fn().mockResolvedValue({ count: overrides.transitionCount ?? 1 }),
      // SA-140: transitionAndEmit reads deletedAt/class post-CAS for emitPayingDelta's
      // isPayingRow gate — every existing test's tenant is PRODUCTION/non-deleted by default,
      // preserving current behavior exactly.
      findUniqueOrThrow: jest.fn().mockResolvedValue({ deletedAt: null, class: "PRODUCTION" }),
      // SA-1332: the LINKED writer reads the tenant's status in the transaction when the subscription read had none.
      findUnique: jest.fn((args: unknown) => prisma.tenant.findUnique(args)),
    },
    tenantAddon: {
      findMany: jest.fn().mockResolvedValue(overrides.addons ?? []),
    },
    // onCheckoutCompleted writes the subscription inside a transaction (A2/B593); it is the SAME
    // mock as prisma.tenantSubscription.upsert so every existing assertion on it still holds.
    tenantSubscription: {
      upsert: jest.fn((args: unknown) => prisma.tenantSubscription.upsert(args)),
      updateMany: jest.fn().mockResolvedValue({ count: overrides.casCount ?? 1 }),
      // X1: the under-the-lock re-check re-reads the stored row — the same mock as the pre-tx read.
      findUnique: jest.fn((args: unknown) => prisma.tenantSubscription.findUnique(args)),
    },
    auditLog: {
      create: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue(null), // no processed session in the tx by default
    },
    $executeRaw: jest.fn().mockResolvedValue(0),
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const prisma = {
    forSystem: jest.fn((_reason: string, fn: (db: any) => unknown) => fn(prisma)),
    tenant: {
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: overrides.plainCasCount ?? 0 }),
      findUnique: jest.fn().mockResolvedValue({
        id: "t1",
        class: "PRODUCTION",
        status: "ACTIVE",
        plan: "STARTER",
        planVersionId: "v1",
      }),
    },
    // #2440 N2: the tenant's add-on subscription items (none by default).
    tenantAddon: { findMany: jest.fn().mockResolvedValue([]) },
    user: {
      findFirst: jest.fn().mockResolvedValue({ email: "admin@example.test", username: "admin" }),
      findMany: jest.fn().mockResolvedValue([{ email: "admin@example.test", username: "admin" }]),
    },
    // Row 346: the failed-payment e-mail dedupe lookup finds no earlier delivery by default (without this mock every
    // case would run the fail-open path and its warn).
    emailDelivery: { findMany: jest.fn().mockResolvedValue([]) },
    tenantSubscription: {
      findFirst: jest.fn().mockResolvedValue(sub),
      findMany: jest.fn().mockResolvedValue([
        {
          ...sub,
          stripeSubId: "sub_1",
          tenant: { id: sub.tenantId, slug: "acme", class: "PRODUCTION" },
        },
      ]),
      // Finding 4 (Lite-L2 review): onCheckoutCompleted reads this to check for a negotiated
      // price override before overwriting basePriceSnapshot. `sub` has no
      // priceOverrideMonthly/priceOverrideAnnual fields by default, so they read as `undefined`
      // (`undefined != null` is false) — every existing test's hasNegotiatedOverride defaults to
      // false, preserving current behavior exactly.
      findUnique: jest.fn().mockResolvedValue(sub),
      update: jest.fn().mockResolvedValue({}),
      upsert: jest.fn().mockResolvedValue(sub),
    },
    auditLog: {
      findFirst: jest.fn().mockResolvedValue(null), // no processed session by default
      create: jest.fn().mockResolvedValue({}),
    },
    tenantFeatureConfigSnapshot: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  } as any;
  const stripe = {
    isConfigured: true,
    // #2440 N3: dahlia-shaped by default — the period lives on the subscription's items.
    getSubscription: jest.fn().mockResolvedValue({
      customer: "cus_1",
      status: overrides.stripeStatus ?? "past_due",
      items: {
        data: [
          { id: "si_base", current_period_start: 1_700_000_000, current_period_end: 1_702_000_000 },
        ],
      },
    }),
    createBillingPortalSession: jest
      .fn()
      .mockResolvedValue({ url: "https://billing.stripe.test/p/session_1" }),
    // SA-736r: the coupon sync's two Stripe reads. Inert by default - no discount, a priced upcoming
    // invoice - so a sync leaves `couponFull` false and every pre-existing assertion measures what it did.
    retrieveSubscriptionWithDiscounts: jest
      .fn()
      .mockResolvedValue({ id: "sub_1", status: "active", discounts: [] }),
    previewNextInvoice: jest.fn().mockResolvedValue(pricedPreview()),
  } as any;
  const email = { send: jest.fn().mockResolvedValue({}) } as any;
  const tenantStatus = { invalidate: jest.fn() } as any;
  const events = { emit: jest.fn().mockResolvedValue({}) } as any;
  const pricing = overrides.pricing ?? {
    // a tenant price that cannot be resolved is a BUSINESS refusal (HttpException), not an infrastructure error
    scheduledPrice: jest.fn(async () => null),
    resolveTenantPricing: jest.fn().mockRejectedValue(new BadRequestException("no price")),
    resolveCatalogPricing: jest.fn().mockResolvedValue({
      planKey: "BUSINESS",
      planName: "Business",
      monthly: 349,
      annual: 3490,
      source: "catalog",
      currency: "usd",
    }),
  };
  const billingNotification = {
    notifyCancelled: jest.fn().mockResolvedValue(undefined),
    notifySuspended: jest.fn().mockResolvedValue(undefined),
    notifyCheckoutPlanNotApplied: jest.fn().mockResolvedValue(undefined),
  } as any;
  const planTransition = {
    isEnabled: jest.fn().mockResolvedValue(true),
    prepare: jest.fn().mockResolvedValue({ enabled: true, planAllows: null }),
    onPlanChange: jest.fn().mockResolvedValue({ action: "none" }),
    invalidateCaches: jest.fn(),
  } as any;
  const mutations = mutationsStub();
  const svc = new BillingService(
    prisma,
    stripe,
    email,
    tenantStatus,
    events,
    pricing,
    billingNotification,
    planTransition,
    mutations,
  );
  return {
    svc,
    mutations,
    prisma,
    tx,
    stripe,
    email,
    events,
    tenantStatus,
    pricing,
    billingNotification,
    planTransition,
  };
}

const deltaOf = (events: any, type: string) => {
  const c = events.emit.mock.calls.find((x: any[]) => x[1] === type);
  return c ? c[3]?.amountDelta : undefined;
};
const emitted = (events: any) => events.emit.mock.calls.map((c: any[]) => c[1]);
// #2440 (SA-450): subscription.deleted/updated match on the subscription id AND its customer, so
// these fixtures carry both; a customer-only payload or a free pilot (no stripeSubId) is a no-op.
const LIVE_SUB = {
  tenantId: "t1",
  planKey: "BUSINESS",
  basePriceSnapshot: 349,
  discount: 0,
  stripeSubId: "sub_1",
  stripeCustomerId: "cus_1",
};
const SUB_EVT = { id: "sub_1", customer: "cus_1" };
// F1 (a): the handler ignores the payload's state and re-fetches; these tests want "Stripe says what the event says".
const updated = (svc: any, evt: any) => {
  svc.stripe.getSubscription.mockResolvedValue({ customer: "cus_1", ...evt });
  return svc.onSubscriptionUpdated(evt);
};
// SA-733r3 N1: the reinstatement needs the invoice's subscription to equal the row's stripeSubId.
// a Stripe-billed paying row whose own subscription is sub_1 (the default make() sub has no stripeSubId)
const STRIPE_PAYER = {
  tenantId: "t1",
  planKey: "BUSINESS",
  basePriceSnapshot: 349,
  discount: 0,
  stripeSubId: "sub_1",
  stripeCustomerId: "cus_1",
  tenant: { status: "SUSPENDED", readOnlyReason: null }, // F4: a lapsed payer is what a payment reinstates
};
const OWN_INVOICE = {
  customer: "cus_1",
  parent: { subscription_details: { subscription: "sub_1" } },
};

describe("BillingService — Stripe churn/reactivation MRR ledger", () => {
  describe("onSubscriptionDeleted (→ CANCELLED)", () => {
    it("emits a NEGATIVE churn delta via an ACTIVE→CANCELLED CAS for a paying tenant", async () => {
      const { svc, tx, events } = make({
        transitionCount: 1,
        sub: LIVE_SUB,
        addons: [{ priceSnapshot: 12, quantity: 2 }],
      });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      // Atomic compare-and-swap on status is the idempotency key.
      expect(tx.tenant.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: "t1", status: "ACTIVE", class: "PRODUCTION" }, // SA-775 S3: the judged class is part of the CAS
        // SA-832b: a Stripe churn is stamped, so the shared payment predicate can tell it from an admin cancel
        data: { status: "CANCELLED", readOnlyReason: "stripe_cancelled" },
      });
      // −(349 base + 12×2 add-ons − 0 discount) = −373, emitted inside the same tx.
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_CANCELED)).toBe(-373);
    });

    it("SHOULD-2: the contribution sums only BILLABLE add-ons — a comp (a platform grant) carrying a stale snapshot is never counted", async () => {
      const rows = [
        { priceSnapshot: 12, quantity: 2, isComp: false },
        { priceSnapshot: 19, quantity: 1, isComp: true }, // a row that was billed, then turned into a comp
      ];
      const { svc, tx, events } = make({ transitionCount: 1, sub: LIVE_SUB, addons: rows });
      // the query is what excludes the comp: evaluate its `isComp` predicate like Postgres would
      tx.tenantAddon.findMany.mockImplementation(async ({ where }: any) =>
        rows.filter((r) => where?.isComp === undefined || r.isComp === where.isComp),
      );

      await (svc as any).onSubscriptionDeleted(SUB_EVT);

      expect(tx.tenantAddon.findMany.mock.calls[0][0].where).toMatchObject({
        tenantId: "t1",
        active: true,
        isComp: false,
      });
      // −(349 base + 12×2 billable add-ons) = −373; the comp's 19 is not part of it
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_CANCELED)).toBe(-373);
    });

    it("is a NO-OP delta when the tenant was already non-ACTIVE and never force-writes a status", async () => {
      const { svc, prisma, events } = make({ transitionCount: 0, sub: LIVE_SUB });
      // W-1509 fixture correction: both CASes miss here because the tenant is not ACTIVE/SUSPENDED (TRIAL), which is what
      // the name claims. The default findUnique status is ACTIVE, and an ACTIVE read after two missed CASes is a class
      // drift that the fix retries by throwing; this case must keep today's "left as is" path.
      prisma.tenant.findUnique.mockResolvedValue({
        id: "t1",
        class: "PRODUCTION",
        status: "TRIAL",
      });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_CANCELED);
      // SA-450 (2): the old unconditional tenant.update({status: CANCELLED}) forced TRIAL and
      // READ_ONLY too; only the SUSPENDED → CANCELLED compare-and-swap remains.
      expect(prisma.tenant.update).not.toHaveBeenCalled();
    });

    it("emits no delta for a legacy Stripe-only tenant (planKey null) even when the CAS wins", async () => {
      const { svc, events } = make({
        transitionCount: 1,
        sub: { ...LIVE_SUB, planKey: null, basePriceSnapshot: null },
      });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      expect(events.emit).not.toHaveBeenCalled();
    });

    it("disarms a scheduled downgrade alongside cancelAtPeriodEnd (round 3, finding 10)", async () => {
      const { svc, prisma } = make({ transitionCount: 1, sub: LIVE_SUB });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      // A cancellation SUPERSEDES a scheduled downgrade — cancel()'s own rule. Left armed, the
      // 02:00 sweep re-prices basePriceSnapshot on an already-churned tenant and books a second
      // PLAN_CHANGED delta on top of the churn delta emitted here.
      expect(prisma.tenantSubscription.update.mock.calls[0][0].data).toMatchObject({
        cancelAtPeriodEnd: true,
        downgradeToPlanKey: null,
        downgradeEffectiveAt: null,
        retainedUserIds: [],
      });
    });

    it("N3: notifies the tenant admin of the cancellation, after the DB writes above", async () => {
      const { svc, billingNotification } = make({ transitionCount: 1, sub: LIVE_SUB });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      expect(billingNotification.notifyCancelled).toHaveBeenCalledWith("t1");
    });

    it("N3: a rejected notifyCancelled never blocks the cancellation — onSubscriptionDeleted still resolves", async () => {
      const { svc, billingNotification } = make({ transitionCount: 1, sub: LIVE_SUB });
      billingNotification.notifyCancelled.mockRejectedValueOnce(new Error("email down"));
      await expect((svc as any).onSubscriptionDeleted(SUB_EVT)).resolves.toBeUndefined();
    });
  });

  // W-1509 (SA-1535 PR-B, C4): cancelFromStripe reads the tenant's class ONCE (the SA-775 pause gate) and then races two
  // CASes that carry that class in their where. If an operator reclassifies the business in between, both CASes miss for
  // a reason that is NOT "the tenant is not ACTIVE/SUSPENDED", and today the webhook says "left as is", acks, and the
  // Stripe-ended subscription is never cancelled. The fix: when both CASes miss AND a fresh read still shows ACTIVE or
  // SUSPENDED, throw a retryable error BEFORE markCancelledWhilePaused and the coupon reset, so Stripe redelivers and
  // the retry reads the class afresh. A redelivery onto CANCELLED, READ_ONLY and TRIAL keep today's path (no throw).
  describe("W-1509 (SA-1535 PR-B): a class change between the gate read and the CAS is retried, not acked", () => {
    const reading = (cls: string, status: string, extra: Record<string, unknown> = {}) => ({
      id: "t1",
      class: cls,
      status,
      readOnlyReason: null,
      ...extra,
    });
    // the gate read sees `gate`, every later read sees `fresh` (the class moved in between)
    const drift = (
      prisma: any,
      gate: ReturnType<typeof reading>,
      fresh: ReturnType<typeof reading>,
    ) => {
      prisma.tenant.findUnique.mockReset();
      prisma.tenant.findUnique.mockResolvedValueOnce(gate).mockResolvedValue(fresh);
    };
    const harness = (opts: Parameters<typeof make>[0] = {}) => {
      const h = make({ sub: LIVE_SUB, transitionCount: 0, plainCasCount: 0, ...opts });
      const markCancelledWhilePaused = jest.fn().mockResolvedValue(undefined);
      (h.svc as any).dunning = { markCancelledWhilePaused, bindTransition: jest.fn() };
      const resetSpy = jest.spyOn(couponState, "resetCouponState");
      return { ...h, markCancelledWhilePaused, resetSpy };
    };
    afterEach(() => jest.restoreAllMocks());

    /** nothing of the "not cancelled" branch or the cancel branch ran: the row is unchanged and no side effect fired */
    const rowUnchanged = (h: ReturnType<typeof harness>) => {
      expect(h.markCancelledWhilePaused).not.toHaveBeenCalled();
      expect(h.resetSpy).not.toHaveBeenCalled(); // no coupon reset
      expect(h.prisma.tenant.update).not.toHaveBeenCalled();
      expect(h.prisma.tenantSubscription.update).not.toHaveBeenCalled(); // no cancelAtPeriodEnd / downgrade disarm
      expect(h.events.emit).not.toHaveBeenCalled();
      expect(h.billingNotification.notifyCancelled).not.toHaveBeenCalled();
    };

    it("R1: ACTIVE, class TEST at the gate read, TEST -> PRODUCTION before the CAS: rejects (retryable), row unchanged; the retry ends CANCELLED", async () => {
      const h = harness();
      drift(h.prisma, reading("TEST", "ACTIVE"), reading("PRODUCTION", "ACTIVE"));
      await expect((h.svc as any).onSubscriptionDeleted(SUB_EVT)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      // the premise: the ACTIVE CAS carried the stale class, so it could not match the reclassified row
      expect(h.tx.tenant.updateMany.mock.calls[0][0].where).toMatchObject({
        id: "t1",
        status: "ACTIVE",
        class: "TEST",
      });
      rowUnchanged(h);

      // the redelivery: the class now reads PRODUCTION, the pause is off, the CAS wins
      h.prisma.tenant.findUnique.mockReset();
      h.prisma.tenant.findUnique.mockResolvedValue(reading("PRODUCTION", "ACTIVE"));
      h.tx.tenant.updateMany.mockClear();
      h.tx.tenant.updateMany.mockResolvedValue({ count: 1 });
      await expect((h.svc as any).onSubscriptionDeleted(SUB_EVT)).resolves.toBeUndefined();
      expect(h.tx.tenant.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: "t1", status: "ACTIVE", class: "PRODUCTION" },
        data: { status: "CANCELLED", readOnlyReason: "stripe_cancelled" },
      });
      expect(deltaOf(h.events, BILLING_EVENTS.SUBSCRIPTION_CANCELED)).toBe(-349);
      expect(h.billingNotification.notifyCancelled).toHaveBeenCalledWith("t1");
    });

    it("R2: SUSPENDED, TEST -> PRODUCTION before the CAS: rejects (retryable), row unchanged; the retry ends CANCELLED by the plain CAS", async () => {
      const h = harness();
      drift(h.prisma, reading("TEST", "SUSPENDED"), reading("PRODUCTION", "SUSPENDED"));
      await expect((h.svc as any).onSubscriptionDeleted(SUB_EVT)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(h.prisma.tenant.updateMany.mock.calls[0][0].where).toMatchObject({
        id: "t1",
        status: "SUSPENDED",
        class: "TEST",
      });
      rowUnchanged(h);

      h.prisma.tenant.findUnique.mockReset();
      h.prisma.tenant.findUnique.mockResolvedValue(reading("PRODUCTION", "SUSPENDED"));
      h.prisma.tenant.updateMany.mockClear();
      h.prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      await expect((h.svc as any).onSubscriptionDeleted(SUB_EVT)).resolves.toBeUndefined();
      expect(h.prisma.tenant.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: "t1", status: "SUSPENDED", class: "PRODUCTION" },
        data: { status: "CANCELLED", readOnlyReason: "stripe_cancelled" },
      });
      expect(h.events.emit).not.toHaveBeenCalled(); // the suspension already removed the run-rate
      expect(h.billingNotification.notifyCancelled).toHaveBeenCalledWith("t1");
    });

    it.each([
      ["R3: a redelivery onto CANCELLED", reading("PRODUCTION", "CANCELLED")],
      [
        "R4: READ_ONLY (payment_overdue)",
        reading("PRODUCTION", "READ_ONLY", { readOnlyReason: "payment_overdue" }),
      ],
      ["R6: TRIAL", reading("PRODUCTION", "TRIAL")],
    ])(
      "%s: both CASes miss and the fresh read is not ACTIVE/SUSPENDED: no throw, today's 'left as is' path",
      async (_n, row) => {
        const h = harness();
        drift(h.prisma, row, row);
        await expect((h.svc as any).onSubscriptionDeleted(SUB_EVT)).resolves.toBeUndefined();
        expect(h.markCancelledWhilePaused).toHaveBeenCalledWith("t1");
        expect(h.resetSpy).toHaveBeenCalledTimes(1); // the coupon columns still reset
        expect(h.prisma.tenant.update).not.toHaveBeenCalled();
        expect(emitted(h.events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_CANCELED);
        expect(h.billingNotification.notifyCancelled).not.toHaveBeenCalled();
      },
    );

    it("R5: the pause is ON and the class drifts TEST -> PRODUCTION: rejects; the retry takes the hold path with ONE skip record and no CANCELLED write", async () => {
      const h = harness();
      (h.svc as any).autoLocks = { isPaused: jest.fn().mockResolvedValue(true) };
      // recordAutoLockSkip claims through BillingNotificationLog.createMany inside a transaction
      (h.tx as any).billingNotificationLog = {
        createMany: jest.fn().mockResolvedValue({ count: 1 }),
      };
      drift(h.prisma, reading("TEST", "ACTIVE"), reading("PRODUCTION", "ACTIVE"));
      // the gate reads TEST (not protected) while paused, so the CASes run and miss
      await expect((h.svc as any).onSubscriptionDeleted(SUB_EVT)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      rowUnchanged(h);
      expect((h.tx as any).billingNotificationLog.createMany).not.toHaveBeenCalled();

      // the redelivery: PRODUCTION while paused is HELD
      h.prisma.tenant.findUnique.mockReset();
      h.prisma.tenant.findUnique.mockResolvedValue(reading("PRODUCTION", "ACTIVE"));
      h.tx.tenant.updateMany.mockClear();
      h.prisma.tenant.updateMany.mockClear();
      await expect((h.svc as any).onSubscriptionDeleted(SUB_EVT)).resolves.toBeUndefined();
      expect((h.tx as any).billingNotificationLog.createMany).toHaveBeenCalledTimes(1);
      expect(
        h.tx.auditLog.create.mock.calls.filter(
          (c: any[]) => c[0].data.action === AUTO_LOCK_SKIP_AUDIT_ACTION,
        ),
      ).toHaveLength(1);
      // no CANCELLED write of any kind: neither CAS ran
      expect(h.tx.tenant.updateMany).not.toHaveBeenCalled();
      expect(h.prisma.tenant.updateMany).not.toHaveBeenCalled();
      expect(h.prisma.tenant.update).not.toHaveBeenCalled();
      expect(emitted(h.events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_CANCELED);
      expect(h.billingNotification.notifyCancelled).not.toHaveBeenCalled();
    });
  });

  describe("onSubscriptionUpdated (round 3, finding 10)", () => {
    const evt = (cancelAtPeriodEnd: boolean) => ({
      ...SUB_EVT,
      current_period_start: 1_700_000_000,
      current_period_end: 1_702_000_000,
      cancel_at_period_end: cancelAtPeriodEnd,
    });

    it("clears the downgrade markers when the update ARMS a cancellation", async () => {
      const { svc, prisma } = make({ sub: LIVE_SUB });
      await updated(svc, evt(true));
      expect(prisma.tenantSubscription.update.mock.calls[0][0].data).toMatchObject({
        cancelAtPeriodEnd: true,
        downgradeToPlanKey: null,
        downgradeEffectiveAt: null,
        retainedUserIds: [],
      });
    });

    it("leaves the downgrade markers untouched on an ordinary update", async () => {
      const { svc, prisma } = make({ sub: LIVE_SUB });
      await updated(svc, evt(false));
      // A cycle roll, a price sync or an add-on item arrives as subscription.updated too —
      // clearing the markers there would silently drop a downgrade the tenant scheduled.
      const data = prisma.tenantSubscription.update.mock.calls[0][0].data;
      expect(data.cancelAtPeriodEnd).toBe(false);
      expect(data).not.toHaveProperty("downgradeToPlanKey");
      expect(data).not.toHaveProperty("downgradeEffectiveAt");
      expect(data).not.toHaveProperty("retainedUserIds");
    });
  });

  describe("reconcileCanceledSubscriptions (→ cancelFromStripe, SA-934 §3)", () => {
    // SA r-note 5 A2 (N5): payment overdue never SUSPENDS. Dunning owns non-payment (the 7-day grace, then
    // READ_ONLY + pay); this cron keeps only its `canceled` arm (a subscription the tenant ended).
    describe("A2: past_due / unpaid never change a status, in EVERY pause mode", () => {
      const saved = process.env.BILLING_PAUSE_MODE;
      afterEach(() => {
        if (saved === undefined) delete process.env.BILLING_PAUSE_MODE;
        else process.env.BILLING_PAUSE_MODE = saved;
      });
      it.each([
        ["past_due", "off"],
        ["past_due", "dark"],
        ["past_due", "enforced"],
        ["unpaid", "off"],
        ["unpaid", "dark"],
        ["unpaid", "enforced"],
      ])("Stripe %s in %s: no transition, no MRR event, no notification", async (status, m) => {
        process.env.BILLING_PAUSE_MODE = m;
        const { svc, prisma, tx, events, billingNotification } = make({
          stripeStatus: status,
          transitionCount: 1,
        });
        await svc.reconcileCanceledSubscriptions();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(tx.tenant.updateMany).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
        expect(billingNotification.notifySuspended).not.toHaveBeenCalled();
      });

      it("the `canceled` arm ends CANCELLED with the Stripe stamp, as the webhook does (never SUSPENDED)", async () => {
        const { svc, tx } = make({ stripeStatus: "canceled", transitionCount: 1 });
        await svc.reconcileCanceledSubscriptions();
        expect(tx.tenant.updateMany.mock.calls[0][0]).toMatchObject({
          where: { id: "t1", status: "ACTIVE", class: "PRODUCTION" }, // SA-775 S3: the judged class is part of the CAS
          data: { status: "CANCELLED", readOnlyReason: expect.any(String) },
        });
      });
    });

    it("emits ONE negative SUBSCRIPTION_CANCELED delta via an ACTIVE→CANCELLED CAS when Stripe confirms the subscription is canceled", async () => {
      const { svc, tx, events } = make({
        stripeStatus: "canceled",
        transitionCount: 1,
        addons: [{ priceSnapshot: 12, quantity: 2 }],
      });
      await svc.reconcileCanceledSubscriptions();
      expect(tx.tenant.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: "t1", status: "ACTIVE", class: "PRODUCTION" }, // SA-775 S3: the judged class is part of the CAS
        data: { status: "CANCELLED" },
      });
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_CANCELED)).toBe(-373);
      expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_SUSPENDED);
    });

    // #2045 (6): emitPayingDelta's paying-set gate reads class/deletedAt post-CAS (SA-140) — a
    // non-PRODUCTION or soft-deleted tenant was never in the paying set, so its suspension books
    // nothing (the status write itself still applies).
    it.each([
      ["a TEST-class tenant", { deletedAt: null, class: "TEST" }],
      ["a soft-deleted tenant", { deletedAt: new Date("2026-09-01"), class: "PRODUCTION" }],
    ])("#2045: %s — the cancellation applies but books no delta", async (_label, row) => {
      const { svc, tx, events } = make({
        stripeStatus: "canceled",
        transitionCount: 1,
        addons: [{ priceSnapshot: 12, quantity: 2 }],
      });
      tx.tenant.findUniqueOrThrow.mockResolvedValue(row);
      await svc.reconcileCanceledSubscriptions();
      expect(tx.tenant.updateMany.mock.calls[0][0]).toMatchObject({
        data: { status: "CANCELLED" },
      });
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_CANCELED) ?? 0).toBe(0);
    });

    it("N3: sends the ONE cancellation notice (never the suspension notice) when the cancel applied", async () => {
      const { svc, billingNotification } = make({ stripeStatus: "canceled", transitionCount: 1 });
      await svc.reconcileCanceledSubscriptions();
      expect(billingNotification.notifyCancelled).toHaveBeenCalledTimes(1);
      expect(billingNotification.notifyCancelled).toHaveBeenCalledWith("t1");
      expect(billingNotification.notifySuspended).not.toHaveBeenCalled();
    });

    it("SA-934 §3: the cancel also arms cancelAtPeriodEnd and disarms a scheduled downgrade", async () => {
      const { svc, prisma } = make({ stripeStatus: "canceled", transitionCount: 1 });
      await svc.reconcileCanceledSubscriptions();
      expect(prisma.tenantSubscription.update.mock.calls[0][0]).toMatchObject({
        where: { tenantId: "t1" },
        data: { cancelAtPeriodEnd: true, downgradeToPlanKey: null },
      });
    });

    it("N3: no delta and no notice when the CAS lost the race (the webhook ran first)", async () => {
      const { svc, prisma, billingNotification, events } = make({
        stripeStatus: "canceled",
        transitionCount: 0,
      });
      // W-1509 fixture correction: the webhook ran first, so the tenant is CANCELLED (not ACTIVE, which after two missed
      // CASes would be a class drift the fix throws on; the cron would only swallow and log it).
      prisma.tenant.findUnique.mockResolvedValue({
        id: "t1",
        class: "PRODUCTION",
        status: "CANCELLED",
      });
      await svc.reconcileCanceledSubscriptions();
      expect(billingNotification.notifyCancelled).not.toHaveBeenCalled();
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_CANCELED)).toBeUndefined();
    });

    it("N3: a rejected notifyCancelled never blocks the cron tick", async () => {
      const { svc, billingNotification } = make({ stripeStatus: "canceled", transitionCount: 1 });
      billingNotification.notifyCancelled.mockRejectedValueOnce(new Error("email down"));
      await expect(svc.reconcileCanceledSubscriptions()).resolves.toBeUndefined();
    });

    it("does NOT transition or emit when Stripe reports the sub is still active", async () => {
      const { svc, prisma, events } = make({ stripeStatus: "active" });
      await svc.reconcileCanceledSubscriptions();
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });
  });

  // SA-733r3 N1 / r7 r-note: the legacy reinstatement needs the invoice's subscription to EQUAL the row's non-null
  // stripeSubId. A late payment on an old or other subscription (or a one-off invoice) must never reinstate a tenant,
  // book +MRR, or wipe a live dunning clock - customer-wide matching is what made that possible.
  describe("N1: payment_succeeded reinstates only for the row's OWN subscription", () => {
    const sub = (id: string | null) => ({
      id: "in_paid",
      amount_paid: 34900,
      customer: "cus_1",
      ...(id ? { parent: { subscription_details: { subscription: id } } } : {}),
    });
    const row = (tenant: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
      ...LIVE_SUB,
      failedPaymentCount: 0,
      tenant: { status: "SUSPENDED", readOnlyReason: null, ...tenant },
      ...over,
    });
    const writesNothingToTheTenant = (tx: any, events: any) => {
      expect(tx.tenant.updateMany).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      // no clock wipe: the dunning-clear is a tenantSubscription.updateMany
      expect(tx.tenantSubscription.updateMany).not.toHaveBeenCalled();
    };

    it("control: the invoice of the row's own subscription reinstates a SUSPENDED tenant (+MRR once)", async () => {
      const { svc, events } = make({ transitionCount: 1, sub: row({}) });
      await (svc as any).onPaymentSucceeded(sub("sub_1"));
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_RESUMED)).toBe(349);
    });

    it("another subscription's invoice paid by a SUSPENDED tenant: no reinstatement, 0 delta, no clock wipe", async () => {
      const { svc, tx, events } = make({ transitionCount: 1, sub: row({}) });
      await (svc as any).onPaymentSucceeded(sub("sub_OLD"));
      writesNothingToTheTenant(tx, events);
    });

    // F4: a payment reinstates ONLY from TRIAL, READ_ONLY(trial_*) and SUSPENDED. A READ_ONLY an admin set, or a
    // CANCELLED tenant, is never revived by a renewal landing on the still-live subscription: no change, a warn
    // and an audit row.
    describe("F4: a renewal never undoes an admin's READ_ONLY / CANCELLED", () => {
      const blockedAudit = (prisma: any) =>
        prisma.auditLog.create.mock.calls.find(
          (c: any[]) => c[0].data.action === "PAID_WHILE_ADMIN_LOCKED",
        )?.[0].data;

      // SA-832b (A nit): a LOST alert is permanent (Stripe is acked), so a failed alert write now fails the webhook and
      // Stripe redelivers; the redelivery re-runs the same handler and the (deduped) alert is raised then.
      it("an alert/audit write that fails is logged and FAILS the webhook, so the redelivery raises it", async () => {
        const { svc, prisma } = make({
          transitionCount: 1,
          sub: row({ status: "READ_ONLY", readOnlyReason: "admin_set" }),
        });
        prisma.auditLog.create.mockRejectedValue(new Error("db down"));
        const err = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
        const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
        await expect((svc as any).onPaymentSucceeded(sub("sub_1"))).rejects.toThrow("db down");
        expect(err).toHaveBeenCalled();
        // the redelivery: the write works now and the alert lands
        prisma.auditLog.create.mockResolvedValue({});
        await (svc as any).onPaymentSucceeded(sub("sub_1"));
        expect(blockedAudit(prisma)).toBeDefined();
        err.mockRestore();
        warn.mockRestore();
      });

      // SA-832b (B nit): the first payment of a subscription fires BOTH checkout.session.completed and
      // invoice.payment_succeeded. Both alert on a locked tenant; they are correlated by the subscription id (and the
      // invoice id when both carry it) so ops sees ONE row per payment, in either order.
      describe("SA-832b: one alert per payment across both webhooks", () => {
        const lockedRow = () => row({ status: "READ_ONLY", readOnlyReason: "admin_set" });
        const completion = {
          id: "cs_locked",
          metadata: { tenantId: "t1" },
          subscription: "sub_1",
          customer: "cus_1",
          invoice: "in_paid",
          payment_status: "paid",
          amount_total: 34_900,
        };
        const harness = () => {
          const h = make({ transitionCount: 0, sub: lockedRow() });
          h.prisma.tenant.findUnique.mockResolvedValue({
            id: "t1",
            class: "PRODUCTION",
            status: "READ_ONLY",
            readOnlyReason: "admin_set",
            plan: "STARTER",
            planVersionId: "v1",
          });
          // the audit table as the database: what writeAdminNotice created is what the next lookup finds
          const rows: any[] = [];
          h.prisma.auditLog.create.mockImplementation(async ({ data }: any) => {
            rows.push(data);
            return {};
          });
          h.prisma.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
            where.action === "PAID_WHILE_ADMIN_LOCKED"
              ? (rows.find((r) => r.action === "PAID_WHILE_ADMIN_LOCKED") ?? null)
              : null,
          );
          const alerts = () => rows.filter((r) => r.action === "PAID_WHILE_ADMIN_LOCKED");
          jest
            .spyOn(h.svc, "syncStripeSubscriptionPrice")
            .mockResolvedValue({ synced: true, unchanged: true });
          return { ...h, alerts };
        };
        const quiet = () => [
          jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined),
          jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined),
        ];

        it.each(["checkout first", "invoice first"])(
          "%s: ONE PAID_WHILE_ADMIN_LOCKED row",
          async (order) => {
            const mocks = quiet();
            const { svc, alerts } = harness();
            if (order === "checkout first") {
              await (svc as any).onCheckoutCompleted(completion);
              await (svc as any).onPaymentSucceeded(sub("sub_1"));
            } else {
              await (svc as any).onPaymentSucceeded(sub("sub_1"));
              await (svc as any).onCheckoutCompleted(completion);
            }
            mocks.forEach((m) => m.mockRestore());
            expect(alerts()).toHaveLength(1);
            expect(alerts()[0].meta).toMatchObject({
              platformAdmin: true,
              stripeSubId: "sub_1",
              invoiceId: "in_paid",
            });
          },
        );

        it("the dedupe lookup is keyed by the subscription id, scoped to the tenant", async () => {
          const mocks = quiet();
          const { svc, prisma } = harness();
          await (svc as any).onPaymentSucceeded(sub("sub_1"));
          mocks.forEach((m) => m.mockRestore());
          const lookup = prisma.auditLog.findFirst.mock.calls.find(
            (c: any[]) => c[0].where.action === "PAID_WHILE_ADMIN_LOCKED",
          )?.[0].where;
          expect(lookup.tenantId).toBe("t1");
          expect(JSON.stringify(lookup)).toContain("stripeSubId");
          expect(JSON.stringify(lookup)).toContain("sub_1");
        });

        // B nit: the money has been TAKEN on a subscription that keeps billing; refunding the charge is not enough.
        it("the alert text tells ops to refund AND cancel the Stripe subscription (from either webhook)", async () => {
          const mocks = quiet();
          for (const run of [
            (s: any) => s.onPaymentSucceeded(sub("sub_1")),
            (s: any) => s.onCheckoutCompleted(completion),
          ]) {
            const { svc, alerts } = harness();
            await run(svc);
            const message = alerts()[0].meta.message as string;
            expect(message).toMatch(/refund/i);
            expect(message).toMatch(/cancel the Stripe subscription sub_1/i);
            expect(message).toMatch(/every cycle|keeps billing/i);
          }
          mocks.forEach((m) => m.mockRestore());
        });
      });

      it.each([
        ["READ_ONLY(admin_set)", { status: "READ_ONLY", readOnlyReason: "admin_set" }],
        [
          "READ_ONLY(no reason: a legacy admin write)",
          { status: "READ_ONLY", readOnlyReason: null },
        ],
        // SA-832 / 453: the admin SUSPENDED writer now stamps admin_set, so a payment cannot lift it
        ["SUSPENDED(admin_set)", { status: "SUSPENDED", readOnlyReason: "admin_set" }],
        ["CANCELLED", { status: "CANCELLED", readOnlyReason: null }],
      ])(
        "%s + a renewal on its own subscription: stays put, warned and audited",
        async (_n, tenant) => {
          const { svc, tx, events, prisma } = make({ transitionCount: 1, sub: row(tenant) });
          const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
          await (svc as any).onPaymentSucceeded(sub("sub_1"));
          writesNothingToTheTenant(tx, events);
          expect(prisma.tenant.update).not.toHaveBeenCalled();
          expect(warn).toHaveBeenCalledWith(expect.stringContaining("not reinstating"));
          warn.mockRestore();
          // ONE row in the platform-admin feed (platformAdmin: true) is both the audit trail and the ops alert
          expect(blockedAudit(prisma)).toMatchObject({
            tenantId: "t1",
            entityType: "tenant",
            meta: {
              platformAdmin: true,
              status: tenant.status,
              readOnlyReason: tenant.readOnlyReason,
              invoiceId: "in_paid",
              amountPaid: 34900,
            },
          });
          expect(blockedAudit(prisma).meta.message).toMatch(/in_paid/);
        },
      );

      it.each([
        ["TRIAL", { status: "TRIAL", readOnlyReason: null }],
        ["SUSPENDED", { status: "SUSPENDED", readOnlyReason: null }],
        ["READ_ONLY(trial_expired)", { status: "READ_ONLY", readOnlyReason: "trial_expired" }],
        ["READ_ONLY(trial_cancelled)", { status: "READ_ONLY", readOnlyReason: "trial_cancelled" }],
      ])("%s is still reinstated by a payment on its own subscription", async (_n, tenant) => {
        const { svc, events, prisma } = make({ transitionCount: 1, sub: row(tenant) });
        await (svc as any).onPaymentSucceeded(sub("sub_1"));
        expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_RESUMED)).toBe(349);
        expect(blockedAudit(prisma)).toBeUndefined();
      });

      it("SA-832 / 453: the reinstating CAS carries the shared predicate, so a lock set after the read cannot be lifted", async () => {
        const { svc, tx } = make({ transitionCount: 1, sub: row({}) });
        await (svc as any).onPaymentSucceeded(sub("sub_1"));
        expect(tx.tenant.updateMany.mock.calls[0][0].where).toEqual({
          id: "t1",
          status: { not: "ACTIVE" },
          ...paymentReinstatableWhere(),
        });
      });

      it("an ACTIVE tenant's ordinary renewal is untouched (no warn, no audit)", async () => {
        const { svc, prisma } = make({
          transitionCount: 0,
          sub: row({ status: "ACTIVE", readOnlyReason: null }),
        });
        await (svc as any).onPaymentSucceeded(sub("sub_1"));
        expect(blockedAudit(prisma)).toBeUndefined();
      });
    });

    it("a late payment on an old subscription by a READ_ONLY(trial_expired) tenant: no reinstatement", async () => {
      const { svc, tx, events } = make({
        transitionCount: 1,
        sub: row({ status: "READ_ONLY", readOnlyReason: "trial_expired" }),
      });
      await (svc as any).onPaymentSucceeded(sub("sub_OLD"));
      writesNothingToTheTenant(tx, events);
    });

    it("READ_ONLY(trial_cancelled) paying another subscription's invoice: no reinstatement", async () => {
      const { svc, tx, events } = make({
        transitionCount: 1,
        sub: row({ status: "READ_ONLY", readOnlyReason: "trial_cancelled" }),
      });
      await (svc as any).onPaymentSucceeded(sub("sub_OLD"));
      writesNothingToTheTenant(tx, events);
    });

    it("an invoice with NO subscription (a one-off) reinstates nothing", async () => {
      const { svc, tx, events } = make({ transitionCount: 1, sub: row({}) });
      await (svc as any).onPaymentSucceeded(sub(null));
      writesNothingToTheTenant(tx, events);
    });

    it("a row with a NULL stripeSubId (released by a cancel) is never reinstated, even by an invoice that names a subscription", async () => {
      const { svc, tx, events } = make({
        transitionCount: 1,
        sub: row({}, { stripeSubId: null }),
      });
      await (svc as any).onPaymentSucceeded(sub("sub_1"));
      writesNothingToTheTenant(tx, events);
    });

    it("the failed-payment count still resets (a payment did land) even when nothing is reinstated", async () => {
      const { svc, prisma } = make({ transitionCount: 1, sub: row({}, { failedPaymentCount: 2 }) });
      await (svc as any).onPaymentSucceeded(sub("sub_OLD"));
      expect(prisma.tenantSubscription.update).toHaveBeenCalledWith({
        where: { tenantId: "t1" },
        data: { failedPaymentCount: 0 },
      });
    });
  });

  describe("onPaymentSucceeded (SUSPENDED → ACTIVE)", () => {
    it("re-adds a POSITIVE delta via a non-ACTIVE→ACTIVE CAS on reinstatement", async () => {
      const { svc, tx, events } = make({ transitionCount: 1, sub: STRIPE_PAYER });
      await (svc as any).onPaymentSucceeded(OWN_INVOICE);
      expect(tx.tenant.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: "t1", status: { not: "ACTIVE" } },
        data: { status: "ACTIVE" },
      });
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_RESUMED)).toBe(349);
    });

    it("R3 an ACTIVE transition's CAS write also clears a stale readOnlyReason", async () => {
      const { svc, tx } = make({ transitionCount: 1, sub: STRIPE_PAYER });
      await (svc as any).onPaymentSucceeded(OWN_INVOICE);
      expect(tx.tenant.updateMany.mock.calls[0][0].data).toEqual({
        status: "ACTIVE",
        readOnlyReason: null,
      });
    });

    it("emits no delta on a renewal / lost race (CAS finds the tenant already ACTIVE)", async () => {
      const { svc, events } = make({ transitionCount: 0 });
      await (svc as any).onPaymentSucceeded(OWN_INVOICE);
      expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
    });

    // STRIPE-CANCEL-1: a tenant who self-serve cancelled (cancelAtPeriodEnd armed) must not be
    // silently resurrected by the next invoice.payment_succeeded — the Stripe subscription was
    // never actually cancelled at period end (that's the defect), so reinstating here would flap
    // the tenant READ_ONLY<->ACTIVE every cycle while Stripe keeps charging. R4.
    it("STRIPE-CANCEL-1 does not reinstate a READ_ONLY tenant with cancelAtPeriodEnd armed — warns and returns, refresh still runs", async () => {
      const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      const { svc, prisma, tx, events, tenantStatus } = make({
        transitionCount: 1,
        sub: {
          tenantId: "t1",
          planKey: "BUSINESS",
          basePriceSnapshot: 349,
          discount: 0,
          stripeSubId: "sub_1",
          cancelAtPeriodEnd: true,
          // R2: the guard is now narrowed to EXECUTED cancellations (READ_ONLY/CANCELLED) —
          // this is the case the guard must still catch.
          tenant: { status: "READ_ONLY" },
        },
      });
      await (svc as any).onPaymentSucceeded(OWN_INVOICE);
      // The best-effort period-date refresh still runs (it happens before the check).
      expect(prisma.tenantSubscription.update).toHaveBeenCalledWith({
        where: { tenantId: "t1" },
        data: { periodStart: expect.any(Date), periodEnd: expect.any(Date) },
      });
      // No status write, no ledger delta, no disarmedDowngrade (a 2nd tenantSubscription.update),
      // no cache invalidation — nothing else changed.
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.tenant.updateMany).not.toHaveBeenCalled();
      expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
      expect(prisma.tenantSubscription.update).toHaveBeenCalledTimes(1);
      expect(tenantStatus.invalidate).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("STRIPE-CANCEL-1"));
      warn.mockRestore();
    });

    it("STRIPE-CANCEL-1 guard: cancelAtPeriodEnd:false reinstates exactly as before", async () => {
      const { svc, tx, events } = make({
        transitionCount: 1,
        sub: {
          tenantId: "t1",
          planKey: "BUSINESS",
          basePriceSnapshot: 349,
          discount: 0,
          stripeSubId: "sub_1",
          cancelAtPeriodEnd: false,
          tenant: { status: "SUSPENDED", readOnlyReason: null },
        },
      });
      await (svc as any).onPaymentSucceeded(OWN_INVOICE);
      expect(tx.tenant.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: "t1", status: { not: "ACTIVE" } },
        data: { status: "ACTIVE" },
      });
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_RESUMED)).toBe(349);
    });

    // (15) R2 (Opus F3) — a SUSPENDED (past-due) tenant who scheduled a cancellation and then
    // PAYS the past-due invoice paid for the period and must be reinstated: nothing else moves
    // them (applyScheduledCancellations only ever looks at ACTIVE tenants). The guard is
    // narrowed to EXECUTED cancellations (READ_ONLY/CANCELLED) only — SUSPENDED falls through
    // to the existing reinstatement exactly as before this fix; cancelAtPeriodEnd stays armed,
    // and cancel() (now Stripe-first) has already told Stripe, which ends the subscription at
    // period end via onSubscriptionDeleted.
    it("REG R2 reinstates a SUSPENDED tenant even though cancelAtPeriodEnd is armed", async () => {
      const { svc, tx, events, tenantStatus } = make({
        transitionCount: 1,
        sub: {
          tenantId: "t1",
          planKey: "BUSINESS",
          basePriceSnapshot: 349,
          discount: 0,
          stripeSubId: "sub_1",
          cancelAtPeriodEnd: true,
          tenant: { status: "SUSPENDED" },
        },
      });
      await (svc as any).onPaymentSucceeded(OWN_INVOICE);
      expect(tx.tenant.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: "t1", status: { not: "ACTIVE" } },
        data: { status: "ACTIVE" },
      });
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_RESUMED)).toBe(349);
      expect(tenantStatus.invalidate).toHaveBeenCalledWith("t1");
    });

    // (16) R2 — a terminal CANCELLED tenant with cancelAtPeriodEnd armed stays refused, same as
    // READ_ONLY: reinstating a terminal tenant off a late invoice.payment_succeeded is never
    // correct.
    it("REG R2 still refuses reinstatement for a CANCELLED tenant with cancelAtPeriodEnd armed", async () => {
      const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      const { svc, prisma, tx, events } = make({
        transitionCount: 1,
        sub: {
          tenantId: "t1",
          planKey: "BUSINESS",
          basePriceSnapshot: 349,
          discount: 0,
          stripeSubId: "sub_1",
          cancelAtPeriodEnd: true,
          tenant: { status: "CANCELLED" },
        },
      });
      await (svc as any).onPaymentSucceeded(OWN_INVOICE);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tx.tenant.updateMany).not.toHaveBeenCalled();
      expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("STRIPE-CANCEL-1"));
      warn.mockRestore();
    });
  });

  describe("onCheckoutCompleted (non-ACTIVE → ACTIVE)", () => {
    it("re-adds a POSITIVE delta when a non-ACTIVE tenant re-enters via checkout", async () => {
      const { svc, events } = make({ transitionCount: 1 });
      await (svc as any).onCheckoutCompleted({
        metadata: { tenantId: "t1" },
        subscription: "sub_1",
        customer: "cus_1",
        payment_status: "paid", // P0 hotfix: only a settled session activates
      });
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_RESUMED)).toBe(349);
    });

    it("emits no delta for a fresh checkout with no plans-as-data planKey (even though it activates)", async () => {
      const { svc, events } = make({
        transitionCount: 1,
        sub: { tenantId: "t1", planKey: null, basePriceSnapshot: null, discount: 0 },
      });
      await (svc as any).onCheckoutCompleted({
        metadata: { tenantId: "t1" },
        subscription: "sub_1",
        customer: "cus_1",
        payment_status: "paid", // P0 hotfix: only a settled session activates
      });
      expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
    });

    // SA-832 row 453: the completion is the SECOND writer that flipped READ_ONLY(admin_set) / CANCELLED to ACTIVE
    // (a session opened before an admin lock still completes). ONE predicate (paymentReinstatable, dunning-config)
    // gates its CAS; a completion that lands on an admin lock stays locked, writes PAID_WHILE_ADMIN_LOCKED (the
    // platform-admin feed row that is also the ops alert) and never books a +MRR resume. Refunding is the owner's call.
    describe("SA-832 / 453: a completion never lifts an admin's lock", () => {
      const paidSession = {
        id: "cs_locked",
        metadata: { tenantId: "t1" },
        subscription: "sub_1",
        customer: "cus_1",
        payment_status: "paid",
        amount_total: 34_900,
      };
      const lockedTenant = (status: string, readOnlyReason: string | null) => ({
        id: "t1",
        class: "PRODUCTION",
        status,
        readOnlyReason,
        plan: "STARTER",
        planVersionId: "v1",
      });
      const alertOf = (prisma: any) =>
        prisma.auditLog.create.mock.calls.find(
          (c: any[]) => c[0].data.action === "PAID_WHILE_ADMIN_LOCKED",
        )?.[0].data;

      it("the CAS carries the shared predicate (an admin lock can never match it)", async () => {
        const { svc, tx } = make({ transitionCount: 1 });
        await (svc as any).onCheckoutCompleted(paidSession);
        const cas = tx.tenant.updateMany.mock.calls.find(
          (c: any[]) => c[0].data.status === "ACTIVE",
        )?.[0];
        expect(cas.where).toEqual({
          id: "t1",
          status: { not: "ACTIVE" },
          ...paymentReinstatableWhere(),
        });
      });

      it.each([
        ["READ_ONLY(admin_set)", "READ_ONLY", "admin_set"],
        ["READ_ONLY(no reason: a legacy admin write)", "READ_ONLY", null],
        ["SUSPENDED(admin_set)", "SUSPENDED", "admin_set"],
        ["CANCELLED", "CANCELLED", null],
      ])(
        "%s: the lock holds (the CAS misses), no resume is booked, and ONE alert row is written",
        async (_n, status, reason) => {
          const { svc, prisma, events } = make({ transitionCount: 0 });
          prisma.tenant.findUnique.mockResolvedValue(lockedTenant(status, reason));
          const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
          await (svc as any).onCheckoutCompleted(paidSession);
          warn.mockRestore();
          expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
          const alert = alertOf(prisma);
          expect(alert).toMatchObject({
            tenantId: "t1",
            entityType: "tenant",
            meta: {
              platformAdmin: true,
              status,
              readOnlyReason: reason,
              checkoutSessionId: "cs_locked",
            },
          });
          expect(alert.meta.message).toMatch(/cs_locked/);
          expect(
            prisma.auditLog.create.mock.calls.filter(
              (c: any[]) => c[0].data.action === "PAID_WHILE_ADMIN_LOCKED",
            ),
          ).toHaveLength(1);
        },
      );

      it("a lost CAS on a tenant that is simply ACTIVE (a racing delivery won) writes no alert", async () => {
        const { svc, prisma } = make({ transitionCount: 0 });
        prisma.tenant.findUnique.mockResolvedValue(lockedTenant("ACTIVE", null));
        await (svc as any).onCheckoutCompleted(paidSession);
        expect(alertOf(prisma)).toBeUndefined();
      });

      it("a lost CAS on a tenant whose lock IS billing-caused (it moved on) writes no alert either", async () => {
        const { svc, prisma } = make({ transitionCount: 0 });
        prisma.tenant.findUnique.mockResolvedValue(lockedTenant("READ_ONLY", "trial_expired"));
        await (svc as any).onCheckoutCompleted(paidSession);
        expect(alertOf(prisma)).toBeUndefined();
      });

      it("SA-832b: an alert that cannot be written FAILS the webhook (not a permanent loss); the redelivery raises it", async () => {
        const { svc, prisma } = make({ transitionCount: 0 });
        prisma.tenant.findUnique.mockResolvedValue(lockedTenant("READ_ONLY", "admin_set"));
        // only THIS alert fails (the price push has its own, deliberately throwing, notice)
        prisma.auditLog.create.mockImplementation(async ({ data }: any) => {
          if (data.action === "PAID_WHILE_ADMIN_LOCKED") throw new Error("db down");
          return {};
        });
        const err = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
        const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
        await expect((svc as any).onCheckoutCompleted(paidSession)).rejects.toThrow("db down");
        expect(err).toHaveBeenCalled();
        // the redelivery: the apply marker exists, the early-return path re-checks the lock and raises the alert
        prisma.auditLog.create.mockResolvedValue({});
        prisma.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
          where.action === "STRIPE_CHECKOUT_APPLIED" ? { id: "a1" } : null,
        );
        jest
          .spyOn(svc, "syncStripeSubscriptionPrice")
          .mockResolvedValue({ synced: true, unchanged: true });
        await (svc as any).onCheckoutCompleted(paidSession);
        expect(alertOf(prisma)).toMatchObject({ meta: { checkoutSessionId: "cs_locked" } });
        err.mockRestore();
        warn.mockRestore();
      });
    });

    // W-1509 (SA-1535 PR-B, second part): a checkout that links or activates a business whose class is not PRODUCTION
    // leaves ONE platform-admin notice per session (idempotent per session id, in the shape of
    // alertCheckoutPaidOnLockedTenant). It never blocks and never changes the status. The fix decides the exact audit
    // action constant, so the assertions go through `classNotices`, which matches ANY platform-admin notice row whose
    // meta names the session and whose message or meta says the class (TEST) is not PRODUCTION.
    describe("W-1509 (SA-1535 PR-B): a checkout on a business that is not PRODUCTION leaves one admin notice per session", () => {
      const session = {
        id: "cs_w1509",
        metadata: { tenantId: "t1" },
        subscription: "sub_1",
        customer: "cus_1",
        payment_status: "paid",
        amount_total: 34_900,
      };
      const tenantRow = (cls: string, status: string) => ({
        id: "t1",
        class: cls,
        status,
        readOnlyReason: null,
        plan: "STARTER",
        planVersionId: "v1",
      });
      const subOf = (cls: string) => ({
        tenantId: "t1",
        planKey: "BUSINESS",
        basePriceSnapshot: 349,
        discount: 0,
        stripeSubId: null,
        stripeCustomerId: "cus_1",
        tenant: { status: "TRIAL", readOnlyReason: null, class: cls },
      });
      /** a lenient `where` evaluator over the stored audit rows: scalars by equality, meta.path/equals, OR / AND. */
      const rowMatches = (row: any, where: any): boolean =>
        where == null ||
        Object.entries(where).every(([k, v]: [string, any]) => {
          if (k === "OR") return v.some((w: any) => rowMatches(row, w));
          if (k === "AND")
            return (Array.isArray(v) ? v : [v]).every((w: any) => rowMatches(row, w));
          if (k === "meta") return v?.path ? row.meta?.[v.path[0]] === v.equals : true;
          if (v !== null && typeof v === "object") return true; // an operator this fake does not model (gte, not, in)
          return row[k] === v;
        });
      /** one in-memory audit trail behind BOTH clients, so a redelivery meets what the first delivery wrote */
      const harness = (cls: string) => {
        const h = make({ transitionCount: 1, sub: subOf(cls) });
        const rows: any[] = [];
        const create = async ({ data }: any) => {
          rows.push(data);
          return {};
        };
        const findFirst = async ({ where }: any) =>
          rows.find((r) => rowMatches(r, where)) ? { id: "row" } : null;
        h.prisma.auditLog.create.mockImplementation(create);
        h.tx.auditLog.create.mockImplementation(create);
        h.prisma.auditLog.findFirst.mockImplementation(findFirst);
        h.tx.auditLog.findFirst.mockImplementation(findFirst);
        h.prisma.tenant.findUnique.mockResolvedValue(tenantRow(cls, "TRIAL"));
        jest
          .spyOn(h.svc, "syncStripeSubscriptionPrice")
          .mockResolvedValue({ synced: true, unchanged: true });
        return { ...h, rows };
      };
      // every platform-admin row that names this session (the fix's action constant is not assumed)
      const adminRowsOfSession = (rows: any[]) =>
        rows.filter(
          (d) => d.meta?.platformAdmin === true && d.meta?.checkoutSessionId === session.id,
        );
      const classNotices = (rows: any[]) =>
        adminRowsOfSession(rows).filter((d) => {
          const text = `${d.meta?.message ?? ""} ${JSON.stringify(d.meta ?? {})}`;
          return /TEST/.test(text) && /class/i.test(text) && /not\s+PRODUCTION/i.test(text);
        });

      it("N1: a TEST-class business whose checkout completes paid: exactly ONE notice row for the session, and the status still activates", async () => {
        const h = harness("TEST");
        await (h.svc as any).onCheckoutCompleted(session);
        // it never blocks: the activating CAS still ran
        expect(
          h.tx.tenant.updateMany.mock.calls.some((c: any[]) => c[0].data.status === "ACTIVE"),
        ).toBe(true);
        expect(classNotices(h.rows)).toHaveLength(1);
        expect(classNotices(h.rows)[0]).toMatchObject({ tenantId: "t1", entityType: "tenant" });
      });

      it("N1: the same session delivered twice reaches the notice twice and still leaves ONE (the dedupe) [two notices]", async () => {
        // R-408 MINOR-1: a PAID redelivery returns at ALREADY_APPLIED before the notice, so it never tested the dedupe.
        // The unpaid completion (it links, writes no APPLIED marker) then the settled delivery of the SAME session both
        // pass the notice; only the per-session dedupe keeps it to one.
        const h = harness("TEST");
        await (h.svc as any).onCheckoutCompleted({ ...session, payment_status: "unpaid" });
        expect(classNotices(h.rows)).toHaveLength(1);
        await (h.svc as any).onCheckoutCompleted(session);
        expect(classNotices(h.rows)).toHaveLength(1);
      });

      it("N1: a PRODUCTION business leaves no notice for the session", async () => {
        const h = harness("PRODUCTION");
        await (h.svc as any).onCheckoutCompleted(session);
        expect(
          h.tx.tenant.updateMany.mock.calls.some((c: any[]) => c[0].data.status === "ACTIVE"),
        ).toBe(true);
        expect(adminRowsOfSession(h.rows)).toHaveLength(0);
      });
    });

    // P0 HOTFIX (live money): an ACH / bank-debit checkout completes UNPAID; activating then flips the tenant ACTIVE
    // days before the funds clear, and a failed debit would leave them ACTIVE and unpaid.
    describe("payment_status gate", () => {
      const sessionOf = (payment_status?: string) => ({
        id: "cs_ach",
        metadata: { tenantId: "t1" },
        subscription: "sub_1",
        customer: "cus_1",
        ...(payment_status === undefined ? {} : { payment_status }),
      });

      it.each(["unpaid", undefined, "weird"])(
        "payment_status %s: linked (its LINKED row only), NOT activated, no APPLIED marker, no MRR delta",
        async (status) => {
          const { svc, prisma, tx, events } = make({ transitionCount: 1 });
          await (svc as any).onCheckoutCompleted(sessionOf(status as string | undefined));
          expect(prisma.tenantSubscription.upsert).toHaveBeenCalledTimes(1); // the linking writes land
          expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
          // the APPLIED marker is written through the apply transaction's client, never for an unpaid session: the one
          // row it leaves is the LINKED marker (SA-1332 R1), which makes the subscription link-pending
          expect(tx.auditLog.create.mock.calls.map((c: any[]) => c[0].data.action)).toEqual([
            STRIPE_CHECKOUT_LINKED_ACTION,
          ]);
        },
      );

      it.each(["paid", "no_payment_required"])("payment_status %s activates", async (status) => {
        const { svc, events } = make({ transitionCount: 1 });
        await (svc as any).onCheckoutCompleted(sessionOf(status));
        expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_RESUMED)).toBe(349);
      });

      it("the webhook routes async_payment_succeeded to the same handler (the payload is the now-paid session)", async () => {
        const { svc } = make({ transitionCount: 1 });
        const spy = jest.spyOn(svc as any, "onCheckoutCompleted").mockResolvedValue(undefined);
        const object = sessionOf("paid");
        await svc.handleWebhookEvent({
          id: "evt_1",
          type: "checkout.session.async_payment_succeeded",
          data: { object },
        });
        expect(spy).toHaveBeenCalledWith(object);
      });

      it("a PAID session writes the marker through the apply transaction (the control for the row above)", async () => {
        const { svc, tx } = make({ transitionCount: 1 });
        await (svc as any).onCheckoutCompleted(sessionOf("paid"));
        expect(tx.auditLog.create).toHaveBeenCalledWith(
          expect.objectContaining({
            data: expect.objectContaining({
              action: "STRIPE_CHECKOUT_APPLIED",
              entityId: "cs_ach",
            }),
          }),
        );
      });

      it("a failed debit of a session that completed BEFORE the hotfix (marker present) says the tenant is ACTIVE and UNPAID", async () => {
        const { svc, prisma, tx } = make({ transitionCount: 1 });
        prisma.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
          where.action === "STRIPE_CHECKOUT_APPLIED" ? { id: "a1" } : null,
        );
        await (svc as any).onCheckoutAsyncPaymentFailed(sessionOf("unpaid"));
        const rows = tx.auditLog.create.mock.calls.map((c: any[]) => c[0].data);
        const trail = rows.find((r: any) => r.action === "STRIPE_CHECKOUT_ASYNC_PAYMENT_FAILED");
        const notice = rows.find((r: any) => r.action === "STRIPE_ASYNC_PAYMENT_FAILED");
        expect(trail.meta).toMatchObject({ reason: "async_payment_failed", activated: true });
        expect(notice.meta.activated).toBe(true);
        expect(notice.meta.message).toMatch(/ACTIVE and UNPAID/);
        expect(notice.meta.message).not.toMatch(/not activated/);
      });

      it("a failed debit of a session that never activated says so (no marker)", async () => {
        const { svc, tx } = make({ transitionCount: 1 });
        await (svc as any).onCheckoutAsyncPaymentFailed(sessionOf("unpaid"));
        const notice = tx.auditLog.create.mock.calls
          .map((c: any[]) => c[0].data)
          .find((r: any) => r.action === "STRIPE_ASYNC_PAYMENT_FAILED");
        expect(notice.meta.activated).toBe(false);
        expect(notice.meta.message).toMatch(/not activated by this checkout/);
      });

      it("async_payment_failed activates nothing and routes only to the notice handler", async () => {
        const { svc } = make({ transitionCount: 1 });
        const done = jest.spyOn(svc as any, "onCheckoutCompleted").mockResolvedValue(undefined);
        const failed = jest
          .spyOn(svc as any, "onCheckoutAsyncPaymentFailed")
          .mockResolvedValue(undefined);
        const object = sessionOf("unpaid");
        await svc.handleWebhookEvent({
          id: "evt_2",
          type: "checkout.session.async_payment_failed",
          data: { object },
        });
        expect(failed).toHaveBeenCalledWith(object);
        expect(done).not.toHaveBeenCalled();
      });
    });
  });
});

// WP14 / B445: `onCheckoutCompleted`'s upsert wrote NEITHER branch's `planKey` string column
// (the "new source of truth" per schema comment) and the create branch read the wrong metadata
// key (`session.metadata?.plan`, always undefined — checkout stamps `metadata.planKey`), so
// `currentPlan` silently defaulted to STARTER and `planKey` stayed permanently null after every
// real Stripe checkout. That starves `emitPayingDelta` (gated on `planKey != null`) and
// billing-cron's `planKey: { not: null }` MRR filter forever. No new idempotency mechanism is
// added — `transitionAndEmit`'s existing conditional updateMany (the CAS on `count === 1`) is
// still the only thing gating a double emit; these tests prove it already covers the new writes.
describe("onCheckoutCompleted — B445 planKey + basePriceSnapshot write", () => {
  const session = (planKey: string | null | undefined = "GROWTH") => ({
    metadata: { tenantId: "t1", ...(planKey ? { planKey } : {}) },
    subscription: "sub_1",
    customer: "cus_1",
    payment_status: "paid", // P0 hotfix: only a settled session activates
  });

  it("(1) create branch: writes planKey + basePriceSnapshot (and maps currentPlan via planKeyToEnum) and emits exactly one MRR delta", async () => {
    const { svc, prisma, events } = make({ transitionCount: 1 });
    await (svc as any).onCheckoutCompleted(session("GROWTH"));

    const call = prisma.tenantSubscription.upsert.mock.calls[0][0];
    expect(call.create).toMatchObject({
      planKey: "GROWTH",
      basePriceSnapshot: 349,
      currentPlan: "TEAM", // planKeyToEnum("GROWTH")
    });
    expect(
      emitted(events).filter((t: string) => t === BILLING_EVENTS.SUBSCRIPTION_RESUMED),
    ).toHaveLength(1);
  });

  it("(2) update branch (the common path — ensureStripeCustomer already pre-created the row): also writes planKey + basePriceSnapshot", async () => {
    const { svc, prisma, events } = make({ transitionCount: 1 });
    await (svc as any).onCheckoutCompleted(session("GROWTH"));

    const call = prisma.tenantSubscription.upsert.mock.calls[0][0];
    expect(call.update).toMatchObject({ planKey: "GROWTH", basePriceSnapshot: 349 });
    expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_RESUMED)).toBe(349);
  });

  // B1400 (SA-1304 v3 Y1 / BP-2): the completion stamped billingInterval but never the cycle, so a yearly checkout
  // left cycle MONTHLY. The cycle now rides the same conditional as the interval: no interval, no cycle write.
  it.each([
    ["year", "ANNUAL"],
    ["month", "MONTHLY"],
  ])(
    "REG-B1400 a checkout completed with interval %s writes cycle %s beside it, on create and update [cycle MONTHLY with interval year]",
    async (interval, cycle) => {
      const { svc, prisma } = make({ transitionCount: 1 });
      const s = session("GROWTH");
      await (svc as any).onCheckoutCompleted({ ...s, metadata: { ...s.metadata, interval } });
      const call = prisma.tenantSubscription.upsert.mock.calls[0][0];
      expect(call.create).toMatchObject({ billingInterval: interval, cycle });
      expect(call.update).toMatchObject({ billingInterval: interval, cycle });
    },
  );

  it("REG-B1400 a checkout with no interval writes neither the interval nor the cycle on update (unchanged)", async () => {
    const { svc, prisma } = make({ transitionCount: 1 });
    await (svc as any).onCheckoutCompleted(session("GROWTH"));
    const call = prisma.tenantSubscription.upsert.mock.calls[0][0];
    expect(call.update).not.toHaveProperty("billingInterval");
    expect(call.update).not.toHaveProperty("cycle");
    expect(call.create).not.toHaveProperty("cycle");
  });

  it("(3) idempotent replay of the same webhook emits the MRR delta only once — the existing CAS covers it, no new mechanism added", async () => {
    const { svc, tx, events } = make({ transitionCount: 1 });
    tx.tenant.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

    await (svc as any).onCheckoutCompleted(session("GROWTH"));
    await (svc as any).onCheckoutCompleted(session("GROWTH")); // replay — CAS loses, count 0

    expect(
      emitted(events).filter((t: string) => t === BILLING_EVENTS.SUBSCRIPTION_RESUMED),
    ).toHaveLength(1);
  });

  it("(4) negative: metadata carries neither planKey nor the legacy plan key — left completely unchanged on the update branch, no emit", async () => {
    const { svc, prisma, events } = make({
      transitionCount: 1,
      sub: {
        tenantId: "t1",
        planKey: null,
        basePriceSnapshot: null,
        discount: 0,
        stripeCustomerId: "cus_1",
      },
    });
    await (svc as any).onCheckoutCompleted(session(null));

    const call = prisma.tenantSubscription.upsert.mock.calls[0][0];
    expect(call.create.planKey).toBeNull();
    expect(call.update).not.toHaveProperty("planKey");
    expect(call.update).not.toHaveProperty("basePriceSnapshot");
    expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
  });

  it("(5) resolveCatalogPricing throwing does not crash the handler — planKey still gets written, basePriceSnapshot left unset", async () => {
    const pricing = {
      resolveCatalogPricing: jest.fn().mockRejectedValue(new Error("isCustom plan, no price")),
      scheduledPrice: jest.fn(async () => null),
      resolveTenantPricing: jest.fn().mockRejectedValue(new BadRequestException("no price")),
    };
    const { svc, prisma, events } = make({ transitionCount: 1, pricing });

    await expect((svc as any).onCheckoutCompleted(session("GROWTH"))).resolves.toBeUndefined();

    const call = prisma.tenantSubscription.upsert.mock.calls[0][0];
    expect(call.create).toMatchObject({ planKey: "GROWTH", basePriceSnapshot: null });
    expect(call.update).toMatchObject({ planKey: "GROWTH" });
    expect(call.update).not.toHaveProperty("basePriceSnapshot");
    // Handler still completes and activates/emits off the upserted row's own planKey.
    expect(emitted(events)).toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
  });

  it("(6) a tenant with a negotiated override completing checkout KEEPS the override — basePriceSnapshot is not touched", async () => {
    const { svc, prisma, events } = make({
      transitionCount: 1,
      sub: {
        tenantId: "t1",
        planKey: "GROWTH",
        basePriceSnapshot: 199, // the negotiated figure already on the row
        discount: 0,
        stripeSubId: null,
        stripeCustomerId: "cus_1",
        priceOverrideMonthly: 199,
      },
    });
    await (svc as any).onCheckoutCompleted(session("GROWTH"));

    const call = prisma.tenantSubscription.upsert.mock.calls[0][0];
    expect(call.update).not.toHaveProperty("basePriceSnapshot");
    // mrr (the override actually billed) must equal ledgerMrr (what this event says changed) —
    // no divergence: the resumed event's delta reflects the override figure, not the discarded
    // catalog price. (The mock's upsert returns the static `sub` regardless of `data`, so
    // emitPayingDelta reads the delta straight off sub.basePriceSnapshot === 199.)
    expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_RESUMED)).toBe(199);
  });

  // ── Lane B A2 / B593: the snapshot/restore hook ────────────────────────────────────────────
  describe("plan-transition hook (B593)", () => {
    it("prepare() runs BEFORE the transaction, onPlanChange(tx) INSIDE it, ahead of the subscription write", async () => {
      const { svc, prisma, tx, planTransition } = make({ transitionCount: 1 });
      const order: string[] = [];
      planTransition.prepare.mockImplementation(async () => {
        order.push("prepare");
        return { enabled: true, planAllows: null };
      });
      const realTx = prisma.$transaction.getMockImplementation();
      prisma.$transaction.mockImplementation(async (fn: any) => {
        order.push("tx-open");
        return realTx!(fn);
      });
      planTransition.onPlanChange.mockImplementation(async () => {
        order.push("onPlanChange");
        return { action: "none" };
      });
      tx.tenantSubscription.upsert.mockImplementation(async (a: unknown) => {
        order.push("upsert");
        return prisma.tenantSubscription.upsert(a);
      });

      await (svc as any).onCheckoutCompleted(session("GROWTH"));

      expect(order.slice(0, 4)).toEqual(["prepare", "tx-open", "onPlanChange", "upsert"]);
      const [txArg, transition] = planTransition.onPlanChange.mock.calls[0];
      expect(txArg).toBe(tx);
      expect(transition).toMatchObject({
        tenantId: "t1",
        fromPlanKey: normalizePlanKey("BUSINESS"), // the stored subscription key, normalised
        toPlanKey: "GROWTH",
        toPlanVersionId: "v1",
        actor: { id: null },
      });
    });

    it("a subscription with no stored planKey is judged from the legacy Tenant.plan", async () => {
      const { svc, prisma, planTransition } = make({
        sub: {
          tenantId: "t1",
          planKey: null,
          basePriceSnapshot: null,
          discount: 0,
          stripeCustomerId: "cus_1",
        },
      });
      prisma.tenant.findUnique.mockResolvedValue({ plan: "PROFESSIONAL", planVersionId: null });

      await (svc as any).onCheckoutCompleted(session("GROWTH"));

      const [, transition] = planTransition.onPlanChange.mock.calls[0];
      expect(transition.fromPlanKey).toBe(planKeyFromEnum("PROFESSIONAL"));
      expect(transition.toPlanVersionId).toBeNull();
    });

    it("a replay: the stored key equals the checkout's plan, so the hook sees NO rank move (from == to)", async () => {
      const { svc, planTransition } = make({
        sub: {
          tenantId: "t1",
          planKey: "GROWTH",
          basePriceSnapshot: 349,
          discount: 0,
          stripeCustomerId: "cus_1",
        },
      });

      await (svc as any).onCheckoutCompleted(session("GROWTH"));

      const [, transition] = planTransition.onPlanChange.mock.calls[0];
      expect(transition.fromPlanKey).toBe(transition.toPlanKey);
    });

    it("a legacy metadata.plan name is normalised to the canonical key before it is stored", async () => {
      const { svc, planTransition } = make();

      await (svc as any).onCheckoutCompleted({
        metadata: { tenantId: "t1", plan: "BUSINESS" },
        subscription: "sub_1",
        customer: "cus_1",
        payment_status: "paid", // P0 hotfix: only a settled session activates
      });

      const [, transition] = planTransition.onPlanChange.mock.calls[0];
      expect(transition.toPlanKey).toBe(normalizePlanKey("BUSINESS"));
    });

    it("MINOR 6 (flag ON): the STORED planKey (create and update) is the canonical key, not the raw legacy metadata string", async () => {
      const { svc, prisma } = make();

      await (svc as any).onCheckoutCompleted({
        metadata: { tenantId: "t1", plan: "BUSINESS" }, // a legacy alias resolves to a canonical key
        subscription: "sub_1",
        customer: "cus_1",
        payment_status: "paid", // P0 hotfix: only a settled session activates
      });

      const canonical = normalizePlanKey("BUSINESS")!;
      const args = prisma.tenantSubscription.upsert.mock.calls[0][0];
      expect(args.update.planKey).toBe(canonical);
      expect(args.create.planKey).toBe(canonical);
    });

    it("flag OFF stays BYTE-IDENTICAL: the legacy metadata.plan string is stored raw (create and update), no canonicalisation", async () => {
      const { svc, prisma, planTransition } = make();
      planTransition.isEnabled.mockResolvedValue(false);

      await (svc as any).onCheckoutCompleted({
        metadata: { tenantId: "t1", plan: "BUSINESS" },
        subscription: "sub_1",
        customer: "cus_1",
        payment_status: "paid", // P0 hotfix: only a settled session activates
      });

      const args = prisma.tenantSubscription.upsert.mock.calls[0][0];
      expect(args.update.planKey).toBe("BUSINESS");
      expect(args.create.planKey).toBe("BUSINESS");
      expect(normalizePlanKey("BUSINESS")).not.toBe("BUSINESS"); // the test would be vacuous otherwise
    });

    it("an unknown plan string is stored as-is (never dropped or nulled)", async () => {
      const { svc, prisma } = make();
      await (svc as any).onCheckoutCompleted(session("GROWTH"));
      expect(prisma.tenantSubscription.upsert.mock.calls[0][0].update.planKey).toBe("GROWTH");
    });

    it("the checkout transaction has an explicit, bounded budget (our own number — Stripe documents no seconds figure)", async () => {
      const { svc, prisma } = make();

      await (svc as any).onCheckoutCompleted(session("GROWTH"));

      const opts = prisma.$transaction.mock.calls[0][1];
      expect(opts).toEqual({ timeout: 6_000, maxWait: 2_000 });
      expect(opts.timeout + opts.maxWait).toBeLessThan(10_000); // bounded: a slow restore times out and Stripe retries
    });

    it("flag OFF: no extra tenant read, the hook is never consulted, and the upsert runs in the tenant-locked transaction (X1)", async () => {
      const { svc, prisma, tx, planTransition } = make({ transitionCount: 1 });
      planTransition.isEnabled.mockResolvedValue(false);
      planTransition.prepare.mockResolvedValue({ enabled: false, planAllows: null });

      await (svc as any).onCheckoutCompleted(session("GROWTH"));

      expect(prisma.tenant.findUnique).not.toHaveBeenCalled();
      expect(planTransition.prepare).not.toHaveBeenCalled();
      expect(planTransition.onPlanChange).not.toHaveBeenCalled();
      // X1: the SAME write, now inside a transaction whose first statement is the tenant row lock, so the
      // duplicate-checkout re-check reads the stored subscription under it; still no hook, no CAS on the plan.
      expect(prisma.tenantSubscription.upsert).toHaveBeenCalledTimes(1);
      expect(tx.tenantSubscription.upsert).toHaveBeenCalledTimes(1);
      expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
        tx.tenantSubscription.findUnique.mock.invocationCallOrder[0],
      );
      expect(tx.tenantSubscription.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
        tx.tenantSubscription.upsert.mock.invocationCallOrder[0],
      );
      // no compare-and-set: the only subscription updateMany is the reinstatement's dunning clear (SA-733r2 N5)
      expect(
        tx.tenantSubscription.updateMany.mock.calls.filter(
          (c: any[]) => !("pausedAt" in c[0].data),
        ),
      ).toEqual([]);
    });

    it("the flag flipped OFF between the two reads: still no hook, the upsert in the locked transaction (prepared.enabled is false)", async () => {
      const { svc, prisma, tx, planTransition } = make({ transitionCount: 1 });
      planTransition.prepare.mockResolvedValue({ enabled: false, planAllows: null });

      await (svc as any).onCheckoutCompleted(session("GROWTH"));

      expect(planTransition.onPlanChange).not.toHaveBeenCalled();
      expect(prisma.tenantSubscription.upsert).toHaveBeenCalledTimes(1);
      expect(tx.tenantSubscription.upsert).toHaveBeenCalledTimes(1);
    });

    it("a checkout that names no plan cannot move it: the hook is not consulted at all", async () => {
      const { svc, planTransition } = make({ transitionCount: 1 });

      await (svc as any).onCheckoutCompleted(session(null));

      expect(planTransition.prepare).not.toHaveBeenCalled();
      expect(planTransition.onPlanChange).not.toHaveBeenCalled();
    });

    describe("review of #1038 — stale/duplicate/forged checkouts (flag ON)", () => {
      const withId = (id = "cs_1", extra: Record<string, unknown> = {}) => ({
        ...session("GROWTH"),
        id,
        ...extra,
      });

      it("BLOCKER 1: the plan write is a compare-and-swap on the plan judged from — a concurrent in-app change makes the checkout throw (Stripe redelivers), nothing is written", async () => {
        const { svc, prisma, tx, events } = make({ transitionCount: 1, casCount: 0 });

        await expect((svc as any).onCheckoutCompleted(withId())).rejects.toThrow(/concurrently/);

        expect(tx.tenantSubscription.updateMany.mock.calls[0][0].where).toEqual({
          tenantId: "t1",
          planKey: "BUSINESS", // the stored key the transition was judged from
          stripeSubId: null, // X1: and the subscription id the duplicate question was judged from
        });
        expect(prisma.tenantSubscription.upsert).not.toHaveBeenCalled();
        expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
        expect(prisma.auditLog.create).not.toHaveBeenCalled(); // no alarm row for the retryable conflict
      });

      it("the CAS matches a NULL stored planKey as IS NULL; a tenant with no subscription row is refused before any write (SA-690)", async () => {
        const nullKey = make({
          sub: {
            tenantId: "t1",
            planKey: null,
            basePriceSnapshot: null,
            discount: 0,
            stripeCustomerId: "cus_1",
          },
        });
        await (nullKey.svc as any).onCheckoutCompleted(withId());
        expect(nullKey.tx.tenantSubscription.updateMany.mock.calls[0][0].where.planKey).toBeNull();

        const fresh = make();
        fresh.prisma.tenantSubscription.findUnique.mockResolvedValue(null);
        await (fresh.svc as any).onCheckoutCompleted(withId());
        expect(fresh.tx.tenantSubscription.updateMany).not.toHaveBeenCalled();
      });

      it("MAJOR 2: a redelivery of an already-applied session does NOTHING (no hook, no write)", async () => {
        const { svc, prisma, tx, planTransition, events } = make({ transitionCount: 1 });
        // only the APPLIED marker exists (the sticky DUPLICATE lookup finds nothing)
        prisma.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
          where.action === "STRIPE_CHECKOUT_APPLIED" ? { id: "a1" } : null,
        );

        await (svc as any).onCheckoutCompleted(withId("cs_done"));

        const applied = prisma.auditLog.findFirst.mock.calls.find(
          (c: any[]) => c[0].where.action === "STRIPE_CHECKOUT_APPLIED",
        );
        expect(applied?.[0].where).toMatchObject({ tenantId: "t1", entityId: "cs_done" });
        expect(planTransition.onPlanChange).not.toHaveBeenCalled();
        expect(prisma.tenantSubscription.upsert).not.toHaveBeenCalled();
        expect(emitted(events)).toEqual([]);
        expect(tx.auditLog.create).not.toHaveBeenCalled();
      });

      // SA-736r F2/M3: the coupon sync rides the checkout completion, LAST - and a redelivery that finds the
      // session already applied STILL syncs (idempotent), so a sync that threw after the upsert is retried.
      it("SA-736r F2: a redelivery of an already-applied session re-syncs the coupon (retrieve by id, then the preview)", async () => {
        const stored = {
          tenantId: "t1",
          planKey: "BUSINESS",
          basePriceSnapshot: 349,
          discount: 0,
          stripeSubId: "sub_1",
          stripeCustomerId: "cus_1",
        };
        const { svc, prisma, stripe } = make({ transitionCount: 1, sub: stored });
        prisma.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
          where.action === "STRIPE_CHECKOUT_APPLIED" ? { id: "a1" } : null,
        );
        await (svc as any).onCheckoutCompleted(withId("cs_done"));
        expect(stripe.retrieveSubscriptionWithDiscounts).toHaveBeenCalledWith("sub_1");
        expect(stripe.previewNextInvoice).toHaveBeenCalledWith("sub_1");
      });

      it("SA-736r M3: a first-time completion syncs LAST (after the activation crossing), and a throwing sync fails the webhook", async () => {
        const stored = {
          tenantId: "t1",
          planKey: "BUSINESS",
          basePriceSnapshot: 349,
          discount: 0,
          stripeSubId: "sub_1",
          stripeCustomerId: "cus_1",
        };
        const { svc, stripe, mutations } = make({ transitionCount: 1, sub: stored });
        const order: string[] = [];
        mutations.adoptCheckoutAddons.mockImplementation(async () => {
          order.push("adopt");
        });
        stripe.retrieveSubscriptionWithDiscounts.mockImplementation(async () => {
          order.push("sync");
          return { id: "sub_1", status: "active", discounts: [] };
        });
        await (svc as any).onCheckoutCompleted(withId("cs_new"));
        expect(order).toEqual(["adopt", "sync"]);

        const bad = make({ transitionCount: 1, sub: stored });
        bad.stripe.retrieveSubscriptionWithDiscounts.mockRejectedValue(new Error("Stripe timeout"));
        await expect((bad.svc as any).onCheckoutCompleted(withId("cs_bad2"))).rejects.toThrow(
          "Stripe timeout",
        );
      });

      it("drops the feature caches AFTER the transaction commits, and not for a redelivery or a failed tx", async () => {
        const ok = make({ transitionCount: 1 });
        const order: string[] = [];
        const realTx = ok.prisma.$transaction.getMockImplementation();
        ok.prisma.$transaction.mockImplementation(async (fn: any, opts: any) => {
          const r = await realTx!(fn, opts);
          order.push("commit");
          return r;
        });
        ok.planTransition.invalidateCaches.mockImplementation(() => order.push("invalidate"));
        await (ok.svc as any).onCheckoutCompleted(withId("cs_inv"));
        // the later status transition opens its own tx; only the order of the first two matters
        expect(order.slice(0, 2)).toEqual(["commit", "invalidate"]);
        expect(ok.planTransition.invalidateCaches).toHaveBeenCalledWith(
          "t1",
          expect.objectContaining({ enabled: true }),
        );

        const dup = make({ transitionCount: 1 });
        dup.prisma.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
          where.action === "STRIPE_CHECKOUT_APPLIED" ? { id: "a1" } : null,
        );
        await (dup.svc as any).onCheckoutCompleted(withId("cs_done"));
        expect(dup.planTransition.invalidateCaches).not.toHaveBeenCalled();

        const failed = make({ transitionCount: 1 });
        failed.planTransition.onPlanChange.mockRejectedValue(new Error("snapshot failed"));
        await expect((failed.svc as any).onCheckoutCompleted(withId("cs_bad"))).rejects.toThrow();
        expect(failed.planTransition.invalidateCaches).not.toHaveBeenCalled();
      });

      it("a successful checkout records the session as applied, in the SAME transaction as the write", async () => {
        const { svc, tx } = make({ transitionCount: 1 });
        await (svc as any).onCheckoutCompleted(withId("cs_new"));
        expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
          tenantId: "t1",
          action: "STRIPE_CHECKOUT_APPLIED",
          entityId: "cs_new",
          meta: { toPlanKey: "GROWTH" },
        });
      });

      it("MAJOR 2: a checkout created BEFORE a later downgrade never reverses it — ids/period land, the plan is left alone, an audit row says so", async () => {
        const { svc, prisma, planTransition } = make({ transitionCount: 1 });
        prisma.tenantFeatureConfigSnapshot.findFirst.mockResolvedValue({ id: "snap-newer" });

        await (svc as any).onCheckoutCompleted(withId("cs_old", { created: 1_700_000_000 }));

        expect(prisma.tenantFeatureConfigSnapshot.findFirst.mock.calls[0][0].where).toMatchObject({
          tenantId: "t1",
          reason: "DOWNGRADE",
          takenAt: { gt: new Date(1_700_000_000 * 1000) },
        });
        expect(planTransition.onPlanChange).not.toHaveBeenCalled();
        const update = prisma.tenantSubscription.upsert.mock.calls[0][0].update;
        expect(update).not.toHaveProperty("planKey");
        expect(update).toMatchObject({ stripeSubId: "sub_1" });
        expect(prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
          action: "STRIPE_CHECKOUT_PLAN_SKIPPED_STALE",
          meta: { requestedPlanKey: "GROWTH" },
        });
      });

      it("P0: settling a session that ALREADY linked itself never re-judges the plan: no stale query, no false 'plan not changed' email, no plan re-write", async () => {
        const { svc, prisma, planTransition } = make({ transitionCount: 1 });
        // an unresolvable price is now alerted (go-live M3): this test is about something else
        jest
          .spyOn(svc, "syncStripeSubscriptionPrice")
          .mockResolvedValue({ synced: true, unchanged: true });
        prisma.tenantSubscription.findUnique.mockResolvedValue({
          tenantId: "t1",
          planKey: "GROWTH",
          basePriceSnapshot: 349,
          discount: 0,
          stripeCustomerId: "cus_1",
          stripeSubId: "sub_1", // THIS session's own subscription, linked by its unpaid completion
        });
        // that unpaid delivery's own downgrade snapshot is "newer than the session was created"
        prisma.tenantFeatureConfigSnapshot.findFirst.mockResolvedValue({ id: "snap-own" });

        await (svc as any).onCheckoutCompleted(withId("cs_ach", { created: 1_700_000_000 }));

        expect(prisma.tenantFeatureConfigSnapshot.findFirst).not.toHaveBeenCalled();
        expect(planTransition.onPlanChange).not.toHaveBeenCalled();
        expect(
          (svc as any).billingNotification.notifyCheckoutPlanNotApplied,
        ).not.toHaveBeenCalled();
        const update = prisma.tenantSubscription.upsert.mock.calls[0][0].update;
        expect(update).not.toHaveProperty("planKey");
        expect(prisma.auditLog.create).not.toHaveBeenCalled(); // no STALE row
      });

      it("MAJOR 4: an unknown tenant is REFUSED (nothing written), not warned-and-upserted", async () => {
        const { svc, prisma, tx, planTransition } = make({ transitionCount: 1 });
        prisma.tenant.findUnique.mockResolvedValue(null);

        await (svc as any).onCheckoutCompleted(withId());

        expect(planTransition.onPlanChange).not.toHaveBeenCalled();
        expect(prisma.tenantSubscription.upsert).not.toHaveBeenCalled();
        // Stripe gets a 200, so the refusal must leave a trail (tenantId null: the claim is unproven).
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
          tenantId: null,
          action: "STRIPE_CHECKOUT_REFUSED",
          entityId: "cs_1",
          meta: { reason: "unknown_tenant" },
        });
      });

      it("a FIRST refusal takes the session lock, looks up by (entityType, entityId, action) only, and writes exactly one row", async () => {
        const { svc, prisma, tx } = make({ transitionCount: 1 });
        prisma.tenant.findUnique.mockResolvedValue(null);
        const order: string[] = [];
        tx.$executeRaw.mockImplementation(async () => order.push("lock"));
        tx.auditLog.findFirst.mockImplementation(async () => {
          order.push("lookup");
          return null;
        });
        tx.auditLog.create.mockImplementation(async () => order.push("create"));

        await (svc as any).onCheckoutCompleted(withId("cs_first"));

        expect(order).toEqual(["lock", "lookup", "create"]);
        expect(prisma.$transaction.mock.calls[0][1]).toEqual({ timeout: 6_000, maxWait: 2_000 });
        // The tenant id is payload, never key (it differs between deliveries), and the key names
        // all three columns — dropping any one silently widens the lookup.
        expect(tx.auditLog.findFirst.mock.calls[0][0].where).toEqual({
          entityType: "stripe_checkout_session",
          entityId: "cs_first",
          action: "STRIPE_CHECKOUT_REFUSED",
        });
      });

      it("a redelivered refusal does not stack a second audit row", async () => {
        const { svc, prisma, tx } = make({ transitionCount: 1 });
        prisma.tenant.findUnique.mockResolvedValue(null);
        tx.auditLog.findFirst.mockResolvedValue({ id: "a-refused" });

        await (svc as any).onCheckoutCompleted(withId("cs_refused"));

        expect(tx.auditLog.findFirst).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create).not.toHaveBeenCalled();
      });

      it("two CONCURRENT deliveries of one refused session, and one whose tenant resolved differently, leave exactly ONE row", async () => {
        const store: any[] = [];
        let held: Promise<void> | null = null;
        const mk = (tenantFound: boolean) => {
          const m = make({ transitionCount: 1 });
          if (!tenantFound) m.prisma.tenant.findUnique.mockResolvedValue(null);
          else
            m.prisma.tenantSubscription.findUnique.mockResolvedValue({
              tenantId: "t1",
              planKey: "BUSINESS",
              basePriceSnapshot: 349,
              discount: 0,
              stripeCustomerId: "cus_REAL",
            });
          let release: () => void = () => undefined;
          // An advisory xact lock: whoever asks while it is held waits; it is dropped at tx end.
          m.tx.$executeRaw.mockImplementation(async () => {
            while (held) await held;
            held = new Promise<void>((r) => (release = r));
            return 0;
          });
          m.tx.auditLog.findFirst.mockImplementation(async ({ where }: any) => {
            // The READ happens at arrival, the result is delivered later (a real timer): with the
            // lock the other deliveries are still blocked in $executeRaw and read only after the
            // winner committed; without it all three read the empty store before anyone writes.
            // (Delaying the read instead would not race: Node drains microtasks between timers.)
            // Matches on EVERY key it is given, so a tenant-keyed lookup misses across deliveries.
            const found =
              store.find((row) => Object.entries(where).every(([k, v]) => row[k] === v)) ?? null;
            await new Promise((r) => setTimeout(r, 15));
            return found;
          });
          m.tx.auditLog.create.mockImplementation(async ({ data }: any) => void store.push(data));
          const realTx = m.prisma.$transaction.getMockImplementation();
          m.prisma.$transaction.mockImplementation(async (fn: any, o: any) => {
            try {
              return await realTx!(fn, o);
            } finally {
              const r = release;
              held = null;
              r();
            }
          });
          return m;
        };
        const a = mk(false);
        const b = mk(false);
        const c = mk(true); // same session, but this delivery finds the tenant (customer mismatch)
        await Promise.all([
          (a.svc as any).onCheckoutCompleted(withId("cs_race")),
          (b.svc as any).onCheckoutCompleted(withId("cs_race")),
          (c.svc as any).onCheckoutCompleted(withId("cs_race")),
        ]);

        expect(store.filter((r) => r.entityId === "cs_race")).toHaveLength(1);
      });

      it("MAJOR 4: a session whose customer is not the tenant's stored Stripe customer is REFUSED", async () => {
        const { svc, prisma, tx, planTransition } = make({
          transitionCount: 1,
          sub: {
            tenantId: "t1",
            planKey: "BUSINESS",
            basePriceSnapshot: 349,
            discount: 0,
            stripeCustomerId: "cus_REAL",
          },
        });

        await (svc as any).onCheckoutCompleted(withId()); // session.customer = cus_1

        expect(planTransition.onPlanChange).not.toHaveBeenCalled();
        expect(prisma.tenantSubscription.upsert).not.toHaveBeenCalled();
        expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
          tenantId: "t1",
          action: "STRIPE_CHECKOUT_REFUSED",
          meta: { reason: "customer_mismatch" },
        });
      });

      it("a stale checkout's CREATE branch keeps a valid enum currentPlan (a plan KEY must never reach the enum column)", async () => {
        const { svc, prisma } = make({ transitionCount: 1 });
        prisma.tenantFeatureConfigSnapshot.findFirst.mockResolvedValue({ id: "snap-newer" });

        await (svc as any).onCheckoutCompleted(withId("cs_stale2", { created: 1_700_000_000 }));

        const create = prisma.tenantSubscription.upsert.mock.calls[0][0].create;
        expect(create.planKey).toBeNull(); // the plan change is skipped ...
        expect(create.currentPlan).toBe("TEAM"); // ... but currentPlan is planKeyToEnum("GROWTH"), not "GROWTH"
      });

      it("MAJOR 3: a hook failure on a PAID checkout leaves an alarm audit row and still fails the handler (Stripe retries)", async () => {
        const { svc, prisma, planTransition } = make({ transitionCount: 1 });
        planTransition.onPlanChange.mockRejectedValueOnce(new Error("snapshot insert failed"));

        await expect((svc as any).onCheckoutCompleted(withId("cs_paid"))).rejects.toThrow(
          "snapshot insert failed",
        );

        expect(prisma.auditLog.create.mock.calls[0][0].data).toMatchObject({
          action: "STRIPE_CHECKOUT_HOOK_FAILED",
          entityId: "cs_paid",
        });
      });

      it("MUST-FIX: a concurrent redelivery serialises on a per-session advisory lock and, seeing the winner's committed row INSIDE the tx, does nothing", async () => {
        const { svc, tx, prisma, planTransition, events } = make({ transitionCount: 1 });
        tx.auditLog.findFirst.mockResolvedValue({ id: "won-by-the-other-delivery" });

        await (svc as any).onCheckoutCompleted(withId("cs_race"));

        const lockSql = (tx.$executeRaw as jest.Mock).mock.calls[0][0].join("");
        expect(lockSql).toContain("pg_advisory_xact_lock");
        expect((tx.$executeRaw as jest.Mock).mock.calls[0]).toContain("cs_race");
        expect(planTransition.onPlanChange).not.toHaveBeenCalled();
        expect(tx.tenantSubscription.updateMany).not.toHaveBeenCalled();
        expect(prisma.tenantSubscription.upsert).not.toHaveBeenCalled();
        expect(emitted(events)).toEqual([]);
      });

      // #2560 / SA-508: a conflict is now retried in-process (retryOnTxConflict); one that PERSISTS
      // past the budget still rethrows (Stripe redelivers) WITHOUT the HOOK_FAILED alarm row.
      it("MUST-FIX: a deadlock/serialization failure is a retryable race — it rethrows WITHOUT the HOOK_FAILED alarm row", async () => {
        const { svc, prisma, planTransition } = make({ transitionCount: 1 });
        planTransition.onPlanChange.mockRejectedValue(
          Object.assign(new Error("Transaction failed due to a write conflict or a deadlock"), {
            code: "P2034",
          }),
        );

        await expect((svc as any).onCheckoutCompleted(withId("cs_dl"))).rejects.toThrow(/deadlock/);

        expect(prisma.auditLog.create).not.toHaveBeenCalled();
      });

      // #2560 / SA-508: the house lock order inside the snapshot-on checkout tx — the per-session
      // advisory lock, the hook, THEN the Tenant row lock, then the subscription writes + AuditLog.
      it("#2560: advisory lock → hook → Tenant lock → CAS → subscription write → AuditLog", async () => {
        const { svc, tx, planTransition } = make({ transitionCount: 1 });
        const order: string[] = [];
        tx.$executeRaw.mockImplementation(async () => {
          order.push("advisory");
          return 0;
        });
        planTransition.onPlanChange.mockImplementation(async () => {
          order.push("hook");
          return { action: "none" };
        });
        tx.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
          if (/FROM "Tenant" WHERE id = \? FOR UPDATE/.test(Array.from(strings).join("?")))
            order.push("tenant-lock");
          return [];
        });
        // #2581: the compare-and-set on an existing row is a subscription write too — after the lock.
        tx.tenantSubscription.updateMany.mockImplementation(async () => {
          order.push("cas");
          return { count: 1 };
        });
        const realUpsert = tx.tenantSubscription.upsert.getMockImplementation()!;
        tx.tenantSubscription.upsert.mockImplementation(async (a: any) => {
          order.push("sub-write");
          return realUpsert(a);
        });
        tx.auditLog.create.mockImplementation(async () => {
          order.push("audit");
          return {};
        });

        await (svc as any).onCheckoutCompleted(withId("cs_order"));

        // The checkout tx ends at "audit". The reinstatement that follows it (transitionAndEmit -> the one path to
        // ACTIVE, SA-733r2 N5) also clears the dunning clock on the subscription row, which this mock records as one
        // more "cas" AFTER the checkout tx - it is not part of the order this test pins.
        expect(order.slice(0, 6)).toEqual([
          "advisory",
          "hook",
          "tenant-lock",
          "cas",
          "sub-write",
          "audit",
        ]);
      });

      it("#2560: a single 40P01 on the checkout tx is retried and the checkout applies once, no alarm row", async () => {
        const { svc, prisma, planTransition } = make({ transitionCount: 1 });
        planTransition.onPlanChange.mockRejectedValueOnce(
          Object.assign(new Error("deadlock detected"), { code: "40P01" }),
        );

        await (svc as any).onCheckoutCompleted(withId("cs_retry"));

        expect(planTransition.onPlanChange).toHaveBeenCalledTimes(2);
        expect(prisma.tenantSubscription.upsert).toHaveBeenCalledTimes(1);
        expect(
          prisma.auditLog.create.mock.calls.filter(
            (c: any[]) => c[0]?.data?.action === "STRIPE_CHECKOUT_HOOK_FAILED",
          ),
        ).toHaveLength(0);
      });

      it("MUST-FIX: the alarm audit row carries the error NAME and code only — never the raw message", async () => {
        const { svc, prisma, planTransition } = make({ transitionCount: 1 });
        planTransition.onPlanChange.mockRejectedValueOnce(
          Object.assign(new Error('insert into "X" values (secret-row-fragment)'), {
            code: "P2002",
          }),
        );

        await expect((svc as any).onCheckoutCompleted(withId("cs_pii"))).rejects.toThrow();

        const meta = prisma.auditLog.create.mock.calls[0][0].data.meta;
        expect(meta).toMatchObject({ toPlanKey: "GROWTH", code: "P2002" });
        expect(JSON.stringify(meta)).not.toContain("secret-row-fragment");
      });

      it("MUST-FIX: a stale checkout (newer downgrade) raises the tenant notification — money taken, plan unchanged — and stores no plan on create", async () => {
        const { svc, prisma, planTransition } = make({ transitionCount: 1 });
        prisma.tenantFeatureConfigSnapshot.findFirst.mockResolvedValue({ id: "snap-newer" });

        await (svc as any).onCheckoutCompleted(withId("cs_stale", { created: 1_700_000_000 }));

        expect(planTransition.onPlanChange).not.toHaveBeenCalled();
        expect((svc as any).billingNotification.notifyCheckoutPlanNotApplied).toHaveBeenCalledWith(
          "t1",
          "GROWTH",
          "cs_stale",
        );
        const create = prisma.tenantSubscription.upsert.mock.calls[0][0].create;
        expect(create.planKey).toBeNull(); // the create branch honours the skipped plan too
      });

      it("W-2917: the message applied this session a moment ago, so the snapshot is its own: no 'plan not changed' mail, no stale row", async () => {
        const { svc, prisma } = make({ transitionCount: 1 });
        const audits = prisma.auditLog.findFirst.getMockImplementation();
        let committed = false; // the message's transaction, between the two reads of this run
        prisma.tenantFeatureConfigSnapshot.findFirst.mockImplementation(async () => {
          committed = true;
          return { id: "snap-of-the-message" };
        });
        prisma.auditLog.findFirst.mockImplementation(async (args: any) =>
          args.where.action === "STRIPE_CHECKOUT_APPLIED" && committed
            ? { id: "a1" }
            : (audits?.(args) ?? null),
        );

        await (svc as any).onCheckoutCompleted(withId("cs_twin", { created: 1_700_000_000 }));

        expect(
          (svc as any).billingNotification.notifyCheckoutPlanNotApplied,
        ).not.toHaveBeenCalled();
        expect(prisma.auditLog.create.mock.calls.map((c: any[]) => c[0].data.action)).not.toContain(
          "STRIPE_CHECKOUT_PLAN_SKIPPED_STALE",
        );
      });

      it("MUST-FIX: a legacy session with NO planKey is guarded too (flag on): unknown tenant / foreign customer refused", async () => {
        const noPlan = {
          metadata: { tenantId: "t1" },
          subscription: "sub_1",
          customer: "cus_1",
          payment_status: "paid", // P0 hotfix: only a settled session activates
          id: "cs_np",
        };

        const unknown = make({ transitionCount: 1 });
        unknown.prisma.tenant.findUnique.mockResolvedValue(null);
        await (unknown.svc as any).onCheckoutCompleted(noPlan);
        expect(unknown.prisma.tenantSubscription.upsert).not.toHaveBeenCalled();

        const foreign = make({
          transitionCount: 1,
          sub: { tenantId: "t1", planKey: null, discount: 0, stripeCustomerId: "cus_REAL" },
        });
        await (foreign.svc as any).onCheckoutCompleted(noPlan);
        expect(foreign.prisma.tenantSubscription.upsert).not.toHaveBeenCalled();
      });

      it("prepare() gets the transition it will be judged with (from/to/pin)", async () => {
        const { svc, planTransition } = make({ transitionCount: 1 });
        await (svc as any).onCheckoutCompleted(withId());
        expect(planTransition.prepare.mock.calls[0][0]).toMatchObject({
          tenantId: "t1",
          fromPlanKey: normalizePlanKey("BUSINESS"),
          toPlanKey: "GROWTH",
          toPlanVersionId: "v1",
        });
      });

      it("flag OFF: none of the flag-ON guards read anything — no snapshot lookup, no tenant read but the APPLIED row's own; the only audit reads are the sticky duplicate decision and the session's APPLIED marker (both read for every flag state, S2)", async () => {
        const { svc, prisma, tx, planTransition } = make({ transitionCount: 1 });
        // an unresolvable price is now alerted (go-live M3): this test is about something else
        jest
          .spyOn(svc, "syncStripeSubscriptionPrice")
          .mockResolvedValue({ synced: true, unchanged: true });
        planTransition.isEnabled.mockResolvedValue(false);

        await (svc as any).onCheckoutCompleted(withId("cs_off", { created: 1 }));

        // X1 + S2: the only audit lookups are the session's sticky DUPLICATE decision and its APPLIED marker (a
        // session that was already applied is never judged a duplicate), read for every flag state
        expect(
          prisma.auditLog.findFirst.mock.calls.every((c: any[]) =>
            ["STRIPE_CHECKOUT_DUPLICATE", "STRIPE_CHECKOUT_APPLIED"].includes(c[0].where.action),
          ),
        ).toBe(true);
        expect(prisma.tenantFeatureConfigSnapshot.findFirst).not.toHaveBeenCalled();
        // W-2917: the one tenant read is the APPLIED row's own `from`, not a guard's
        expect(prisma.tenant.findUnique.mock.calls).toEqual([
          [{ where: { id: "t1" }, select: { status: true, readOnlyReason: true } }],
        ]);
        // no CAS, no tx write (the reinstatement's dunning clear is the one subscription updateMany, SA-733r2 N5)
        expect(
          tx.tenantSubscription.updateMany.mock.calls.filter(
            (c: any[]) => !("pausedAt" in c[0].data),
          ),
        ).toEqual([]);
        // B1157: the plain apply tx writes the APPLIED marker (and nothing else) — every apply path does
        expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
        expect(tx.auditLog.create.mock.calls[0][0].data).toMatchObject({
          action: "STRIPE_CHECKOUT_APPLIED",
          entityId: "cs_off",
        });
        expect(prisma.tenantSubscription.upsert).toHaveBeenCalledTimes(1);
      });
    });

    it("a failing hook (a downgrade whose snapshot cannot be written) aborts the checkout handler (Stripe redelivers): no subscription write, no MRR event", async () => {
      const { svc, prisma, events, planTransition } = make({ transitionCount: 1 });
      planTransition.onPlanChange.mockRejectedValueOnce(new Error("snapshot failed"));

      await expect((svc as any).onCheckoutCompleted(session("GROWTH"))).rejects.toThrow(
        "snapshot failed",
      );

      expect(prisma.tenantSubscription.upsert).not.toHaveBeenCalled();
      expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
    });
  });
});

// B216 (owner ruling 2026-09-14): REVERSED from "a reinstatement disarms". Paying an invoice
// settles a debt; it is not a statement about which plan the tenant wants. The old behaviour
// silently revoked a downgrade only the tenant had scheduled, with no event and no audit line,
// leaving them on the plan they had asked to leave. It was justified by the schedule otherwise
// firing "the first night after reactivation" — but firing IS the tenant's stated intent.
describe("B216 — a Stripe reinstatement LEAVES a downgrade scheduled before the lapse armed", () => {
  // A subscription that lapsed with a downgrade armed (scheduled while ACTIVE, then the tenant dropped out).
  const armedSub = (over: Record<string, unknown> = {}) => ({
    tenantId: "t1",
    planKey: "BUSINESS",
    basePriceSnapshot: 349,
    discount: 0,
    stripeSubId: "sub_1",
    stripeCustomerId: "cus_1",
    downgradeToPlanKey: "STARTER",
    downgradeEffectiveAt: new Date("2026-08-01T00:00:00.000Z"),
    retainedUserIds: ["u-keep"],
    tenant: { status: "SUSPENDED", readOnlyReason: null }, // F4: a lapsed payer is what a payment reinstates
    ...over,
  });
  // The tenantSubscription.update call that touches the downgrade schedule, if any.
  const disarmCall = (prisma: any) =>
    prisma.tenantSubscription.update.mock.calls.find(
      (c: any[]) => c[0]?.data && "downgradeToPlanKey" in c[0].data,
    );
  // The meta the SUBSCRIPTION_RESUMED ledger event carries: events.emit(tenantId, type, payload,
  // { amountDelta, tx }) — payload is arg 2.
  const resumedMeta = (events: any) =>
    events.emit.mock.calls.find((c: any[]) => c[1] === BILLING_EVENTS.SUBSCRIPTION_RESUMED)?.[2];
  const checkoutSession = {
    metadata: { tenantId: "t1" },
    subscription: "sub_1",
    customer: "cus_1",
    payment_status: "paid", // P0 hotfix: only a settled session activates
  };

  it("REG-B216 onPaymentSucceeded reinstatement (CAS won) leaves the armed downgrade ALONE and names it on the resume event", async () => {
    const { svc, prisma, events } = make({ sub: armedSub(), transitionCount: 1 });
    await (svc as any).onPaymentSucceeded(OWN_INVOICE);
    // RED before the ruling: this wrote {downgradeToPlanKey: null, ...}.
    expect(disarmCall(prisma)).toBeUndefined();
    expect(resumedMeta(events)).toMatchObject({
      reason: "payment_succeeded",
      downgradeLeftArmed: "STARTER",
      downgradeEffectiveAt: "2026-08-01T00:00:00.000Z",
    });
  });

  it("REG-B216 onCheckoutCompleted reinstatement (CAS won) leaves the armed downgrade ALONE and names it on the resume event", async () => {
    const { svc, prisma, events } = make({ sub: armedSub(), transitionCount: 1 });
    await (svc as any).onCheckoutCompleted(checkoutSession);
    expect(disarmCall(prisma)).toBeUndefined();
    expect(resumedMeta(events)).toMatchObject({
      reason: "checkout_completed",
      downgradeLeftArmed: "STARTER",
      downgradeEffectiveAt: "2026-08-01T00:00:00.000Z",
    });
  });

  it("REG-B216 a reinstatement with a live Stripe sub writes ONLY the period update — no schedule write at all", async () => {
    const { svc, prisma } = make({ sub: armedSub({ stripeSubId: "sub_1" }), transitionCount: 1 });
    await (svc as any).onPaymentSucceeded(OWN_INVOICE);
    expect(
      prisma.tenantSubscription.update.mock.calls.map((c: any[]) => Object.keys(c[0].data).sort()),
    ).toEqual([["periodEnd", "periodStart"]]);
  });

  it("REG-B216 a reinstatement with NOTHING armed carries neither schedule key", async () => {
    const { svc, events } = make({
      sub: armedSub({ downgradeToPlanKey: null, downgradeEffectiveAt: null }),
      transitionCount: 1,
    });
    await (svc as any).onPaymentSucceeded(OWN_INVOICE);
    const meta = resumedMeta(events);
    expect(meta).not.toHaveProperty("downgradeLeftArmed");
    expect(meta).not.toHaveProperty("downgradeEffectiveAt");
  });

  it("REG-B216 the legacy cohort (planKey null → emitPayingDelta short-circuits, no event) still never disarms", async () => {
    // The cohort most likely to be here is exactly the one the ledger cannot record, because
    // emitPayingDelta emits nothing without a planKey — the service logs it instead. What must
    // hold either way is that the tenant's schedule survives.
    const { svc, prisma, events } = make({
      sub: armedSub({ planKey: null, basePriceSnapshot: null }),
      transitionCount: 1,
    });
    await (svc as any).onPaymentSucceeded(OWN_INVOICE);
    expect(emitted(events)).not.toContain(BILLING_EVENTS.SUBSCRIPTION_RESUMED);
    expect(disarmCall(prisma)).toBeUndefined();
  });

  it("pin B216: an ordinary renewal (CAS count 0) leaves a scheduled downgrade armed", async () => {
    const { svc, prisma } = make({ sub: armedSub({ stripeSubId: "sub_1" }), transitionCount: 0 });
    await (svc as any).onPaymentSucceeded(OWN_INVOICE);
    expect(disarmCall(prisma)).toBeUndefined();
  });

  it("pin B216: a checkout that loses the CAS (tenant already ACTIVE) leaves a scheduled downgrade armed", async () => {
    const { svc, prisma } = make({ sub: armedSub(), transitionCount: 0 });
    await (svc as any).onCheckoutCompleted(checkoutSession);
    expect(disarmCall(prisma)).toBeUndefined();
  });

  it("pin B216: a reinstatement emits SUBSCRIPTION_RESUMED exactly once (no resume() double emit)", async () => {
    const { svc, events } = make({ sub: armedSub(), transitionCount: 1 });
    await (svc as any).onPaymentSucceeded(OWN_INVOICE);
    expect(
      emitted(events).filter((t: string) => t === BILLING_EVENTS.SUBSCRIPTION_RESUMED),
    ).toHaveLength(1);
  });

  // SA-934 §3: the cron's canceled arm is cancelFromStripe, which disarms like the webhook it backstops: a
  // CANCELLED tenant's downgrade is superseded (left armed, the 02:00 sweep would re-price a churned tenant).
  it("pin B216: the canceled-subscription backstop disarms a scheduled downgrade, like the webhook", async () => {
    const { svc, prisma, tx } = make({
      sub: armedSub({ stripeSubId: "sub_1" }),
      stripeStatus: "canceled",
      transitionCount: 1,
    });
    await svc.reconcileCanceledSubscriptions();
    expect(tx.tenant.updateMany).toHaveBeenCalled(); // the cancel CAS really ran
    expect(disarmCall(prisma)).toBeDefined();
  });
});

/**
 * BillingService.syncStripeSubscriptionPrice (Platform billing — catalog-driven Stripe
 * prices batch, WP2). Fans a resolved catalog/override price out to a tenant's LIVE
 * Stripe subscription. The owner-decided semantics are `proration_behavior: "none"` —
 * next-billing-cycle only, NEVER an immediate prorated charge/credit — and a tenant with
 * no live Stripe subscription (or one Stripe no longer reports active) is a clean no-op,
 * not an error.
 *
 * Uses Test.createTestingModule (resolving providers by type, not position, so this
 * test doesn't depend on the constructor's exact parameter order).
 */
describe("BillingService.syncStripeSubscriptionPrice", () => {
  let service: BillingService;
  let prisma: {
    tenant: { findUnique: jest.Mock };
    tenantSubscription: { findUnique: jest.Mock; update: jest.Mock; updateMany: jest.Mock };
    tenantAddon: { findMany: jest.Mock };
    // SA-1332: the push reads the link-pending marker (none by default: every case here is an applied subscription)
    auditLog: { findFirst: jest.Mock };
    $transaction: jest.Mock;
    $queryRaw: jest.Mock;
  };
  let stripe: { getSubscription: jest.Mock; updateSubscription: jest.Mock; isConfigured: boolean };
  let pricing: {
    checkoutPriceData: jest.Mock;
    scheduledPrice: jest.Mock;
    resolveTenantPricing: jest.Mock;
  };
  let events: { emit: jest.Mock };

  beforeEach(async () => {
    prisma = {
      // W-1464: the live-payments wall reads the business class (PRODUCTION unless a case says otherwise).
      tenant: { findUnique: jest.fn().mockResolvedValue({ class: "PRODUCTION" }) },
      tenantSubscription: {
        findUnique: jest.fn(),
        update: jest.fn().mockResolvedValue({}),
        // #2509: reconcilePriceLedger's compare-and-set write (1 = the row still held what it read).
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      $transaction: jest.fn(async (fn: any) => fn(prisma)),
      // SA-485b (ii): the reconcile's Tenant row lock.
      $queryRaw: jest.fn().mockResolvedValue([]),
      // #2440: the tenant's add-on subscription items (none by default).
      tenantAddon: { findMany: jest.fn().mockResolvedValue([]) },
      auditLog: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    stripe = {
      getSubscription: jest.fn(),
      updateSubscription: jest.fn().mockResolvedValue({}),
      isConfigured: true,
    };
    pricing = {
      checkoutPriceData: jest.fn(),
      // The sync resolves the price up front (for the MRR ledger reconciliation) and
      // again as price_data for Stripe.
      scheduledPrice: jest.fn(async () => null),
      resolveTenantPricing: jest.fn().mockResolvedValue({
        planKey: "GROWTH",
        planName: "Growth",
        monthly: 150,
        annual: 1500,
        source: "override",
        currency: "usd",
      }),
    };
    events = { emit: jest.fn().mockResolvedValue({}) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        BillingService,
        { provide: PlanCatalogService, useValue: {} }, // required since SA-1547 PR-5 (plan picks)
        { provide: PrismaService, useValue: prisma },
        { provide: StripeService, useValue: stripe },
        { provide: EmailService, useValue: { send: jest.fn() } },
        { provide: TenantStatusGuard, useValue: { invalidate: jest.fn() } },
        { provide: BillingEventService, useValue: events },
        { provide: PlatformPricingService, useValue: pricing },
        {
          provide: BillingNotificationService,
          useValue: { notifyCancelled: jest.fn(), notifySuspended: jest.fn() },
        },
        {
          provide: PlanTransitionConfigService,
          useValue: { prepare: jest.fn(), onPlanChange: jest.fn() },
        },
        { provide: SubscriptionMutationService, useValue: mutationsStub() },
      ],
    }).compile();

    service = module.get<BillingService>(BillingService);
  });

  it("is a no-op ({ synced: false, reason: 'no_active_stripe_subscription' }) when the tenant has no stripeSubId", async () => {
    prisma.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: "t1",
      stripeSubId: null,
      billingInterval: null,
    });

    const result = await service.syncStripeSubscriptionPrice("t1");

    expect(result).toEqual({ synced: false, reason: "no_active_stripe_subscription" });
    expect(stripe.getSubscription).not.toHaveBeenCalled();
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("is a no-op ({ synced: false }) when Stripe no longer reports the subscription active", async () => {
    prisma.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: "t1",
      stripeSubId: "sub_1",
      billingInterval: "month",
    });
    stripe.getSubscription.mockResolvedValue({
      status: "canceled",
      items: {
        data: [{ id: "si_1", price: { recurring: { interval: "month" }, product: "prod_1" } }],
      },
    });

    const result = await service.syncStripeSubscriptionPrice("t1");

    expect(result.synced).toBe(false);
    expect(result.reason).toBe("subscription_not_active_canceled");
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("syncs an active subscription with proration_behavior: 'none' — NEVER an immediate proration/credit", async () => {
    prisma.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: "t1",
      stripeSubId: "sub_1",
      billingInterval: "month",
    });
    stripe.getSubscription.mockResolvedValue({
      status: "active",
      items: {
        data: [{ id: "si_1", price: { recurring: { interval: "month" }, product: "prod_1" } }],
      },
    });
    pricing.checkoutPriceData.mockResolvedValue({
      currency: "usd",
      product: "rf_plan_growth",
      unit_amount: 15000,
      recurring: { interval: "month" },
    });

    const result = await service.syncStripeSubscriptionPrice("t1");

    expect(result.synced).toBe(true);
    expect(pricing.checkoutPriceData).toHaveBeenCalledWith("t1", "month");
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
    const [subId, params] = stripe.updateSubscription.mock.calls[0];
    expect(subId).toBe("sub_1");
    expect(params.proration_behavior).toBe("none");
    expect(params.items).toEqual([
      expect.objectContaining({ id: "si_1", price_data: expect.any(Object) }),
    ]);
    // Owner decision: next-billing-cycle only. "create_prorations" would charge/credit
    // the tenant immediately mid-period — must never be sent.
    expect(params.proration_behavior).not.toBe("create_prorations");
  });

  it("is a no-op ({ synced: false, reason: 'price_unresolvable' }) when no price resolves, instead of throwing", async () => {
    pricing.resolveTenantPricing.mockRejectedValue(
      new BadRequestException("No price is resolvable"),
    );

    const result = await service.syncStripeSubscriptionPrice("t1");

    // Fan-outs call this per tenant; an unpriceable ENTERPRISE tenant must not abort
    // (or 400) the caller — it reports itself as unsynced.
    expect(result).toEqual({ synced: false, reason: "price_unresolvable" });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  // SA-733 D8 / M7: the push takes an explicit proration mode, carries a deterministic idempotency key, never
  // skips a live past_due / unpaid subscription, and survives a lost response.
  describe("SA-733 D8/M7 — effective mode, idempotency key, live statuses", () => {
    const liveSub = (status: string, priceId = "price_old") => ({
      status,
      items: {
        data: [
          {
            id: "si_1",
            price: {
              id: priceId,
              unit_amount: 10000,
              recurring: { interval: "month" },
              product: "prod_1",
            },
          },
        ],
      },
    });
    const arrange = (status = "active") => {
      prisma.tenantSubscription.findUnique.mockResolvedValue({
        tenantId: "t1",
        stripeSubId: "sub_1",
        billingInterval: "month",
        planKey: "GROWTH",
        basePriceSnapshot: 150,
        tenant: { status: "ACTIVE", deletedAt: null, class: "PRODUCTION" },
      });
      stripe.getSubscription.mockResolvedValue(liveSub(status));
      pricing.checkoutPriceData.mockResolvedValue({
        currency: "usd",
        product: "rf_plan_growth",
        unit_amount: 15000,
        recurring: { interval: "month" },
      });
    };

    it("now_prorated sends create_prorations; next_cycle and the default send none", async () => {
      arrange();
      await service.syncStripeSubscriptionPrice("t1", { effective: "now_prorated" });
      await service.syncStripeSubscriptionPrice("t1", { effective: "next_cycle" });
      await service.syncStripeSubscriptionPrice("t1");
      const modes = stripe.updateSubscription.mock.calls.map((c) => c[1].proration_behavior);
      expect(modes).toEqual(["create_prorations", "none", "none"]);
    });

    it("a proposed override prices the push (checkoutPriceData gets it); no proposal leaves the call as before", async () => {
      arrange();
      const proposed = { monthly: 150, annual: null, planKey: null };
      await service.syncStripeSubscriptionPrice("t1", { proposed });
      expect(pricing.checkoutPriceData).toHaveBeenLastCalledWith("t1", "month", proposed);
      await service.syncStripeSubscriptionPrice("t1");
      expect(pricing.checkoutPriceData).toHaveBeenLastCalledWith("t1", "month");
    });

    it("every Stripe update carries an idempotency key: tenant, price-override, cents, effective, row version, item price", async () => {
      arrange();
      const version = new Date("2026-10-01T12:00:00.000Z");
      await service.syncStripeSubscriptionPrice("t1", { effective: "now_prorated", version });
      const [, , options] = stripe.updateSubscription.mock.calls[0];
      // L3: ... plus a per-ATTEMPT nonce (Stripe replays a cached 5xx for 24 h under a repeated key).
      expect(options.idempotencyKey).toMatch(
        new RegExp(
          `^t1:price-override:15000:create_prorations:v${version.getTime()}:price_old:[0-9a-f-]{36}$`,
        ),
      );
    });

    it("L4: the structured push line (tenant, key, prior/new cents, proration) is logged BEFORE the Stripe write", async () => {
      arrange();
      const log = jest.spyOn(Logger.prototype, "log").mockImplementation(() => undefined);
      await service.syncStripeSubscriptionPrice("t1", { effective: "now_prorated" });
      const idx = log.mock.calls.findIndex((c) =>
        String(c[0]).startsWith("billing.price_override.push"),
      );
      expect(idx).toBeGreaterThanOrEqual(0);
      const line = String(log.mock.calls[idx][0]);
      const [, , options] = stripe.updateSubscription.mock.calls[0];
      expect(JSON.parse(line.slice(line.indexOf("{")))).toMatchObject({
        tenantId: "t1",
        idempotencyKey: options.idempotencyKey,
        proration: "create_prorations",
      });
      expect(log.mock.invocationCallOrder[idx]).toBeLessThan(
        stripe.updateSubscription.mock.invocationCallOrder[0],
      );
      log.mockRestore();
    });

    describe("SA-733r3 N4 — needsReconcile around the Stripe price write", () => {
      beforeEach(() => {
        (armNeedsReconcile as jest.Mock).mockClear();
        (clearNeedsReconcile as jest.Mock).mockClear();
      });

      it("is armed BEFORE subscriptions.update (key + stripe sub), and cleared once the ledger half has landed", async () => {
        arrange();
        const order: string[] = [];
        (armNeedsReconcile as jest.Mock).mockImplementationOnce(async () => {
          order.push("arm");
          return { owned: true };
        });
        stripe.updateSubscription.mockImplementationOnce(async () => {
          order.push("stripe.update");
          return {};
        });
        (clearNeedsReconcile as jest.Mock).mockImplementationOnce(async () => {
          order.push("clear");
        });

        const result = await service.syncStripeSubscriptionPrice("t1", { effective: "next_cycle" });

        expect(order).toEqual(["arm", "stripe.update", "clear"]);
        const [, armArgs] = (armNeedsReconcile as jest.Mock).mock.calls[0];
        expect(armArgs).toMatchObject({
          tenantId: "t1",
          kind: "price_override",
          stripeSubId: "sub_1",
        });
        expect(armArgs.key).toBe(stripe.updateSubscription.mock.calls[0][2].idempotencyKey);
        expect((clearNeedsReconcile as jest.Mock).mock.calls[0][2]).toEqual(result.reconcile);
      });

      it("a flag that cannot be written sends NOTHING to Stripe and reads as a push failure (the caller refuses)", async () => {
        arrange();
        (armNeedsReconcile as jest.Mock).mockRejectedValueOnce(new Error("db down"));
        const result = await service.pushResolvedPriceToStripe("t1");
        expect(result).toEqual({ synced: false, reason: "reconcile_flag_failed" });
        expect(isPricePushFailure(result)).toBe(true);
        expect(stripe.updateSubscription).not.toHaveBeenCalled();
      });

      it("a Stripe write that failed and was NOT applied lowers the attempt's own flag", async () => {
        arrange();
        stripe.updateSubscription.mockRejectedValue(new Error("socket hang up"));
        await service.pushResolvedPriceToStripe("t1");
        expect(clearNeedsReconcile).toHaveBeenCalledWith(expect.anything(), "t1", { owned: true });
      });

      it("an unchanged price arms nothing (no Stripe write)", async () => {
        arrange();
        pricing.checkoutPriceData.mockResolvedValue({
          currency: "usd",
          product_data: { name: "x" },
          unit_amount: 10000,
          recurring: { interval: "month" },
        });
        await service.pushResolvedPriceToStripe("t1");
        expect(armNeedsReconcile).not.toHaveBeenCalled();
      });
    });

    it("the key differs for a different amount, mode or row version — a later change is never swallowed", async () => {
      arrange();
      const keys: string[] = [];
      const run = async (opts: any, cents = 15000) => {
        pricing.checkoutPriceData.mockResolvedValue({
          currency: "usd",
          product_data: { name: "x" },
          unit_amount: cents,
          recurring: { interval: "month" },
        });
        await service.syncStripeSubscriptionPrice("t1", opts);
        keys.push(stripe.updateSubscription.mock.calls.at(-1)![2].idempotencyKey);
      };
      await run({ version: new Date(1000) });
      await run({ version: new Date(1000) }); // an identical retry: same CHANGE, a fresh attempt nonce
      await run({ version: new Date(2000) });
      await run({ version: new Date(1000), effective: "now_prorated" });
      await run({ version: new Date(1000) }, 16000);
      const change = (k: string) => k.replace(/:[0-9a-f-]{36}$/, "");
      expect(change(keys[0])).toBe(change(keys[1]));
      expect(keys[0]).not.toBe(keys[1]); // L3: never replay a cached 5xx
      expect(new Set(keys.map(change)).size).toBe(4);
    });

    it("the amount sent is whole cents from the shared helper (19.99 dollars -> 1999)", async () => {
      arrange();
      pricing.checkoutPriceData.mockResolvedValue({
        currency: "usd",
        product_data: { name: "x" },
        unit_amount: toCents(19.99),
        recurring: { interval: "month" },
      });
      await service.syncStripeSubscriptionPrice("t1");
      const item = stripe.updateSubscription.mock.calls[0][1].items[0];
      expect(item.price_data.unit_amount).toBe(1999);
    });

    it.each(["past_due", "unpaid"])(
      "M7: a %s subscription is repriced, and takes the change at the NEXT invoice even for now_prorated",
      async (status) => {
        arrange(status);
        const result = await service.syncStripeSubscriptionPrice("t1", {
          effective: "now_prorated",
        });
        expect(result.synced).toBe(true);
        expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
        expect(stripe.updateSubscription.mock.calls[0][1].proration_behavior).toBe("none");
        expect(result.proration).toBe("none");
      },
    );

    it("M7 / lead R2: a trialing subscription is repriced but takes proration none even when now_prorated is asked (no paid period to prorate)", async () => {
      arrange("trialing");
      const result = await service.syncStripeSubscriptionPrice("t1", { effective: "now_prorated" });
      expect(result.synced).toBe(true);
      expect(stripe.updateSubscription.mock.calls[0][1].proration_behavior).toBe("none");
    });

    it.each(["canceled", "incomplete", "incomplete_expired", "paused"])(
      "M7 pin: a %s subscription is not live — nothing is sent to Stripe",
      async (status) => {
        arrange(status);
        const result = await service.syncStripeSubscriptionPrice("t1");
        expect(result).toEqual({ synced: false, reason: `subscription_not_active_${status}` });
        expect(stripe.updateSubscription).not.toHaveBeenCalled();
      },
    );

    it("M7 pin: a manual-pay tenant (no stripeSubId) never reaches Stripe", async () => {
      prisma.tenantSubscription.findUnique.mockResolvedValue({
        tenantId: "t1",
        stripeSubId: null,
        billingInterval: "month",
      });
      const result = await service.syncStripeSubscriptionPrice("t1", { effective: "now_prorated" });
      expect(result).toEqual({ synced: false, reason: "no_active_stripe_subscription" });
      expect(stripe.getSubscription).not.toHaveBeenCalled();
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
    });

    // W-1464 R-282 M2: a price push changes what the subscription charges.
    it.each(["TEST", "DEMO", "INTERNAL", null])(
      "W-1464: class %p is refused with the coded 409 before the flag is armed or Stripe is written",
      async (tenantClass) => {
        arrange();
        prisma.tenant.findUnique.mockResolvedValue({ id: "t1", class: tenantClass });
        (armNeedsReconcile as jest.Mock).mockClear();
        await expect(service.pushResolvedPriceToStripe("t1")).rejects.toMatchObject({
          status: 409,
          response: { code: "LIVE_PAYMENTS_OFF" },
        });
        expect(armNeedsReconcile).not.toHaveBeenCalled();
        expect(stripe.updateSubscription).not.toHaveBeenCalled();
      },
    );

    it("a Stripe update failure is reported as stripe_update_failed (the caller refuses the local write)", async () => {
      arrange();
      stripe.updateSubscription.mockRejectedValue(new Error("stripe down"));
      const result = await service.pushResolvedPriceToStripe("t1");
      expect(result).toEqual({ synced: false, reason: "stripe_update_failed" });
    });

    // Item 3: a lost RESPONSE. Stripe may have applied the update although the call threw.
    it("a thrown update whose item already bills the NEW amount is treated as applied", async () => {
      arrange();
      stripe.updateSubscription.mockRejectedValue(new Error("socket hang up"));
      stripe.getSubscription
        .mockResolvedValueOnce(liveSub("active")) // the read before the update
        .mockResolvedValueOnce({
          status: "active",
          items: {
            data: [
              {
                id: "si_1",
                price: { id: "price_new", unit_amount: 15000, recurring: { interval: "month" } },
              },
            ],
          },
        }); // the re-read after the lost response
      const result = await service.pushResolvedPriceToStripe("t1");
      expect(result).toMatchObject({ synced: true, newAmount: 150 });
    });

    it("a thrown update whose item still bills the OLD amount (or cannot be re-read) stays a failure", async () => {
      arrange();
      stripe.updateSubscription.mockRejectedValue(new Error("socket hang up"));
      expect(await service.pushResolvedPriceToStripe("t1")).toEqual({
        synced: false,
        reason: "stripe_update_failed",
      });
      stripe.getSubscription
        .mockResolvedValueOnce(liveSub("active"))
        .mockRejectedValueOnce(new Error("still down"));
      expect(await service.pushResolvedPriceToStripe("t1")).toEqual({
        synced: false,
        reason: "stripe_update_failed",
      });
    });

    // Item 9: nothing to change.
    it("an item that already bills the target cents is not touched, even for now_prorated", async () => {
      arrange();
      pricing.checkoutPriceData.mockResolvedValue({
        currency: "usd",
        product_data: { name: "x" },
        unit_amount: 10000, // the item already bills 10000
        recurring: { interval: "month" },
      });
      const result = await service.pushResolvedPriceToStripe("t1", { effective: "now_prorated" });
      expect(result).toMatchObject({ synced: true, unchanged: true, proration: "none" });
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
    });

    // Item 7: the key is on the proration SENT.
    it("the key follows the proration actually sent: now_prorated on a past_due sub equals next_cycle", async () => {
      arrange("past_due");
      await service.pushResolvedPriceToStripe("t1", { effective: "now_prorated" });
      await service.pushResolvedPriceToStripe("t1", { effective: "next_cycle" });
      const [a, b] = stripe.updateSubscription.mock.calls.map((c) =>
        c[2].idempotencyKey.replace(/:[0-9a-f-]{36}$/, ""),
      );
      expect(a).toBe(b);
      expect(a).toContain(":none:");
    });

    // Item 8: with a live stripeSubId these skips are reported (the caller refuses the local write).
    it("a live subscription with no base item reports no_base_item", async () => {
      arrange();
      stripe.getSubscription.mockResolvedValue({ status: "active", items: { data: [] } });
      const result = await service.pushResolvedPriceToStripe("t1");
      expect(result.synced).toBe(false);
      expect(["no_subscription_item", "no_base_item"]).toContain(result.reason);
    });

    it("{ pushed } skips the Stripe half: only the ledger reconciles", async () => {
      arrange();
      prisma.tenantSubscription.findUnique.mockResolvedValue({
        tenantId: "t1",
        planKey: "GROWTH",
        basePriceSnapshot: 100, // resolved monthly is 150 -> the ledger half moves it
        tenant: { status: "ACTIVE", deletedAt: null, class: "PRODUCTION" },
      });
      await service.syncStripeSubscriptionPrice("t1", {
        pushed: { synced: true, oldAmount: 100, newAmount: 150 },
      });
      expect(stripe.getSubscription).not.toHaveBeenCalled();
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
      expect(prisma.tenantSubscription.updateMany).toHaveBeenCalled();
    });
  });

  // #2509: reconcilePriceLedger is ONE transaction — read, compare-and-set on the (planKey, snapshot) it
  // read, emit in the same tx. A miss re-reads: a plan changed meanwhile ⇒ this resolved price is stale
  // for the row, skip (the plan path wrote its own snapshot); only the snapshot moved ⇒ retry against it.
  describe("#2509 reconcilePriceLedger — compare-and-set in one transaction", () => {
    const row = (planKey: string, snapshot: number) => ({
      tenantId: "t1",
      planKey,
      basePriceSnapshot: snapshot,
      stripeSubId: null, // the Stripe push is a no-op; only the reconcile is under test
      billingInterval: "month",
      tenant: { status: "ACTIVE", deletedAt: null, class: "PRODUCTION" },
    });
    /** The sync's own read returns `first`; each reconcile read (it selects the tenant) takes the next. */
    const reads = (first: any, reconcileReads: any[]) =>
      prisma.tenantSubscription.findUnique.mockImplementation(async (args: any) =>
        args?.select?.tenant ? (reconcileReads.shift() ?? reconcileReads[0]) : first,
      );
    const planChanged = () =>
      events.emit.mock.calls.filter((c: any[]) => c[1] === BILLING_EVENTS.PLAN_CHANGED);

    it("writes by compare-and-set on the planKey + snapshot it read, and emits in the same tx", async () => {
      reads(row("GROWTH", 249), [row("GROWTH", 249)]);
      await service.syncStripeSubscriptionPrice("t1");
      expect(prisma.tenantSubscription.updateMany).toHaveBeenCalledWith({
        where: { tenantId: "t1", planKey: "GROWTH", basePriceSnapshot: 249 },
        data: { basePriceSnapshot: 150 },
      });
      expect(prisma.tenantSubscription.update).not.toHaveBeenCalled();
      const [c] = planChanged();
      expect(c?.[3]).toMatchObject({ amountDelta: -99, tx: expect.anything() });
    });

    // SA-485b (ii): the reconcile takes the SAME Tenant FOR UPDATE that updatePlan and
    // updateTenantPriceOverride take — lock → read → CAS → emit in one tx — so it serializes with them.
    it("SA-485b: takes the Tenant row lock FIRST, before its read and its compare-and-set", async () => {
      reads(row("GROWTH", 249), [row("GROWTH", 249)]);
      await service.syncStripeSubscriptionPrice("t1");
      const lockIdx = prisma.$queryRaw.mock.calls.findIndex((c: any[]) =>
        String(c[0]?.join?.("?") ?? c[0]).includes('"Tenant"'),
      );
      expect(lockIdx).toBeGreaterThan(-1);
      const lockAt = prisma.$queryRaw.mock.invocationCallOrder[lockIdx];
      const reconcileRead = prisma.tenantSubscription.findUnique.mock.calls.findIndex(
        (c: any[]) => c[0]?.select?.tenant,
      );
      expect(lockAt).toBeLessThan(
        prisma.tenantSubscription.findUnique.mock.invocationCallOrder[reconcileRead],
      );
      expect(lockAt).toBeLessThan(prisma.tenantSubscription.updateMany.mock.invocationCallOrder[0]);
    });

    it("a plan change committed meanwhile (CAS miss, planKey moved) ⇒ nothing written or booked", async () => {
      reads(row("GROWTH", 249), [row("GROWTH", 249), row("SCALE", 499)]);
      prisma.tenantSubscription.updateMany.mockResolvedValueOnce({ count: 0 });
      await service.syncStripeSubscriptionPrice("t1");
      expect(prisma.tenantSubscription.updateMany).toHaveBeenCalledTimes(1);
      expect(planChanged()).toHaveLength(0);
    });

    it("only the snapshot moved (CAS miss, same plan) ⇒ retried against the fresh value, booked once", async () => {
      reads(row("GROWTH", 249), [row("GROWTH", 249), row("GROWTH", 200)]);
      prisma.tenantSubscription.updateMany
        .mockResolvedValueOnce({ count: 0 })
        .mockResolvedValueOnce({ count: 1 });
      await service.syncStripeSubscriptionPrice("t1");
      expect(prisma.tenantSubscription.updateMany.mock.calls[1][0]).toEqual({
        where: { tenantId: "t1", planKey: "GROWTH", basePriceSnapshot: 200 },
        data: { basePriceSnapshot: 150 },
      });
      expect(planChanged()).toHaveLength(1);
      expect(planChanged()[0][3].amountDelta).toBe(-50); // 150 − 200, never 150 − 249
    });

    // SA-503a (#2528 fold): the reconcile runs AFTER the fee and the Stripe push committed, so a lock
    // conflict here must be retried — never a 500 that leaves the snapshot stale behind them.
    it("SA-503a: a 40P01 on the reconcile's transaction is retried and books exactly once", async () => {
      reads(row("GROWTH", 249), [row("GROWTH", 249)]);
      prisma.$transaction.mockImplementationOnce(async () => {
        throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
      });
      await service.syncStripeSubscriptionPrice("t1");
      expect(prisma.$transaction).toHaveBeenCalledTimes(2);
      expect(planChanged()).toHaveLength(1);
      expect(planChanged()[0][3].amountDelta).toBe(-99);
    });
  });

  it("moves the MRR ledger with the price: writes basePriceSnapshot and emits a signed amountDelta", async () => {
    prisma.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: "t1",
      planKey: "GROWTH",
      basePriceSnapshot: 249,
      stripeSubId: "sub_1",
      billingInterval: "month",
      // SA-140: reconcilePriceLedger's own internal findUnique (same mock — this fixture backs
      // both) now selects the tenant relation for its isPayingRow gate.
      tenant: { status: "ACTIVE", deletedAt: null, class: "PRODUCTION" },
    });
    stripe.getSubscription.mockResolvedValue({
      status: "active",
      items: {
        data: [{ id: "si_1", price: { recurring: { interval: "month" }, product: "prod_1" } }],
      },
    });
    pricing.checkoutPriceData.mockResolvedValue({
      currency: "usd",
      product: "rf_plan_growth",
      unit_amount: 15000,
      recurring: { interval: "month" },
    });

    await service.syncStripeSubscriptionPrice("t1");

    // MrrService prices every paying tenant from basePriceSnapshot and reconciles the
    // total against Σ BillingEvent.amountDelta — a price change must move BOTH.
    // #2509: the snapshot moves by compare-and-set (reconcilePriceLedger's one transaction).
    expect(prisma.tenantSubscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { basePriceSnapshot: 150 } }),
    );
    const call = events.emit.mock.calls.find((c: any[]) => c[1] === BILLING_EVENTS.PLAN_CHANGED);
    expect(call).toBeDefined();
    expect(call[3]?.amountDelta).toBe(-99); // 150 − 249
  });

  it("SA-140 item 1: a suspended PRODUCTION tenant's price still moves the snapshot but books NO ledger event (gate the emit, not the snapshot)", async () => {
    prisma.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: "t1",
      planKey: "SCALE",
      basePriceSnapshot: 499,
      stripeSubId: "sub_1",
      billingInterval: "month",
      tenant: { status: "SUSPENDED", deletedAt: null, class: "PRODUCTION" },
    });
    pricing.resolveTenantPricing.mockResolvedValue({
      planKey: "SCALE",
      planName: "Scale",
      monthly: 599,
      annual: 5990,
      source: "override",
      currency: "usd",
    });
    stripe.getSubscription.mockResolvedValue({
      status: "active",
      items: {
        data: [{ id: "si_1", price: { recurring: { interval: "month" }, product: "prod_1" } }],
      },
    });
    pricing.checkoutPriceData.mockResolvedValue({
      currency: "usd",
      product: "rf_plan_scale",
      unit_amount: 59900,
      recurring: { interval: "month" },
    });

    await service.syncStripeSubscriptionPrice("t1");

    // The snapshot always stays current — so a later reactivation books the CORRECT (new)
    // price, not a stale one.
    // #2509: the snapshot moves by compare-and-set (reconcilePriceLedger's one transaction).
    expect(prisma.tenantSubscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { basePriceSnapshot: 599 } }),
    );
    // But no ledger event — `mrr` never counted this tenant while suspended, and a delta here
    // would drift `ledgerMrr` above `mrr` (the exact bug this item fixes).
    expect(
      events.emit.mock.calls.find((c: any[]) => c[1] === BILLING_EVENTS.PLAN_CHANGED),
    ).toBeUndefined();
  });

  it("does not touch the ledger for a non-paying (planKey null) subscription", async () => {
    prisma.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: "t1",
      planKey: null,
      basePriceSnapshot: null,
      stripeSubId: null,
      billingInterval: null,
    });

    await service.syncStripeSubscriptionPrice("t1");

    // MrrService ignores planKey-null tenants entirely; emitting a delta for one would
    // desync the ledger from the snapshot total.
    expect(prisma.tenantSubscription.update).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  });

  it("falls back to the item's own recurring interval over the stored billingInterval when they disagree", async () => {
    prisma.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: "t1",
      stripeSubId: "sub_1",
      billingInterval: "year", // stale/stored value — the live Stripe item says otherwise
    });
    stripe.getSubscription.mockResolvedValue({
      status: "active",
      items: {
        data: [{ id: "si_1", price: { recurring: { interval: "month" }, product: "prod_1" } }],
      },
    });
    pricing.checkoutPriceData.mockResolvedValue({
      currency: "usd",
      product: "rf_plan_growth",
      unit_amount: 15000,
      recurring: { interval: "month" },
    });

    await service.syncStripeSubscriptionPrice("t1");

    expect(pricing.checkoutPriceData).toHaveBeenCalledWith("t1", "month");
  });
  // #2440 (lead ruling A, a money bug): Stripe does not order items base-first. An add-on item
  // listed first must never be repriced to the plan price — only the base-plan item is.
  // SA-461: when EVERY item is a known add-on there is no base-plan item to reprice — the period
  // read may fall back to the first item, but the price sync must refuse rather than overwrite an
  // add-on with the plan price.
  it("#2440 SA-461: every item a known add-on ⇒ { synced: false, reason: 'no_base_item' }", async () => {
    prisma.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: "t1",
      stripeSubId: "sub_1",
      billingInterval: "month",
    });
    prisma.tenantAddon.findMany.mockResolvedValue([{ stripeItemId: "si_addon" }]);
    stripe.getSubscription.mockResolvedValue({
      status: "active",
      items: {
        data: [
          { id: "si_addon", price: { recurring: { interval: "month" }, product: "prod_addon" } },
        ],
      },
    });
    pricing.checkoutPriceData.mockResolvedValue({
      currency: "usd",
      product: "rf_plan_growth",
      unit_amount: 15000,
      recurring: { interval: "month" },
    });

    const result = await service.syncStripeSubscriptionPrice("t1");

    expect(result).toEqual({ synced: false, reason: "no_base_item" });
    expect(stripe.updateSubscription).not.toHaveBeenCalled();
  });

  it("#2440: reprices the base-plan item, never an add-on item listed first", async () => {
    prisma.tenantSubscription.findUnique.mockResolvedValue({
      tenantId: "t1",
      stripeSubId: "sub_1",
      billingInterval: "month",
    });
    prisma.tenantAddon.findMany.mockResolvedValue([{ stripeItemId: "si_addon" }]);
    stripe.getSubscription.mockResolvedValue({
      status: "active",
      items: {
        data: [
          { id: "si_addon", price: { recurring: { interval: "month" }, product: "prod_addon" } },
          { id: "si_base", price: { recurring: { interval: "month" }, product: "prod_base" } },
        ],
      },
    });
    pricing.checkoutPriceData.mockResolvedValue({
      currency: "usd",
      product: "rf_plan_growth",
      unit_amount: 15000,
      recurring: { interval: "month" },
    });

    const result = await service.syncStripeSubscriptionPrice("t1");

    expect(result.synced).toBe(true);
    const [, params] = stripe.updateSubscription.mock.calls[0];
    expect(params.items).toHaveLength(1);
    expect(params.items[0].id).toBe("si_base");
    expect(params.items[0].price_data.product).toBe("rf_plan_growth");
  });
});

// #2436 (P0): SDK 22.6.2 pins Stripe API 2026-08-26.dahlia, where current_period_start/end live on
// the subscription's ITEMS (SubscriptionItems.d.ts:54-58), not on the subscription. Reading the old
// top-level field gave `new Date(NaN)` — Prisma rejected it, checkout.session.completed 500'd and
// stripeSubId was never stored. These fixtures are dahlia-shaped; the old mocks kept tests green.
describe("#2436 Stripe API dahlia — the subscription period lives on items", () => {
  const START = new Date(1_700_000_000 * 1000);
  const END = new Date(1_702_000_000 * 1000);
  const dahlia = (extra: Record<string, unknown> = {}) => ({
    status: "active",
    customer: "cus_1",
    items: { data: [{ current_period_start: 1_700_000_000, current_period_end: 1_702_000_000 }] },
    ...extra,
  });

  it("checkout.session.completed stores stripeSubId and the period read from items", async () => {
    const { svc, prisma, stripe } = make({ transitionCount: 1 });
    stripe.getSubscription.mockResolvedValue(dahlia());
    await (svc as any).onCheckoutCompleted({
      metadata: { tenantId: "t1" },
      subscription: "sub_1",
      customer: "cus_1",
      payment_status: "paid", // P0 hotfix: only a settled session activates
    });
    const args = prisma.tenantSubscription.upsert.mock.calls[0][0];
    expect(args.update.stripeSubId).toBe("sub_1");
    expect(args.create.periodStart).toEqual(START);
    expect(args.create.periodEnd).toEqual(END);
    expect(args.update.periodStart).toEqual(START);
    expect(args.update.periodEnd).toEqual(END);
  });

  it("customer.subscription.updated reads a dahlia payload's period from items", async () => {
    const { svc, prisma } = make({ sub: LIVE_SUB });
    await updated(svc, {
      ...SUB_EVT,
      cancel_at_period_end: false,
      ...dahlia(),
    });
    const data = prisma.tenantSubscription.update.mock.calls[0][0].data;
    expect(data.periodStart).toEqual(START);
    expect(data.periodEnd).toEqual(END);
  });

  it("invoice.payment_succeeded refreshes the period from the retrieved subscription's items", async () => {
    const { svc, prisma, stripe } = make({
      sub: {
        tenantId: "t1",
        planKey: "BUSINESS",
        basePriceSnapshot: 349,
        discount: 0,
        stripeSubId: "sub_1",
        tenant: { status: "ACTIVE" },
      },
    });
    stripe.getSubscription.mockResolvedValue(dahlia());
    await (svc as any).onPaymentSucceeded(OWN_INVOICE);
    const periodWrite = prisma.tenantSubscription.update.mock.calls.find(
      (c: any[]) => c[0].data?.periodStart !== undefined,
    );
    expect(periodWrite?.[0].data).toMatchObject({ periodStart: START, periodEnd: END });
  });

  it("a subscription with no period anywhere writes NO period fields (never an Invalid Date)", async () => {
    const { svc, prisma } = make({ sub: LIVE_SUB });
    await updated(svc, { ...SUB_EVT, cancel_at_period_end: false });
    const data = prisma.tenantSubscription.update.mock.calls[0][0].data;
    expect(data).not.toHaveProperty("periodStart");
    expect(data).not.toHaveProperty("periodEnd");
  });

  it("a pre-dahlia payload (top-level period, older endpoint version) still reads its period", async () => {
    const { svc, prisma } = make({ sub: LIVE_SUB });
    await updated(svc, {
      ...SUB_EVT,
      cancel_at_period_end: false,
      current_period_start: 1_700_000_000,
      current_period_end: 1_702_000_000,
    });
    const data = prisma.tenantSubscription.update.mock.calls[0][0].data;
    expect(data.periodStart).toEqual(START);
    expect(data.periodEnd).toEqual(END);
  });
});

// #2440 (SA-450, tier 1): subscription upkeep. deleted/updated match on the subscription id AND its
// customer (never a customer-wide write); a webhook never forces TRIAL/READ_ONLY to CANCELLED; the −MRR
// churn delta is booked once per lifecycle (SUSPENDED already removed the run-rate); updated maps only
// `canceled`; payment_failed counts and links the billing portal; free pilots (no stripeSubId) are
// untouched by every branch. Real-Postgres pins are F2's NEED-DB.
describe("#2440 subscription upkeep — match by subscription id, status mapping, dunning", () => {
  const writesNothing = (prisma: any, tx: any, events: any) => {
    expect(tx.tenant.updateMany).not.toHaveBeenCalled();
    expect(prisma.tenant.update).not.toHaveBeenCalled();
    expect(prisma.tenant.updateMany).not.toHaveBeenCalled();
    expect(prisma.tenantSubscription.update).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
  };

  describe("customer.subscription.deleted", () => {
    it("looks the row up by the subscription id, not the customer", async () => {
      const { svc, prisma } = make({ transitionCount: 1, sub: LIVE_SUB });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      expect(prisma.tenantSubscription.findFirst.mock.calls[0][0].where).toEqual({
        stripeSubId: "sub_1",
      });
    });

    it("another customer's subscription id ⇒ log + no-op (no status, row, ledger or email)", async () => {
      const { svc, prisma, tx, events, billingNotification } = make({
        transitionCount: 1,
        sub: { ...LIVE_SUB, stripeCustomerId: "cus_other" },
      });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      writesNothing(prisma, tx, events);
      expect(billingNotification.notifyCancelled).not.toHaveBeenCalled();
    });

    it("no matching row ⇒ no-op", async () => {
      const { svc, prisma, tx, events } = make({ transitionCount: 1 });
      prisma.tenantSubscription.findFirst.mockResolvedValue(null);
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      writesNothing(prisma, tx, events);
    });

    it("a payload without a subscription id ⇒ no lookup, no-op", async () => {
      const { svc, prisma, tx, events } = make({ transitionCount: 1, sub: LIVE_SUB });
      await (svc as any).onSubscriptionDeleted({ customer: "cus_1" });
      expect(prisma.tenantSubscription.findFirst).not.toHaveBeenCalled();
      writesNothing(prisma, tx, events);
    });

    it("a free pilot (no stripeSubId on the row) is untouched", async () => {
      const { svc, prisma, tx, events } = make({
        transitionCount: 1,
        sub: { ...LIVE_SUB, stripeSubId: null },
      });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      writesNothing(prisma, tx, events);
    });

    it("SUSPENDED ⇒ CANCELLED by a plain compare-and-swap, with NO second −MRR delta", async () => {
      const { svc, prisma, events, billingNotification } = make({
        transitionCount: 0, // not ACTIVE
        plainCasCount: 1,
        sub: LIVE_SUB,
      });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      expect(prisma.tenant.updateMany.mock.calls[0][0]).toEqual({
        where: { id: "t1", status: "SUSPENDED", class: "PRODUCTION" },
        data: { status: "CANCELLED", readOnlyReason: "stripe_cancelled" }, // SA-832b
      });
      // Suspension (cron or platform admin) already booked the −MRR; cancelling books nothing.
      expect(events.emit).not.toHaveBeenCalled();
      expect(prisma.tenantSubscription.update.mock.calls[0][0].data).toMatchObject({
        cancelAtPeriodEnd: true,
      });
      expect(billingNotification.notifyCancelled).toHaveBeenCalledWith("t1");
    });

    it("TRIAL / READ_ONLY are never forced to CANCELLED (both compare-and-swaps lose)", async () => {
      const { svc, prisma, events, billingNotification } = make({
        transitionCount: 0,
        plainCasCount: 0,
        sub: LIVE_SUB,
      });
      // W-1509 fixture correction: the tenant is TRIAL (the default read says ACTIVE, which after two missed CASes is a
      // class drift the fix retries by throwing). The READ_ONLY twin of this case is pinned in the W-1509 block (R4).
      prisma.tenant.findUnique.mockResolvedValue({
        id: "t1",
        class: "PRODUCTION",
        status: "TRIAL",
      });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect(prisma.tenantSubscription.update).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
      expect(billingNotification.notifyCancelled).not.toHaveBeenCalled();
    });

    it("a duplicate webhook after ACTIVE ⇒ CANCELLED books the churn delta exactly once", async () => {
      const { svc, prisma, tx, events } = make({ transitionCount: 1, sub: LIVE_SUB });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      tx.tenant.updateMany.mockResolvedValue({ count: 0 }); // now CANCELLED: the CAS loses
      // W-1509 fixture correction: the redelivery reads the tenant as CANCELLED (the default read would say ACTIVE, a drift)
      prisma.tenant.findUnique.mockResolvedValue({
        id: "t1",
        class: "PRODUCTION",
        status: "CANCELLED",
      });
      await (svc as any).onSubscriptionDeleted(SUB_EVT);
      expect(
        emitted(events).filter((t: string) => t === BILLING_EVENTS.SUBSCRIPTION_CANCELED),
      ).toHaveLength(1);
    });
  });

  describe("customer.subscription.updated", () => {
    const upd = (status: string, extra: Record<string, unknown> = {}) => ({
      ...SUB_EVT,
      status,
      cancel_at_period_end: false,
      ...extra,
    });

    it("looks the row up by the subscription id", async () => {
      const { svc, prisma } = make({ sub: LIVE_SUB });
      await updated(svc, upd("active"));
      expect(prisma.tenantSubscription.findFirst.mock.calls[0][0].where).toEqual({
        stripeSubId: "sub_1",
      });
    });

    it("status canceled behaves as deleted: ACTIVE ⇒ CANCELLED with one −MRR delta", async () => {
      const { svc, tx, events } = make({ transitionCount: 1, sub: LIVE_SUB });
      await updated(svc, upd("canceled"));
      expect(tx.tenant.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: "t1", status: "ACTIVE", class: "PRODUCTION" }, // SA-775 S3: the judged class is part of the CAS
        data: { status: "CANCELLED" },
      });
      expect(deltaOf(events, BILLING_EVENTS.SUBSCRIPTION_CANCELED)).toBe(-349);
    });

    it.each(["past_due", "unpaid", "trialing", "active", "incomplete"])(
      "status %s writes NO tenant status (grace stays with the cron, reinstatement with payment)",
      async (status) => {
        const { svc, prisma, tx, events } = make({
          transitionCount: 1,
          plainCasCount: 1,
          sub: LIVE_SUB,
        });
        await updated(svc, upd(status));
        expect(tx.tenant.updateMany).not.toHaveBeenCalled();
        expect(prisma.tenant.updateMany).not.toHaveBeenCalled();
        expect(prisma.tenant.update).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
      },
    );

    // F1 (a): the webhook payload's state is never trusted - a STALE event redelivered after a renewal must not
    // re-arm a cancel. The handler re-fetches the subscription and writes only the FETCHED object's state.
    describe("F1(a): re-fetch, never the payload", () => {
      const fetched = (stripe: any, over: Record<string, unknown>) =>
        stripe.getSubscription.mockResolvedValue({
          id: "sub_1",
          customer: "cus_1",
          status: "active",
          cancel_at_period_end: false,
          items: {
            data: [
              {
                id: "si_base",
                current_period_start: 1_800_000_000,
                current_period_end: 1_802_000_000,
              },
            ],
          },
          ...over,
        });

      it("a stale cancel=true payload after a renewal: the FETCHED (renewed, un-cancelled) state is written - no re-arm, no rewind", async () => {
        const { svc, stripe, prisma, tx, events } = make({ transitionCount: 1, sub: LIVE_SUB });
        fetched(stripe, {});
        await (svc as any).onSubscriptionUpdated(
          upd("active", {
            cancel_at_period_end: true,
            items: {
              data: [{ id: "si_base", current_period_start: 1, current_period_end: 2 }],
            },
          }),
        );
        expect(stripe.getSubscription).toHaveBeenCalledWith("sub_1");
        const data = prisma.tenantSubscription.update.mock.calls[0][0].data;
        expect(data.cancelAtPeriodEnd).toBe(false);
        expect(data.periodEnd).toEqual(new Date(1_802_000_000 * 1000));
        expect(data.downgradeEffectiveAt).toBeUndefined(); // an un-cancelled sub never disarms a downgrade
        expect(tx.tenant.updateMany).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
      });

      it("a stale status=canceled payload while Stripe says active: no cancellation", async () => {
        const { svc, stripe, tx, events } = make({ transitionCount: 1, sub: LIVE_SUB });
        fetched(stripe, {});
        await (svc as any).onSubscriptionUpdated(upd("canceled"));
        expect(tx.tenant.updateMany).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
      });

      it("Stripe 404 (resource_missing) is NEVER read as deleted: it throws, alerts ops, changes nothing", async () => {
        const { svc, stripe, prisma, tx, events } = make({ transitionCount: 1, sub: LIVE_SUB });
        stripe.getSubscription.mockRejectedValue(
          Object.assign(new Error("No such subscription"), {
            code: "resource_missing",
            statusCode: 404,
          }),
        );
        const err = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
        await expect(
          (svc as any).onSubscriptionUpdated(upd("active"), "evt_404"),
        ).rejects.toBeDefined();
        err.mockRestore();
        expect(tx.tenant.updateMany).not.toHaveBeenCalled();
        expect(prisma.tenantSubscription.update).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalled();
        const alert = prisma.auditLog.create.mock.calls.find(
          (c: any[]) => c[0].data.action === "STRIPE_SUBSCRIPTION_NOT_FOUND",
        );
        expect(alert?.[0].data).toMatchObject({
          tenantId: "t1",
          entityType: "tenant",
          meta: { platformAdmin: true, stripeEventId: "evt_404" },
        });
        expect(alert?.[0].data.meta.message).toMatch(
          /evt_404.*subscription not found in this Stripe account\/mode/,
        );
      });

      it("any other fetch error THROWS (the webhook ledger retries) and never falls back to the payload", async () => {
        const { svc, stripe, prisma, tx, events } = make({ transitionCount: 1, sub: LIVE_SUB });
        stripe.getSubscription.mockRejectedValue(new Error("Stripe timeout"));
        await expect(
          (svc as any).onSubscriptionUpdated(upd("canceled", { cancel_at_period_end: true })),
        ).rejects.toThrow("Stripe timeout");
        writesNothing(prisma, tx, events);
      });
    });

    it("another customer's subscription id ⇒ no write at all", async () => {
      const { svc, prisma, tx, events } = make({
        transitionCount: 1,
        sub: { ...LIVE_SUB, stripeCustomerId: "cus_other" },
      });
      await updated(svc, upd("canceled"));
      writesNothing(prisma, tx, events);
    });

    it("a free pilot (no stripeSubId on the row) is untouched", async () => {
      const { svc, prisma, tx, events } = make({ sub: { ...LIVE_SUB, stripeSubId: null } });
      await updated(svc, upd("canceled", { cancel_at_period_end: true }));
      writesNothing(prisma, tx, events);
    });
  });

  describe("invoice.payment_failed", () => {
    const FAILING = {
      ...LIVE_SUB,
      failedPaymentCount: 0,
      tenant: { id: "t1", slug: "acme", name: "Acme" },
    };
    // Under dahlia the invoice's subscription lives at parent.subscription_details.subscription.
    const failed = (extra: Record<string, unknown> = {}) => ({
      customer: "cus_1",
      parent: { subscription_details: { subscription: "sub_1" } },
      ...extra,
    });

    it("matches by the invoice's subscription id and increments failedPaymentCount", async () => {
      const { svc, prisma } = make({ sub: FAILING });
      await (svc as any).onPaymentFailed(failed());
      expect(prisma.tenantSubscription.findFirst.mock.calls[0][0].where).toEqual({
        stripeSubId: "sub_1",
      });
      expect(prisma.tenantSubscription.update.mock.calls[0][0]).toEqual({
        where: { tenantId: "t1" },
        data: { failedPaymentCount: { increment: 1 } },
      });
    });

    it("reads a pre-dahlia invoice's top-level subscription too", async () => {
      const { svc, prisma } = make({ sub: FAILING });
      await (svc as any).onPaymentFailed({ customer: "cus_1", subscription: { id: "sub_1" } });
      expect(prisma.tenantSubscription.update).toHaveBeenCalledTimes(1);
    });

    // SA r-note 5 A1: dark is SILENT to tenants. In off AND dark a real invoice.payment_failed sends exactly master's
    // #2440 admin email (once per invoice per week, B881: a Settings > Billing link); the dunning milestone series replaces it ONLY in
    // enforced, so a tenant is never told twice and never told by the milestone series in dark.
    describe("A1: the #2440 failed-payment email (restored) vs the enforced milestone series", () => {
      const saved = process.env.BILLING_PAUSE_MODE;
      afterEach(() => {
        if (saved === undefined) delete process.env.BILLING_PAUSE_MODE;
        else process.env.BILLING_PAUSE_MODE = saved;
      });

      it.each(["dark", "off"])(
        "%s: a real payment_failed sends exactly ONE admin email linking Settings > Billing (B881: no portal)",
        async (m) => {
          process.env.BILLING_PAUSE_MODE = m;
          const { svc, stripe, email } = make({ sub: FAILING });
          await (svc as any).onPaymentFailed(failed());
          expect(stripe.createBillingPortalSession).not.toHaveBeenCalled();
          expect(email.send).toHaveBeenCalledTimes(1);
          const mail = email.send.mock.calls[0][0];
          expect(mail.subject).toBe("Payment failed — Acme");
          expect(mail.html).toContain("/settings/billing");
          // Lead ruling (Opus delta S1): after A2 nothing interrupts service at 3 days, so master's "within 3 days" is
          // dropped; the rest of master's copy is unchanged.
          expect(mail.html).toContain(
            "Please update your payment method to avoid service interruption.",
          );
          expect(mail.text).not.toContain("https://billing.stripe.test/p/session_1");
          expect(mail.html).not.toMatch(/within|3 days/);
        },
      );

      it("default mode (unset = dark) is the same: the email goes out", async () => {
        delete process.env.BILLING_PAUSE_MODE;
        const { svc, email } = make({ sub: FAILING });
        await (svc as any).onPaymentFailed(failed());
        expect(email.send).toHaveBeenCalledTimes(1);
      });

      it("enforced: the direct email is replaced by the milestone series (no direct email, no portal session)", async () => {
        process.env.BILLING_PAUSE_MODE = "enforced";
        const { svc, stripe, email } = make({ sub: FAILING });
        await (svc as any).onPaymentFailed(failed());
        expect(email.send).not.toHaveBeenCalled();
        expect(stripe.createBillingPortalSession).not.toHaveBeenCalled();
      });

      // #2476 / SA-472: the increment is the event's effect; a later throw must never fail the handler.
      it("#2476: an admin lookup that throws AFTER the increment never fails the handler (count once)", async () => {
        process.env.BILLING_PAUSE_MODE = "dark";
        const { svc, prisma, email } = make({ sub: FAILING });
        prisma.user.findMany.mockRejectedValue(new Error("db blip"));
        const warn = jest.spyOn((svc as any).logger, "warn").mockImplementation(() => undefined);
        await expect((svc as any).onPaymentFailed(failed())).resolves.toBeUndefined();
        expect(prisma.tenantSubscription.update).toHaveBeenCalledTimes(1);
        expect(email.send).not.toHaveBeenCalled();
        expect(
          warn.mock.calls.some((c: any[]) =>
            /payment-failed email for tenant t1 not sent: db blip/.test(String(c[0])),
          ),
        ).toBe(true);
      });

      it("another customer's subscription id, or an invoice with no subscription: no count, no email", async () => {
        process.env.BILLING_PAUSE_MODE = "dark";
        const other = make({ sub: { ...FAILING, stripeCustomerId: "cus_other" } });
        await (other.svc as any).onPaymentFailed(failed());
        expect(other.email.send).not.toHaveBeenCalled();
        const none = make({ sub: { ...FAILING, stripeSubId: null } });
        await (none.svc as any).onPaymentFailed({ customer: "cus_1" });
        expect(none.email.send).not.toHaveBeenCalled();
      });
    });

    it("B-1: the portal returns to the Billing page (the one Stripe page with a way back)", async () => {
      const { svc, stripe } = make({ sub: FAILING });
      await svc.createBillingPortalSession("t1");
      const returnUrl: string = stripe.createBillingPortalSession.mock.calls[0][0].returnUrl;
      expect(new URL(returnUrl).pathname + new URL(returnUrl).search).toBe("/settings/billing");
    });

    it("#2476: the user-facing portal session keeps Stripe's default request options", async () => {
      const { svc, stripe } = make({ sub: FAILING });
      await svc.createBillingPortalSession("t1");
      expect(stripe.createBillingPortalSession).toHaveBeenCalledTimes(1);
      expect(stripe.createBillingPortalSession.mock.calls[0][1]).toBeUndefined();
    });

    it("changes no tenant status", async () => {
      const { svc, prisma, tx, events } = make({ sub: FAILING });
      await (svc as any).onPaymentFailed(failed());
      expect(tx.tenant.updateMany).not.toHaveBeenCalled();
      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect(prisma.tenant.updateMany).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it("another customer's subscription id ⇒ no count, no email", async () => {
      const { svc, prisma, email } = make({ sub: { ...FAILING, stripeCustomerId: "cus_other" } });
      await (svc as any).onPaymentFailed(failed());
      expect(prisma.tenantSubscription.update).not.toHaveBeenCalled();
      expect(email.send).not.toHaveBeenCalled();
    });

    // SA-733r7 PR-B3: the clock is stamped BEFORE the non-idempotent increment (like the coupon sync), so a
    // throwing stamp aborts with the count unmoved and the redelivery runs the handler once.
    it("PR-B3: a throwing dunning stamp aborts before failedPaymentCount moves", async () => {
      const { svc, prisma } = make({ sub: FAILING });
      const dunning = { onPaymentFailed: jest.fn().mockRejectedValue(new Error("stripe down")) };
      (svc as any).dunning = dunning;
      await expect((svc as any).onPaymentFailed(failed())).rejects.toThrow("stripe down");
      expect(prisma.tenantSubscription.update).not.toHaveBeenCalled();
    });

    it("an invoice with no subscription (free pilot / one-off) is untouched", async () => {
      const { svc, prisma, email } = make({ sub: { ...FAILING, stripeSubId: null } });
      await (svc as any).onPaymentFailed({ customer: "cus_1" });
      expect(prisma.tenantSubscription.findFirst).not.toHaveBeenCalled();
      expect(prisma.tenantSubscription.update).not.toHaveBeenCalled();
      expect(email.send).not.toHaveBeenCalled();
    });
  });

  describe("invoice.payment_succeeded resets the failure count", () => {
    const paying = (failedPaymentCount: number) => ({
      ...LIVE_SUB,
      failedPaymentCount,
      tenant: { status: "ACTIVE" },
    });

    it("resets failedPaymentCount to 0 after a failure", async () => {
      const { svc, prisma } = make({ transitionCount: 0, sub: paying(2) });
      await (svc as any).onPaymentSucceeded(OWN_INVOICE);
      const reset = prisma.tenantSubscription.update.mock.calls.find(
        (c: any[]) => c[0].data?.failedPaymentCount !== undefined,
      );
      expect(reset?.[0]).toEqual({ where: { tenantId: "t1" }, data: { failedPaymentCount: 0 } });
    });

    it("writes no reset when the count is already 0", async () => {
      const { svc, prisma } = make({ transitionCount: 0, sub: paying(0) });
      await (svc as any).onPaymentSucceeded(OWN_INVOICE);
      const reset = prisma.tenantSubscription.update.mock.calls.find(
        (c: any[]) => c[0].data?.failedPaymentCount !== undefined,
      );
      expect(reset).toBeUndefined();
    });
  });
});

// #2440: Opus nits on #2446, folded here. N1: a null period is logged in every handler (a null
// periodEnd hides the tenant from the overdue cron). N2: the period comes from the base-plan item,
// never a known add-on item (TenantAddon.stripeItemId).
describe("#2440 Opus nits on #2446 — period source and null-period warnings", () => {
  const twoItems = {
    items: {
      data: [
        { id: "si_addon", current_period_start: 1_600_000_000, current_period_end: 1_600_100_000 },
        { id: "si_base", current_period_start: 1_700_000_000, current_period_end: 1_702_000_000 },
      ],
    },
  };
  const BASE_END = new Date(1_702_000_000 * 1000);

  it("N2: subscription.updated reads the base item's period, skipping the tenant's add-on item", async () => {
    const { svc, prisma } = make({ sub: LIVE_SUB });
    prisma.tenantAddon.findMany.mockResolvedValue([{ stripeItemId: "si_addon" }]);
    await updated(svc, {
      ...SUB_EVT,
      cancel_at_period_end: false,
      ...twoItems,
    });
    expect(prisma.tenantSubscription.update.mock.calls[0][0].data.periodEnd).toEqual(BASE_END);
  });

  it("N2: payment_succeeded reads the base item's period, skipping the tenant's add-on item", async () => {
    const { svc, prisma, stripe } = make({
      transitionCount: 0,
      sub: { ...LIVE_SUB, failedPaymentCount: 0, tenant: { status: "ACTIVE" } },
    });
    prisma.tenantAddon.findMany.mockResolvedValue([{ stripeItemId: "si_addon" }]);
    stripe.getSubscription.mockResolvedValue(twoItems);
    await (svc as any).onPaymentSucceeded(OWN_INVOICE);
    const periodWrite = prisma.tenantSubscription.update.mock.calls.find(
      (c: any[]) => c[0].data?.periodEnd !== undefined,
    );
    expect(periodWrite?.[0].data.periodEnd).toEqual(BASE_END);
  });

  it("N1: subscription.updated with no period logs a warning", async () => {
    const { svc } = make({ sub: LIVE_SUB });
    const warn = jest.spyOn((svc as any).logger, "warn").mockImplementation(() => undefined);
    await updated(svc, { ...SUB_EVT, cancel_at_period_end: false });
    expect(warn.mock.calls.some((c: any[]) => /no billing period/.test(String(c[0])))).toBe(true);
  });

  it("N1: payment_succeeded with no period on the retrieved subscription logs a warning", async () => {
    const { svc, stripe } = make({
      transitionCount: 0,
      sub: { ...LIVE_SUB, failedPaymentCount: 0, tenant: { status: "ACTIVE" } },
    });
    stripe.getSubscription.mockResolvedValue({ status: "active" });
    const warn = jest.spyOn((svc as any).logger, "warn").mockImplementation(() => undefined);
    await (svc as any).onPaymentSucceeded(OWN_INVOICE);
    expect(warn.mock.calls.some((c: any[]) => /no billing period/.test(String(c[0])))).toBe(true);
  });

  it("N1: checkout.session.completed with no period logs a warning and still stores stripeSubId", async () => {
    const { svc, prisma, stripe } = make({ transitionCount: 1 });
    stripe.getSubscription.mockResolvedValue({ status: "active", customer: "cus_1" });
    const warn = jest.spyOn((svc as any).logger, "warn").mockImplementation(() => undefined);
    await (svc as any).onCheckoutCompleted({
      metadata: { tenantId: "t1" },
      subscription: "sub_1",
      customer: "cus_1",
      payment_status: "paid", // P0 hotfix: only a settled session activates
    });
    expect(prisma.tenantSubscription.upsert.mock.calls[0][0].update.stripeSubId).toBe("sub_1");
    expect(warn.mock.calls.some((c: any[]) => /no billing period/.test(String(c[0])))).toBe(true);
  });
});

// F2: an admin price override saved while a Checkout session is open is never pushed - the override flow found no
// subscription to update, and the session (priced when it was created) then makes one at the OLD price. After the
// apply transaction the completion pushes the resolved price (next cycle; idempotent), and says so in the audit row.
describe("F2: onCheckoutCompleted re-syncs an override saved during the open session", () => {
  const OVERRIDE_SUB = {
    tenantId: "t1",
    planKey: "GROWTH",
    basePriceSnapshot: 150, // the override's figure, written by the override flow
    priceOverrideMonthly: 150,
    discount: 0,
    stripeSubId: "sub_1",
    stripeCustomerId: "cus_1",
    billingInterval: "month",
    tenant: { status: "ACTIVE", deletedAt: null, class: "PRODUCTION" },
  };
  const session = {
    id: "cs_1",
    metadata: { tenantId: "t1", planKey: "GROWTH", interval: "month" },
    subscription: "sub_1",
    customer: "cus_1",
    payment_status: "paid",
  };
  const liveAtOldPrice = {
    id: "sub_1",
    customer: "cus_1",
    status: "active",
    items: {
      data: [
        {
          id: "si_1",
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_000_000,
          price: {
            id: "price_stub",
            unit_amount: 34_900, // the price the session was created with
            recurring: { interval: "month" },
            product: "prod_1",
          },
        },
      ],
    },
  };

  it("pushes the resolved price (next_cycle) AFTER the apply transaction and records that the paid stub stays at the old price", async () => {
    const { svc, prisma } = make({ transitionCount: 1, sub: OVERRIDE_SUB });
    const sync = jest
      .spyOn(svc, "syncStripeSubscriptionPrice")
      .mockResolvedValue({ synced: true, oldAmount: 349, newAmount: 150, proration: "none" });
    await (svc as any).onCheckoutCompleted(session);
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith("t1", { effective: "next_cycle" });
    expect(sync.mock.invocationCallOrder[0]).toBeGreaterThan(
      prisma.$transaction.mock.invocationCallOrder[0],
    );
    const audit = prisma.auditLog.create.mock.calls.find(
      (c: any[]) => c[0].data.action === "STRIPE_CHECKOUT_PRICE_RESYNC",
    );
    expect(audit?.[0].data).toMatchObject({ tenantId: "t1", entityId: "cs_1" });
    expect(JSON.stringify(audit?.[0].data.meta)).toMatch(/stub/i);
  });

  it("an unchanged price (the session already billed it) writes no audit row", async () => {
    const { svc, prisma } = make({ transitionCount: 1, sub: OVERRIDE_SUB });
    jest.spyOn(svc, "syncStripeSubscriptionPrice").mockResolvedValue({
      synced: true,
      unchanged: true,
      oldAmount: 150,
      newAmount: 150,
      proration: "none",
    });
    await (svc as any).onCheckoutCompleted(session);
    expect(
      prisma.auditLog.create.mock.calls.filter(
        (c: any[]) => c[0].data.action === "STRIPE_CHECKOUT_PRICE_RESYNC",
      ),
    ).toHaveLength(0);
  });

  it("end to end: the subscription item ends at the override price, and the MRR snapshot already equals it", async () => {
    const pricing = {
      resolveCatalogPricing: jest.fn().mockResolvedValue({ monthly: 349 }),
      scheduledPrice: jest.fn(async () => null),
      resolveTenantPricing: jest.fn().mockResolvedValue({ planKey: "GROWTH", monthly: 150 }),
      checkoutPriceData: jest.fn().mockResolvedValue({
        currency: "usd",
        product_data: { name: "RouteFlow Growth - monthly" },
        unit_amount: 15_000,
        recurring: { interval: "month" },
      }),
    };
    const { svc, stripe } = make({ transitionCount: 1, sub: OVERRIDE_SUB, pricing });
    stripe.getSubscription.mockResolvedValue(liveAtOldPrice);
    stripe.updateSubscription = jest.fn().mockResolvedValue({});
    await (svc as any).onCheckoutCompleted(session);
    expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
    const [subId, params] = stripe.updateSubscription.mock.calls[0];
    expect(subId).toBe("sub_1");
    expect(params.items[0]).toMatchObject({ id: "si_1", price_data: { unit_amount: 15_000 } });
    expect(params.proration_behavior).toBe("none");
  });

  it("a failed push is audited and THROWS, so the webhook ledger redelivers it", async () => {
    const { svc, prisma } = make({ transitionCount: 1, sub: OVERRIDE_SUB });
    jest
      .spyOn(svc, "syncStripeSubscriptionPrice")
      .mockResolvedValue({ synced: false, reason: "stripe_update_failed" });
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    await expect((svc as any).onCheckoutCompleted(session)).rejects.toThrow(/price re-sync/i);
    warn.mockRestore();
    const audit = prisma.auditLog.create.mock.calls.find(
      (c: any[]) => c[0].data.action === "STRIPE_CHECKOUT_PRICE_RESYNC",
    );
    expect(audit?.[0].data.meta).toMatchObject({ synced: false, reason: "stripe_update_failed" });
    expect(JSON.stringify(audit?.[0].data.meta)).not.toMatch(/price changed/i);
  });

  // SA-832b (A nit): a TRANSIENT failure is redelivered until it clears; each redelivery used to add another
  // STRIPE_CHECKOUT_PRICE_RESYNC row. One row per (session, reason); the redelivery still throws until it clears.
  it("SA-832b: a transient push failure that repeats on redelivery adds ONE audit row, not one per delivery", async () => {
    const { svc, prisma } = make({ transitionCount: 1, sub: OVERRIDE_SUB });
    jest
      .spyOn(svc, "syncStripeSubscriptionPrice")
      .mockResolvedValue({ synced: false, reason: "stripe_update_failed" });
    const rows: any[] = [];
    prisma.auditLog.create.mockImplementation(async ({ data }: any) => {
      rows.push(data);
      return {};
    });
    prisma.auditLog.findFirst.mockImplementation(async ({ where }: any) => {
      if (where.action === "STRIPE_CHECKOUT_APPLIED") return rows.length ? { id: "a1" } : null;
      if (where.action === "STRIPE_CHECKOUT_PRICE_RESYNC")
        return rows.find((r) => r.action === "STRIPE_CHECKOUT_PRICE_RESYNC") ?? null;
      return null;
    });
    const warn = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const resyncRows = () => rows.filter((r) => r.action === "STRIPE_CHECKOUT_PRICE_RESYNC");
    await expect((svc as any).onCheckoutCompleted(session)).rejects.toThrow(/price re-sync/i);
    expect(resyncRows()).toHaveLength(1);
    // two redeliveries: the apply marker is found, the push still fails
    rows.push({ action: "STRIPE_CHECKOUT_APPLIED" });
    await expect((svc as any).onCheckoutCompleted(session)).rejects.toThrow(/price re-sync/i);
    await expect((svc as any).onCheckoutCompleted(session)).rejects.toThrow(/price re-sync/i);
    warn.mockRestore();
    expect(resyncRows()).toHaveLength(1);
  });

  it("a replayed (already applied) completion still pushes - a push that threw is retried by the redelivery", async () => {
    const { svc, tx } = make({ transitionCount: 1, sub: OVERRIDE_SUB });
    const sync = jest
      .spyOn(svc, "syncStripeSubscriptionPrice")
      .mockRejectedValueOnce(new Error("stripe down"))
      .mockResolvedValue({ synced: true, newAmount: 150, oldAmount: 349, proration: "none" });
    const err = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    // first delivery: the apply lands, the push throws -> the webhook fails (Stripe will redeliver)
    await expect((svc as any).onCheckoutCompleted(session)).rejects.toThrow("stripe down");
    err.mockRestore();
    // redelivery: the applied marker now exists, the resync re-runs and succeeds
    tx.auditLog.findFirst.mockResolvedValue({ id: "a1" });
    await expect((svc as any).onCheckoutCompleted(session)).resolves.toBeUndefined();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(sync).toHaveBeenLastCalledWith("t1", { effective: "next_cycle" });
  });

  // SA-832 row 451: the redelivery path (hasAppliedMarker, read on the PRE-check client `prisma`, never the tx) used
  // to return after syncCoupon alone, so a price push that threw after the first delivery was never retried while the
  // webhook was acked. The spec above mocks `tx.auditLog.findFirst`, which the pre-check never reads - it false-greens
  // through the ALREADY_APPLIED branch instead of the early return. These drive the REAL early-return path.
  it("SA-832 #451: a redelivery caught by the PRE-check applied marker retries the price push (and the coupon sync)", async () => {
    const { svc, prisma, tx, stripe } = make({ transitionCount: 1, sub: OVERRIDE_SUB });
    prisma.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
      where.action === "STRIPE_CHECKOUT_APPLIED" ? { id: "a1" } : null,
    );
    const sync = jest
      .spyOn(svc, "syncStripeSubscriptionPrice")
      .mockResolvedValue({ synced: true, newAmount: 150, oldAmount: 349, proration: "none" });
    await expect((svc as any).onCheckoutCompleted(session)).resolves.toBeUndefined();
    // the early return was the one taken: no apply transaction ran
    expect(tx.tenantSubscription.upsert).not.toHaveBeenCalled();
    expect(sync).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledWith("t1", { effective: "next_cycle" });
    // the coupon sync is part of the same step (resyncPriceAfterCheckout), once
    expect(stripe.retrieveSubscriptionWithDiscounts).toHaveBeenCalledTimes(1);
  });

  it("SA-832 #451: a push that throws on the pre-check redelivery fails the webhook (Stripe redelivers); the coupon sync still ran", async () => {
    const { svc, prisma, stripe } = make({ transitionCount: 1, sub: OVERRIDE_SUB });
    prisma.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
      where.action === "STRIPE_CHECKOUT_APPLIED" ? { id: "a1" } : null,
    );
    jest.spyOn(svc, "syncStripeSubscriptionPrice").mockRejectedValue(new Error("stripe down"));
    const err = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    await expect((svc as any).onCheckoutCompleted(session)).rejects.toThrow("stripe down");
    err.mockRestore();
    expect(stripe.retrieveSubscriptionWithDiscounts).toHaveBeenCalledWith("sub_1");
  });

  it("the RESUMED ledger event is emitted EXACTLY ONCE across the redelivery of a completion whose push threw", async () => {
    const { svc, tx, events } = make({ transitionCount: 1, sub: OVERRIDE_SUB });
    jest
      .spyOn(svc, "syncStripeSubscriptionPrice")
      .mockRejectedValueOnce(new Error("stripe down"))
      .mockResolvedValue({ synced: true, unchanged: true });
    const err = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    await expect((svc as any).onCheckoutCompleted(session)).rejects.toThrow("stripe down");
    err.mockRestore();
    tx.auditLog.findFirst.mockResolvedValue({ id: "a1" }); // the applied marker the first delivery wrote
    await (svc as any).onCheckoutCompleted(session);
    expect(
      emitted(events).filter((t: string) => t === BILLING_EVENTS.SUBSCRIPTION_RESUMED),
    ).toHaveLength(1);
  });
});

// SA-1547 PR-3 (R3): a checkout that converts a business that was NEVER activated stamps `trialConvertedAt` and emits
// TRIAL_CONVERTED, like subscribe() does. Today a checkout-converted trial drops out of the billing export.
// SA-1547 PR-5 (SA-1319 R1 / R1a / R2): a card-first PICK session carries the plan, catalog version and quoted price the customer
// paid. They are applied ONLY by the SETTLED apply (the one that writes the APPLIED marker): a card completion, or
// `async_payment_succeeded` for a bank debit (even when the subscription is already linked). An unpaid delivery links
// identity and applies none of them. Nothing was written when the pick was made.
describe("onCheckoutCompleted: a PAID pick session applies its own terms, settled only (SA-1319 R1 2/5, R1a 8, R2 1-5)", () => {
  const PICK_META = {
    tenantId: "t1",
    planKey: "CORE",
    selfPick: "1",
    planVersionId: "v14",
    quotedMonthly: "199",
  };
  const pickSession = (over: Record<string, unknown> = {}) => ({
    id: "cs_pick",
    metadata: PICK_META,
    subscription: "sub_1",
    customer: "cus_1",
    payment_status: "paid",
    ...over,
  });
  const unpaid = (over: Record<string, unknown> = {}) =>
    pickSession({ payment_status: "unpaid", ...over });
  const subOf = (planKey: string, status: string, readOnlyReason: string | null) => ({
    tenantId: "t1",
    planKey,
    basePriceSnapshot: 349,
    discount: 0,
    stripeSubId: null,
    stripeCustomerId: "cus_1",
    trialConvertedAt: null,
    tenant: { status, readOnlyReason },
  });
  const TRIAL = () => subOf("ALL_IN", "TRIAL", null);
  const EXPIRED = () => subOf("ALL_IN", "READ_ONLY", "trial_expired");
  const stripeSubOf = (baseCents: number, extraItems: any[] = []) => ({
    customer: "cus_1",
    status: "active",
    items: {
      data: [
        ...extraItems,
        {
          id: "si_base",
          price: { unit_amount: baseCents },
          current_period_start: 1_700_000_000,
          current_period_end: 1_702_000_000,
        },
      ],
    },
  });
  /** `hook: false` is the plan-transition (config snapshot) flag OFF. The APPLIED marker is a real store, so a redelivery sees it. */
  function setup(sub: any, o: { hook?: boolean } = {}) {
    const h = make({ transitionCount: 1, sub });
    h.prisma.tenant.findUnique.mockResolvedValue({
      id: "t1",
      class: "PRODUCTION",
      status: sub.tenant.status,
      plan: "ALL_IN",
      planVersionId: "v1",
    });
    h.mutations.inclusionCatalog = jest
      .fn()
      .mockResolvedValue({ addonSkus: [], planNameOf: (k: string) => k });
    h.mutations.invalidatePlanCaches = jest.fn();
    // the subscription Stripe made: its BASE item bills the quoted 199.00 (m-5)
    h.stripe.getSubscription.mockResolvedValue(stripeSubOf(19900));
    if (o.hook === false) {
      h.planTransition.isEnabled.mockResolvedValue(false);
      h.planTransition.prepare.mockResolvedValue({ enabled: false, planAllows: null });
    }
    const marks: any[] = [];
    // SA-1332: a row carries its write time, so the newest of two (a LINKED then an UNLINKED) can be told apart, as
    // isLinkPending needs; `record` is the one writer both the tx and the plain client write through.
    let clock = Date.UTC(2026, 10, 1);
    const record = async ({ data }: any) => {
      marks.push({ ...data, createdAt: new Date((clock += 1000)) });
      return {};
    };
    h.tx.auditLog.create.mockImplementation(record);
    // The lookup honours what the real readers ask for: the entity type, the tenant, and the JSON path on the
    // session id (the LINKED once-per-session read), newest first.
    const find = async ({ where }: any) => {
      const path = where?.meta?.path;
      return (
        marks
          .filter(
            (m) =>
              m.entityId === where.entityId &&
              m.action === where.action &&
              (where.entityType === undefined || m.entityType === where.entityType) &&
              (where.tenantId === undefined ||
                m.tenantId === undefined ||
                m.tenantId === where.tenantId) &&
              (path === undefined || m.meta?.[path[0]] === where.meta.equals),
          )
          .sort((a, b) => (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0))[0] ?? null
      );
    };
    h.tx.auditLog.findFirst.mockImplementation(find);
    h.prisma.auditLog.findFirst.mockImplementation(find);
    const link = () =>
      h.prisma.tenantSubscription.findUnique.mockResolvedValue({ ...sub, stripeSubId: "sub_1" });
    return { ...h, marks, record, link };
  }
  /** The APPLIED rows only: `marks` also carries the LINKED / UNLINKED rows of the link. */
  const appliedMarks = (h: any) =>
    h.marks.filter((m: any) => m.action === STRIPE_CHECKOUT_APPLIED_ACTION);
  const linkMarks = (h: any, action: string) => h.marks.filter((m: any) => m.action === action);
  const notApplied = (h: any) =>
    h.marks.filter((m: any) => m.action === AdminAuditAction.STRIPE_PAID_CHECKOUT_NOT_APPLIED);
  const upserts = (h: any) => h.prisma.tenantSubscription.upsert.mock.calls.map((c: any[]) => c[0]);
  const converted = (h: any) =>
    h.events.emit.mock.calls.filter((c: any[]) => c[1] === BILLING_EVENTS.TRIAL_CONVERTED);
  const stamped = (h: any) =>
    h.tx.tenantSubscription.updateMany.mock.calls.filter(
      (c: any[]) => c[0]?.data && "trialConvertedAt" in c[0].data,
    );
  /** Nothing of the pick's terms was written: not the plan, the snapshot, the pins, the tenant plan or a transition. */
  function expectNothingApplied(h: any) {
    for (const u of upserts(h)) {
      expect(u.update).not.toHaveProperty("planKey");
      expect(u.update).not.toHaveProperty("currentPlan");
      expect(u.update).not.toHaveProperty("basePriceSnapshot");
      expect(u.create.planKey ?? null).toBeNull();
      expect(u.create.basePriceSnapshot ?? null).toBeNull();
    }
    expect(h.tx.tenant.update).not.toHaveBeenCalled();
    expect(h.tx.tenantSubscription.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { planVersionId: expect.anything() } }),
    );
    expect(h.planTransition.onPlanChange).not.toHaveBeenCalled();
    expect(h.mutations.invalidatePlanCaches).not.toHaveBeenCalled();
    expect(h.pricing.resolveCatalogPricing).not.toHaveBeenCalled();
  }

  it.each([
    ["a Pro TRIAL picks Essentials and pays by card", TRIAL],
    ["a trial-expired READ_ONLY business picks Essentials and pays by card", EXPIRED],
  ])(
    "R2 5: %s: the session's plan, version, price and the tenant's plan are written, once",
    async (_n, sub) => {
      const h = setup(sub());
      await (h.svc as any).onCheckoutCompleted(pickSession());
      expect(upserts(h)).toHaveLength(1);
      expect(upserts(h)[0].update).toMatchObject({
        planKey: "CORE",
        currentPlan: "CORE",
        basePriceSnapshot: 199, // the session's quoted price, never the old plan's catalog price
      });
      expect(h.pricing.resolveCatalogPricing).not.toHaveBeenCalled();
      expect(h.tx.tenantSubscription.updateMany).toHaveBeenCalledWith({
        where: { tenantId: "t1" },
        data: { planVersionId: "v14" },
      });
      expect(h.tx.tenant.updateMany).toHaveBeenCalledWith({
        where: { id: "t1" },
        data: { planVersionId: "v14" },
      });
      expect(h.tx.tenant.update).toHaveBeenCalledWith({
        where: { id: "t1" },
        data: { plan: "CORE" },
      });
      // onPlanChange exactly once, from the plan the business is LEAVING, judged on the session's version
      expect(h.planTransition.onPlanChange).toHaveBeenCalledTimes(1);
      expect(h.planTransition.onPlanChange.mock.calls[0][1]).toMatchObject({
        fromPlanKey: "ALL_IN",
        toPlanKey: "CORE",
        toPlanVersionId: "v14",
      });
      expect(h.mutations.inclusionCatalog).toHaveBeenCalledWith("t1", "v14");
      // M1: the caches drop after the commit, and the APPLIED row is written once
      expect(h.mutations.invalidatePlanCaches).toHaveBeenCalledTimes(1);
      expect(h.marks).toHaveLength(1);
      // m3: the trial conversion is stamped and announced exactly once
      expect(stamped(h)).toHaveLength(1);
      expect(converted(h)).toHaveLength(1);
    },
  );

  it("R2 1: a bank debit completed UNPAID links identity and applies none of the pick", async () => {
    const h = setup(TRIAL());
    await (h.svc as any).onCheckoutCompleted(unpaid());
    expect(upserts(h)).toHaveLength(1);
    expect(upserts(h)[0].update).toMatchObject({ stripeSubId: "sub_1", stripeCustomerId: "cus_1" });
    expectNothingApplied(h);
    expect(appliedMarks(h)).toHaveLength(0); // no APPLIED row: "applied" means only that row
    expect(stamped(h)).toHaveLength(0);
    expect(converted(h)).toHaveLength(0);
  });

  it("R2 2: then async_payment_succeeded applies the terms ONCE, though the subscription is already linked", async () => {
    const h = setup(TRIAL());
    await (h.svc as any).onCheckoutCompleted(unpaid());
    h.link();
    await (h.svc as any).onCheckoutCompleted(pickSession());
    const applied = upserts(h).filter((u: any) => u.update.planKey === "CORE");
    expect(applied).toHaveLength(1);
    expect(applied[0].update).toMatchObject({ currentPlan: "CORE", basePriceSnapshot: 199 });
    expect(h.tx.tenant.update).toHaveBeenCalledTimes(1);
    expect(h.planTransition.onPlanChange).toHaveBeenCalledTimes(1);
    expect(h.planTransition.onPlanChange.mock.calls[0][1]).toMatchObject({ fromPlanKey: "ALL_IN" });
    expect(appliedMarks(h)).toHaveLength(1);
    expect(h.mutations.invalidatePlanCaches).toHaveBeenCalledTimes(1);
    expect(converted(h)).toHaveLength(1);
  });

  it("R2 3: the same settled event delivered again applies nothing a second time", async () => {
    const h = setup(TRIAL());
    await (h.svc as any).onCheckoutCompleted(unpaid());
    h.link();
    await (h.svc as any).onCheckoutCompleted(pickSession());
    await (h.svc as any).onCheckoutCompleted(pickSession());
    expect(upserts(h).filter((u: any) => u.update.planKey === "CORE")).toHaveLength(1);
    expect(h.planTransition.onPlanChange).toHaveBeenCalledTimes(1);
    expect(h.tx.tenant.update).toHaveBeenCalledTimes(1);
    expect(appliedMarks(h)).toHaveLength(1);
    expect(h.mutations.invalidatePlanCaches).toHaveBeenCalledTimes(1);
  });

  it("R2 4: a bank debit that FAILS applies nothing; the trial still reads Pro", async () => {
    const h = setup(TRIAL());
    await (h.svc as any).onCheckoutCompleted(unpaid());
    await (h.svc as any).onCheckoutAsyncPaymentFailed(unpaid());
    expectNothingApplied(h);
    // the failure leaves its own notice rows, never an APPLIED row
    expect(h.marks.map((m: any) => m.action)).not.toContain(STRIPE_CHECKOUT_APPLIED_ACTION);
  });

  it("M2: with the config-snapshot flag OFF (the prod default) a paid pick is still applied, and the caches still drop", async () => {
    const h = setup(TRIAL(), { hook: false });
    await (h.svc as any).onCheckoutCompleted(pickSession());
    expect(upserts(h)[0].update).toMatchObject({
      planKey: "CORE",
      currentPlan: "CORE",
      basePriceSnapshot: 199,
    });
    expect(h.tx.tenant.update).toHaveBeenCalledWith({
      where: { id: "t1" },
      data: { plan: "CORE" },
    });
    expect(h.tx.tenantSubscription.updateMany).toHaveBeenCalledWith({
      where: { tenantId: "t1" },
      data: { planVersionId: "v14" },
    });
    expect(h.planTransition.onPlanChange).not.toHaveBeenCalled();
    expect(h.mutations.invalidatePlanCaches).toHaveBeenCalledTimes(1);
    expect(h.marks).toHaveLength(1);
  });

  it("M2 / flag off: an unpaid delivery still writes none of it", async () => {
    const h = setup(TRIAL(), { hook: false });
    await (h.svc as any).onCheckoutCompleted(unpaid());
    expectNothingApplied(h);
  });

  it("R5 / m2: a version unpublished after the pick still completes on its own terms (only the session's version is read)", async () => {
    const h = setup(TRIAL());
    // the REAL inclusion reader over a catalog whose v14 is retired: only that version, by id, is served
    const catalog = {
      getPublishedCatalog: jest
        .fn()
        .mockRejectedValue(new Error("the published catalog must not be read")),
      getVersionForTenant: jest.fn(async (id: string | null) => {
        if (id !== "v14") throw new Error(`unexpected version ${id}`);
        return { id: "v14", status: "ARCHIVED", definitions: [], addonSkus: [] };
      }),
    };
    const real = Object.create(SubscriptionMutationService.prototype) as any;
    real.prisma = {
      tenantSubscription: { findUnique: jest.fn(async () => ({ planVersionId: "v9" })) },
      tenant: { findUnique: jest.fn(async () => ({ planVersionId: "v9" })) },
    };
    real.catalog = catalog;
    h.mutations.inclusionCatalog = (t: string, v?: string) => real.inclusionCatalog(t, v);
    await (h.svc as any).onCheckoutCompleted(pickSession());
    expect(catalog.getVersionForTenant).toHaveBeenCalledWith("v14");
    expect(catalog.getPublishedCatalog).not.toHaveBeenCalled();
    expect(upserts(h)[0].update).toMatchObject({ planKey: "CORE", basePriceSnapshot: 199 });
    expect(notApplied(h)).toHaveLength(0);
  });

  it.each([
    ["no plan version", { ...PICK_META, planVersionId: undefined }],
    ["no price", { ...PICK_META, quotedMonthly: undefined }],
  ])(
    "m1: a marked session with %s is never treated as bodyless: nothing applied, the paid-but-not-applied notice is written",
    async (_n, metadata) => {
      const h = setup(TRIAL());
      await (h.svc as any).onCheckoutCompleted(pickSession({ metadata }));
      expectNothingApplied(h);
      expect(notApplied(h)).toHaveLength(1);
    },
  );

  it("m-1: the bad-terms notice is raised only AFTER the customer check and the APPLIED early return", async () => {
    const bad = { ...PICK_META, planVersionId: undefined };
    // a session for another customer: refused before anything is raised
    const foreign = setup({ ...TRIAL(), stripeCustomerId: "cus_other" });
    await (foreign.svc as any).onCheckoutCompleted(pickSession({ metadata: bad }));
    expect(notApplied(foreign)).toHaveLength(0);
    // a session already APPLIED: an idempotent redelivery raises nothing
    const done = setup(TRIAL());
    done.marks.push({
      entityId: "cs_pick",
      action: STRIPE_CHECKOUT_APPLIED_ACTION,
      entityType: "stripe_checkout_session",
    });
    await (done.svc as any).onCheckoutCompleted(pickSession({ metadata: bad }));
    expect(notApplied(done)).toHaveLength(0);
  });

  it.each([
    ["a quote of 199.00 against a charged 99.00", { metadata: PICK_META }, 9900],
    [
      "invalid terms (no plan version)",
      { metadata: { ...PICK_META, planVersionId: undefined } },
      19900,
    ],
  ])(
    "SA-1325 Q2: a settled bad pick (%s) records not-applied and RETURNS: no link, no conversion, no activation, no APPLIED, no ledger row, no price push",
    async (_n, over, chargedCents) => {
      for (const sub of [TRIAL(), EXPIRED()]) {
        const h = setup(sub);
        h.stripe.getSubscription.mockResolvedValue(stripeSubOf(chargedCents));
        const resync = jest.spyOn(h.svc as any, "resyncPriceAfterCheckout");
        await (h.svc as any).onCheckoutCompleted(pickSession(over));
        expect(notApplied(h)).toHaveLength(1);
        expect(upserts(h)).toHaveLength(0);
        expect(converted(h)).toHaveLength(0);
        expect(stamped(h)).toHaveLength(0);
        expect(h.tx.tenant.updateMany).not.toHaveBeenCalled();
        expect(h.events.emit).not.toHaveBeenCalled();
        expect(
          h.marks.filter((m: any) => m.action === STRIPE_CHECKOUT_APPLIED_ACTION),
        ).toHaveLength(0);
        expect(resync).not.toHaveBeenCalled();
        // the same session redelivered: no second row, still no conversion
        await (h.svc as any).onCheckoutCompleted(pickSession(over));
        expect(notApplied(h)).toHaveLength(1);
        expect(converted(h)).toHaveLength(0);
        expect(h.events.emit).not.toHaveBeenCalled();
      }
    },
  );

  it("R-372 MINOR: a paid pick whose plan change a newer downgrade skipped converts and marks with the plan the business HOLDS", async () => {
    const h = setup(TRIAL());
    h.prisma.tenantFeatureConfigSnapshot.findFirst.mockResolvedValue({ id: "snap_newer" });
    await (h.svc as any).onCheckoutCompleted(pickSession({ created: 1_700_000_000 }));
    expectNothingApplied(h);
    expect(converted(h)).toHaveLength(1);
    expect(converted(h)[0][2]).toEqual({ planKey: "ALL_IN" });
    const applied = h.marks.filter((m: any) => m.action === STRIPE_CHECKOUT_APPLIED_ACTION);
    expect(applied).toHaveLength(1);
    expect(applied[0].meta.toPlanKey).toBe("ALL_IN");
  });

  it("m-5: a quote of 199.00 against a Stripe base item of 99.00 is INVALID: nothing applied, the paid-but-not-applied row is written", async () => {
    const h = setup(TRIAL());
    h.stripe.getSubscription.mockResolvedValue(stripeSubOf(9900));
    await (h.svc as any).onCheckoutCompleted(pickSession());
    expectNothingApplied(h);
    expect(notApplied(h)).toHaveLength(1);
    expect(notApplied(h)[0].meta).toMatchObject({ reason: "pick_price_mismatch" });
    expect(notApplied(h)[0].meta.message).toContain(
      "keeps charging until it is cancelled in Stripe. Apply the plan by hand, or refund the payment, unless it is the payment you recorded.",
    );
    // never re-applied with either figure
    await (h.svc as any).onCheckoutCompleted(pickSession());
    expectNothingApplied(h);
    expect(notApplied(h)).toHaveLength(1);
  });

  it("m-5: an equal amount is applied once, and an add-on item beside the base item is not compared", async () => {
    const h = setup(TRIAL());
    h.stripe.getSubscription.mockResolvedValue(
      stripeSubOf(19900, [
        { id: "si_addon", price: { unit_amount: 5000, metadata: { addonSku: "MSRP" } } },
      ]),
    );
    await (h.svc as any).onCheckoutCompleted(pickSession());
    expect(upserts(h).filter((u: any) => u.update.planKey === "CORE")).toHaveLength(1);
    expect(notApplied(h)).toHaveLength(0);
  });

  it("m-5: a base item whose amount cannot be read is never applied", async () => {
    const h = setup(TRIAL());
    h.stripe.getSubscription.mockResolvedValue({
      ...stripeSubOf(19900),
      items: { data: [{ id: "si_base" }] },
    });
    await (h.svc as any).onCheckoutCompleted(pickSession());
    expectNothingApplied(h);
    expect(notApplied(h)).toHaveLength(1);
  });

  it("a bodyless session (no pick marker) completes exactly as before: catalog price, no pin, no tenant plan write, no cache call", async () => {
    const h = setup(TRIAL());
    await (h.svc as any).onCheckoutCompleted(
      pickSession({ metadata: { tenantId: "t1", planKey: "GROWTH" } }),
    );
    expect(h.pricing.resolveCatalogPricing).toHaveBeenCalled();
    expect(h.tx.tenant.update).not.toHaveBeenCalled();
    expect(upserts(h)[0].update).not.toHaveProperty("currentPlan");
    expect(h.tx.tenantSubscription.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: { planVersionId: expect.anything() } }),
    );
    expect(h.mutations.invalidatePlanCaches).not.toHaveBeenCalled();
  });

  describe("SA-1327: a delayed-method pick's two paid events, in either order, sum to what Stripe bills", () => {
    const ESSENTIALS = { ...PICK_META, planKey: "STARTER", quotedMonthly: "99" };
    const GROWTH = { ...PICK_META, planKey: "CORE", quotedMonthly: "199" };
    const invoice = {
      id: "in_paid",
      amount_paid: 9900,
      customer: "cus_1",
      parent: { subscription_details: { subscription: "sub_1" } },
    };
    /** A stateful row and tenant: every read sees the last write, so the events run in sequence and the ledger can be summed. */
    function ledger(o: {
      planKey: string;
      base: number;
      status: string;
      readOnlyReason?: string | null;
      linked?: boolean;
      hook?: boolean;
      chargedCents: number;
    }) {
      const state = {
        sub: {
          tenantId: "t1",
          planKey: o.planKey,
          basePriceSnapshot: o.base,
          discount: 0,
          couponFull: false,
          stripeSubId: o.linked === false ? null : "sub_1",
          stripeCustomerId: "cus_1",
          trialConvertedAt: null,
          failedPaymentCount: 0,
          cancelAtPeriodEnd: false,
        } as Record<string, unknown>,
        tenant: {
          status: o.status,
          readOnlyReason: o.readOnlyReason ?? null,
          class: "PRODUCTION",
          deletedAt: null,
        },
      };
      const h = setup({ ...state.sub, tenant: state.tenant }, { hook: o.hook });
      const read = async () => ({ ...state.sub, tenant: { ...state.tenant } });
      h.prisma.tenantSubscription.findUnique.mockImplementation(read);
      h.prisma.tenantSubscription.findFirst.mockImplementation(read);
      h.prisma.tenantSubscription.upsert.mockImplementation(async ({ update }: any) => {
        Object.assign(state.sub, update);
        return { ...state.sub };
      });
      h.prisma.tenant.findUnique.mockImplementation(async () => ({
        id: "t1",
        class: "PRODUCTION",
        status: state.tenant.status,
        readOnlyReason: state.tenant.readOnlyReason,
        plan: "ALL_IN",
        planVersionId: "v1",
      }));
      h.tx.tenant.updateMany.mockImplementation(async ({ data }: any) => {
        if (state.tenant.status === "ACTIVE" || data?.status !== "ACTIVE") return { count: 0 };
        state.tenant.status = "ACTIVE";
        state.tenant.readOnlyReason = null;
        return { count: 1 };
      });
      h.stripe.getSubscription.mockResolvedValue(stripeSubOf(o.chargedCents));
      const rows = () =>
        h.events.emit.mock.calls
          .filter((c: any[]) => typeof c[3]?.amountDelta === "number")
          .map((c: any[]) => [c[1], c[3].amountDelta]);
      const sum = () =>
        rows().reduce((t: number, r: any[]) => Math.round((t + r[1]) * 100) / 100, 0);
      const lockedNotices = () =>
        h.marks.filter((m: any) => /PAID_WHILE_LOCKED/i.test(String(m.action)));
      const settle = (meta: Record<string, unknown>) =>
        (h.svc as any).onCheckoutCompleted(pickSession({ metadata: meta }));
      const paid = () => (h.svc as any).onPaymentSucceeded(invoice);
      return { ...h, state, rows, sum, lockedNotices, settle, paid };
    }

    it("1, order A (the settled apply, then the invoice): one +99.00 crossing, no PLAN_CHANGED; the invoice books nothing", async () => {
      const l = ledger({ planKey: "ALL_IN", base: 299, status: "TRIAL", chargedCents: 9900 });
      await l.settle(ESSENTIALS);
      await l.paid();
      expect(l.rows()).toEqual([[BILLING_EVENTS.SUBSCRIPTION_RESUMED, 99]]);
      expect(l.sum()).toBe(99);
    });

    it.each([true, false])(
      "2-4, order B (the invoice, then the settled apply; plan-transition hook %s): +299.00 at the held plan, then PLAN_CHANGED -200.00, once; no locked notice",
      async (hook) => {
        const l = ledger({
          planKey: "ALL_IN",
          base: 299,
          status: "TRIAL",
          chargedCents: 9900,
          hook,
        });
        await l.paid();
        await l.settle(ESSENTIALS);
        expect(l.rows()).toEqual([
          [BILLING_EVENTS.SUBSCRIPTION_RESUMED, 299],
          [BILLING_EVENTS.PLAN_CHANGED, -200],
        ]);
        const changed = l.events.emit.mock.calls.find(
          (c: any[]) => c[1] === BILLING_EVENTS.PLAN_CHANGED,
        );
        expect(changed[2]).toEqual({
          source: "checkout_pick",
          fromPlan: "ALL_IN",
          toPlan: "STARTER",
          checkoutSessionId: "cs_pick",
        });
        expect(l.sum()).toBe(99);
        // 3: the async event redelivered books nothing more
        await l.settle(ESSENTIALS);
        expect(l.sum()).toBe(99);
        // 4: ACTIVE is reinstatable: the activation CAS missing raises no paid-while-locked notice
        expect(l.lockedNotices()).toHaveLength(0);
      },
    );

    it("5: a trial-expired business on Essentials at 99.00 picks Growth at 199.00, order B: +99.00, then +100.00", async () => {
      const l = ledger({
        planKey: "STARTER",
        base: 99,
        status: "READ_ONLY",
        readOnlyReason: "trial_expired",
        chargedCents: 19900,
      });
      await l.paid();
      await l.settle(GROWTH);
      expect(l.rows()).toEqual([
        [BILLING_EVENTS.SUBSCRIPTION_RESUMED, 99],
        [BILLING_EVENTS.PLAN_CHANGED, 100],
      ]);
      expect(l.sum()).toBe(199);
    });

    it("6: a card pick whose invoice arrives before the completion: no reinstatement (not linked yet); the completion books +99.00 once", async () => {
      const l = ledger({
        planKey: "ALL_IN",
        base: 299,
        status: "TRIAL",
        linked: false,
        chargedCents: 9900,
      });
      await l.paid();
      expect(l.rows()).toEqual([]);
      await l.settle(ESSENTIALS);
      expect(l.rows()).toEqual([[BILLING_EVENTS.SUBSCRIPTION_RESUMED, 99]]);
    });

    it("7: a settled bad pick books no ledger row and pushes no price to Stripe", async () => {
      const l = ledger({ planKey: "ALL_IN", base: 299, status: "TRIAL", chargedCents: 19900 });
      const resync = jest.spyOn(l.svc as any, "resyncPriceAfterCheckout");
      await l.settle(ESSENTIALS);
      expect(l.rows()).toEqual([]);
      expect(resync).not.toHaveBeenCalled();
    });
  });

  // SA-1332 R1: while a checkout's link is pending (LINKED written, no APPLIED / UNLINKED yet) its subscription's terms
  // belong to that checkout. The LINKED row comes from the REAL writer (the unpaid completion), never from a fixture.
  describe("SA-1332 R1: a link-pending subscription's terms belong to its checkout", () => {
    const ESSENTIALS = { ...PICK_META, planKey: "STARTER", quotedMonthly: "99" };
    const BODYLESS = (planKey: string) => ({ tenantId: "t1", planKey });
    const PRICE: Record<string, number> = { ALL_IN: 299, STARTER: 99, CORE: 199 };
    const linkedRows = (h: any) => linkMarks(h, STRIPE_CHECKOUT_LINKED_ACTION);
    const unlinkedRows = (h: any) => linkMarks(h, STRIPE_CHECKOUT_UNLINKED_ACTION);
    const pending = (h: any) => isLinkPending(h.prisma as never, "t1", "sub_1");

    it.each([true, false])(
      "W1: an unpaid bank-debit pick completion writes ONE LINKED row in the apply transaction: session, pick, trialAtLink (plan-transition hook %s)",
      async (hook) => {
        const h = setup(TRIAL(), { hook });
        await (h.svc as any).onCheckoutCompleted(unpaid());
        expect(linkedRows(h)).toHaveLength(1);
        expect(linkedRows(h)[0]).toMatchObject({
          tenantId: "t1",
          entityType: STRIPE_CHECKOUT_LINK_ENTITY,
          entityId: "sub_1",
          action: STRIPE_CHECKOUT_LINKED_ACTION,
          meta: {
            sessionId: "cs_pick",
            pick: { planKey: "CORE", planVersionId: "v14", monthly: 199 },
            trialAtLink: true,
          },
        });
        // it is the unpaid link's own row: the APPLIED row is still absent
        expect(appliedMarks(h)).toHaveLength(0);
        expect(await pending(h)).toBe(true);
      },
    );

    it.each([
      ["a TRIAL business", TRIAL, true],
      ["a trial-expired READ_ONLY business", EXPIRED, true],
      ["a business that is not on a trial", () => subOf("ALL_IN", "ACTIVE", null), false],
    ])("W1: trialAtLink for %s is %s", async (_n, sub, trialAtLink) => {
      const h = setup(sub());
      await (h.svc as any).onCheckoutCompleted(unpaid());
      expect(linkedRows(h)).toHaveLength(1);
      expect(linkedRows(h)[0].meta.trialAtLink).toBe(trialAtLink);
    });

    it("W1: a bodyless unpaid session links with no pick", async () => {
      const h = setup(TRIAL());
      await (h.svc as any).onCheckoutCompleted(unpaid({ metadata: BODYLESS("CORE") }));
      expect(linkedRows(h)).toHaveLength(1);
      expect(linkedRows(h)[0].meta).toEqual({
        sessionId: "cs_pick",
        pick: null,
        trialAtLink: true,
      });
    });

    it("W1: a SETTLED (card) completion writes no LINKED row", async () => {
      const h = setup(TRIAL());
      await (h.svc as any).onCheckoutCompleted(pickSession());
      expect(linkedRows(h)).toHaveLength(0);
    });

    it.each([true, false])(
      "W2: a redelivery of the unpaid session leaves ONE LINKED row (plan-transition hook %s)",
      async (hook) => {
        const h = setup(TRIAL(), { hook });
        await (h.svc as any).onCheckoutCompleted(unpaid());
        h.link();
        await (h.svc as any).onCheckoutCompleted(unpaid());
        expect(linkedRows(h)).toHaveLength(1);
      },
    );

    it.each([true, false])(
      "W3: the settled apply (async_payment_succeeded, the paid session) ends the pending link (plan-transition hook %s)",
      async (hook) => {
        const h = setup(TRIAL(), { hook });
        await (h.svc as any).onCheckoutCompleted(unpaid());
        h.link();
        expect(await pending(h)).toBe(true);
        await (h.svc as any).onCheckoutCompleted(pickSession());
        expect(await pending(h)).toBe(false);
      },
    );

    // SA-B MAJOR on #4586: every terminal outcome of a linked session ends its link. The SA-1325 Q2 exit (a settled pick
    // that is INVALID or a price mismatch) stops with no APPLIED row, so it must write UNLINKED, or the subscription stays
    // link-pending for good: every later checkout refused, every price push skipped.
    it("W6: a bank-debit pick LINKED unpaid, then settled with a price mismatch, ends its link: one notice, one UNLINKED", async () => {
      const h = setup(TRIAL());
      await (h.svc as any).onCheckoutCompleted(unpaid());
      h.link();
      expect(await pending(h)).toBe(true);
      // Stripe's base item bills 99.00 against the session's quoted 199.00: the settled delivery is refused unapplied
      h.stripe.getSubscription.mockResolvedValue(stripeSubOf(9900));
      await (h.svc as any).onCheckoutCompleted(pickSession());
      expect(notApplied(h)).toHaveLength(1);
      expect(notApplied(h)[0].meta).toMatchObject({ reason: "pick_price_mismatch" });
      expect(appliedMarks(h)).toHaveLength(0);
      expect(unlinkedRows(h)).toHaveLength(1);
      expect(unlinkedRows(h)[0]).toMatchObject({
        entityType: STRIPE_CHECKOUT_LINK_ENTITY,
        entityId: "sub_1",
        meta: { sessionId: "cs_pick", reason: "pick_price_mismatch" },
      });
      // the gate and self-pay read exactly this: no longer pending [pending forever]
      expect(await pending(h)).toBe(false);
      // and a later price push is no longer held for the link
      const push = await h.svc.pushResolvedPriceToStripe("t1");
      expect(push.reason).not.toBe("subscription_link_pending");
      // a redelivery of the refused session adds no second UNLINKED row
      await (h.svc as any).onCheckoutCompleted(pickSession());
      expect(unlinkedRows(h)).toHaveLength(1);
    });

    // SA-1340: a refused CARD pick (never linked) leaves one inert session UNLINKED row (the handler cannot tell the event
    // type from a bank debit's settle); it ends nothing, as nothing is pending. See "SA-1340 3a / 3b" below.
    it("W6: a CARD pick with a price mismatch (never linked) leaves one inert session UNLINKED row and is not pending", async () => {
      const h = setup(TRIAL());
      h.stripe.getSubscription.mockResolvedValue(stripeSubOf(9900));
      await (h.svc as any).onCheckoutCompleted(pickSession());
      expect(notApplied(h)).toHaveLength(1);
      expect(unlinkedRows(h)).toHaveLength(1);
      expect(unlinkedRows(h)[0].meta).toMatchObject({ sessionId: "cs_pick" });
      expect(await pending(h)).toBe(false);
    });

    it("W4: a failed bank debit writes UNLINKED once, and the link is no longer pending", async () => {
      const h = setup(TRIAL());
      await (h.svc as any).onCheckoutCompleted(unpaid());
      h.link();
      expect(await pending(h)).toBe(true);
      await (h.svc as any).onCheckoutAsyncPaymentFailed(unpaid());
      expect(unlinkedRows(h)).toHaveLength(1);
      expect(unlinkedRows(h)[0]).toMatchObject({
        tenantId: "t1",
        entityType: STRIPE_CHECKOUT_LINK_ENTITY,
        entityId: "sub_1",
        meta: { sessionId: "cs_pick", reason: "async_payment_failed" },
      });
      expect(await pending(h)).toBe(false);
      // the same failure delivered again adds nothing
      await (h.svc as any).onCheckoutAsyncPaymentFailed(unpaid());
      expect(unlinkedRows(h)).toHaveLength(1);
    });

    it("W4: a failed debit for a link that is not pending writes nothing for an activated session, and only its own session's marker for a session never linked (W-1518 LOW-2)", async () => {
      // W-1518 LOW-2 (SA-B 7246164887): a failure that arrives BEFORE its unpaid completion leaves a marker for its own
      // session, so the late completion's LINKED is born ended. It names only that session; nothing else is pending.
      const never = setup(TRIAL());
      await (never.svc as any).onCheckoutAsyncPaymentFailed(unpaid());
      expect(unlinkedRows(never)).toHaveLength(1);
      expect(unlinkedRows(never)[0]).toMatchObject({
        entityType: STRIPE_CHECKOUT_LINK_ENTITY,
        entityId: "sub_1",
        meta: { sessionId: "cs_pick", reason: "async_payment_failed" },
      });
      const settled = setup(TRIAL());
      await (settled.svc as any).onCheckoutCompleted(unpaid());
      settled.link();
      await (settled.svc as any).onCheckoutCompleted(pickSession());
      await (settled.svc as any).onCheckoutAsyncPaymentFailed(unpaid());
      expect(unlinkedRows(settled)).toHaveLength(0);
    });

    // W-1518 LOW-2 (R-387, SA-B 7246164887): Stripe can deliver the failed debit BEFORE the unpaid completion. Today the
    // failure finds nothing pending and writes nothing, the late completion writes LINKED, and nothing ever ends it.
    describe("W-1518 LOW-2: a failure delivered before its unpaid completion", () => {
      it("LOW-2: the failure, then the unpaid completion of the SAME session, is not pending [pending: every later checkout refused as still clearing]", async () => {
        const h = setup(TRIAL());
        await (h.svc as any).onCheckoutAsyncPaymentFailed(unpaid());
        await (h.svc as any).onCheckoutCompleted(unpaid());
        h.link();
        expect(linkedRows(h)).toHaveLength(1);
        expect(await pending(h)).toBe(false);
        const push = await h.svc.pushResolvedPriceToStripe("t1");
        expect(push.reason).not.toBe("subscription_link_pending");
      });

      it("LOW-2 unchanged: the completion, then the failure, is not pending, with one UNLINKED row", async () => {
        const h = setup(TRIAL());
        await (h.svc as any).onCheckoutCompleted(unpaid());
        h.link();
        await (h.svc as any).onCheckoutAsyncPaymentFailed(unpaid());
        expect(unlinkedRows(h)).toHaveLength(1);
        expect(await pending(h)).toBe(false);
      });

      it("LOW-2 unchanged: another session's early failure does not end this session's link", async () => {
        const h = setup(TRIAL());
        await (h.svc as any).onCheckoutAsyncPaymentFailed(unpaid({ id: "cs_other" }));
        await (h.svc as any).onCheckoutCompleted(unpaid());
        h.link();
        expect(unlinkedRows(h).map((r: any) => r.meta.sessionId)).toEqual(["cs_other"]);
        expect(await pending(h)).toBe(true);
      });
    });

    // SA-1340 (R-392 LOW-1, SA-B 7248801676): every terminal outcome of a session ends that session's link, in either
    // event order. The settled refused-pick exit passes `sessionMarker`, like the failed debit, so a refusal delivered
    // BEFORE its unpaid completion leaves a marker for its own session and the late LINKED is born ended. A refused CARD
    // pick (nothing pending) now leaves one inert UNLINKED row: accepted, the handler cannot tell the event type.
    describe("SA-1340: a refused settled pick delivered before its unpaid completion", () => {
      it("SA-1340 1: the refused settle, then the unpaid completion of the SAME session, is not pending, with one refusal notice and one session UNLINKED [pending]", async () => {
        const h = setup(TRIAL());
        h.stripe.getSubscription.mockResolvedValue(stripeSubOf(9900)); // billed 99.00 against the quoted 199.00
        await (h.svc as any).onCheckoutCompleted(pickSession());
        expect(notApplied(h)).toHaveLength(1);
        expect(notApplied(h)[0].meta).toMatchObject({ reason: "pick_price_mismatch" });
        h.stripe.getSubscription.mockResolvedValue(stripeSubOf(19900));
        await (h.svc as any).onCheckoutCompleted(unpaid());
        h.link();
        expect(linkedRows(h)).toHaveLength(1);
        expect(unlinkedRows(h)).toHaveLength(1);
        expect(unlinkedRows(h)[0]).toMatchObject({
          entityType: STRIPE_CHECKOUT_LINK_ENTITY,
          entityId: "sub_1",
          meta: { sessionId: "cs_pick", reason: "pick_price_mismatch" },
        });
        expect(notApplied(h)).toHaveLength(1);
        expect(await pending(h)).toBe(false);
        // later checkouts are not refused as still clearing, and a price push is not held for the link
        const push = await h.svc.pushResolvedPriceToStripe("t1");
        expect(push.reason).not.toBe("subscription_link_pending");
      });

      // SA-1340 2 (unchanged): the completion, then the refused settle, gives one UNLINKED row and not pending. It is
      // the first W6 test above, which asserts exactly that, so it is cited rather than repeated.

      it("SA-1340 3a: a refused CARD pick while ANOTHER session's link is pending ends that link, as before", async () => {
        const h = setup(TRIAL());
        await (h.svc as any).onCheckoutCompleted(unpaid({ id: "cs_other" }));
        h.link();
        expect(await pending(h)).toBe(true);
        h.stripe.getSubscription.mockResolvedValue(stripeSubOf(9900));
        await (h.svc as any).onCheckoutCompleted(pickSession({ id: "cs_card" }));
        expect(notApplied(h)).toHaveLength(1);
        expect(unlinkedRows(h)).toHaveLength(1);
        expect(unlinkedRows(h)[0].meta).toMatchObject({ sessionId: "cs_card" });
        expect(await pending(h)).toBe(false);
      });

      it("SA-1340 3b: a refused CARD pick with nothing pending leaves one inert row, and a NEW session's unpaid completion is still pending [ended by the orphan row]", async () => {
        const h = setup(TRIAL());
        h.stripe.getSubscription.mockResolvedValue(stripeSubOf(9900));
        await (h.svc as any).onCheckoutCompleted(pickSession({ id: "cs_card" }));
        expect(notApplied(h)).toHaveLength(1);
        expect(unlinkedRows(h)).toHaveLength(1);
        expect(unlinkedRows(h)[0].meta).toMatchObject({ sessionId: "cs_card" });
        // the same card session delivered again adds no second row (the refusal's per-session dedupe)
        await (h.svc as any).onCheckoutCompleted(pickSession({ id: "cs_card" }));
        expect(unlinkedRows(h)).toHaveLength(1);
        h.stripe.getSubscription.mockResolvedValue(stripeSubOf(19900));
        await (h.svc as any).onCheckoutCompleted(unpaid({ id: "cs_new" }));
        h.link();
        expect(linkedRows(h)).toHaveLength(1);
        expect(await pending(h)).toBe(true);
      });
    });

    // W-1518 LOW-3 (R-387, SA-B 7246717307): an exit that ends a link is durable. recordCheckoutRefusal swallows a failed
    // write by default, so the refusal row and its UNLINKED were both lost while Stripe got its 200 and never retried.
    describe("W-1518 LOW-3: the two refusals that end a link rethrow a failed write", () => {
      const failOnce = (h: any) => {
        const real = h.prisma.$transaction.getMockImplementation();
        h.prisma.$transaction.mockImplementationOnce(async () => {
          throw new Error("injected: the refusal transaction failed");
        });
        return real;
      };

      it("LOW-3: a failed debit whose refusal write fails throws (Stripe retries); the redelivery writes one refusal and one UNLINKED [a 200 with neither, link pending]", async () => {
        const h = setup(TRIAL());
        await (h.svc as any).onCheckoutCompleted(unpaid());
        h.link();
        failOnce(h);
        await expect((h.svc as any).onCheckoutAsyncPaymentFailed(unpaid())).rejects.toThrow(
          "injected",
        );
        expect(unlinkedRows(h)).toHaveLength(0);
        expect(await pending(h)).toBe(true);
        await (h.svc as any).onCheckoutAsyncPaymentFailed(unpaid());
        expect(linkMarks(h, STRIPE_CHECKOUT_ASYNC_FAILED_ACTION)).toHaveLength(1);
        expect(unlinkedRows(h)).toHaveLength(1);
        expect(await pending(h)).toBe(false);
      });

      it("LOW-3: a settled pick refused unapplied whose refusal write fails throws; the redelivery writes one notice and one UNLINKED [a 200 with neither, link pending]", async () => {
        const h = setup(TRIAL());
        await (h.svc as any).onCheckoutCompleted(unpaid());
        h.link();
        h.stripe.getSubscription.mockResolvedValue(stripeSubOf(9900));
        failOnce(h);
        await expect((h.svc as any).onCheckoutCompleted(pickSession())).rejects.toThrow("injected");
        expect(notApplied(h)).toHaveLength(0);
        expect(unlinkedRows(h)).toHaveLength(0);
        await (h.svc as any).onCheckoutCompleted(pickSession());
        expect(notApplied(h)).toHaveLength(1);
        expect(unlinkedRows(h)).toHaveLength(1);
        expect(await pending(h)).toBe(false);
      });
    });

    describe("W5: a Stripe cancellation ends the pending link", () => {
      const row = {
        tenantId: "t1",
        stripeSubId: "sub_1",
        planKey: "ALL_IN",
        basePriceSnapshot: 299 as any,
        discount: 0 as any,
      };
      it.each(["subscription_deleted", "subscription_canceled", "subscription_canceled_backstop"])(
        "W5: cancelFromStripe (%s) writes UNLINKED once",
        async (reason) => {
          const h = setup(TRIAL());
          h.prisma.auditLog.create.mockImplementation(h.record);
          await (h.svc as any).onCheckoutCompleted(unpaid());
          h.link();
          expect(await pending(h)).toBe(true);
          await (h.svc as any).cancelFromStripe(row, reason);
          expect(unlinkedRows(h)).toHaveLength(1);
          expect(unlinkedRows(h)[0]).toMatchObject({
            tenantId: "t1",
            entityType: STRIPE_CHECKOUT_LINK_ENTITY,
            entityId: "sub_1",
            meta: { reason },
          });
          expect(await pending(h)).toBe(false);
        },
      );

      it("W5: a cancellation of a subscription that is not link-pending writes no UNLINKED row", async () => {
        const h = setup(TRIAL());
        h.prisma.auditLog.create.mockImplementation(h.record);
        await (h.svc as any).cancelFromStripe(row, "subscription_deleted");
        expect(unlinkedRows(h)).toHaveLength(0);
      });

      // W-1518 / SA-1335: ending a pending link lifts a refusal; it is not an automatic lock, so the SA-775 rollout pause
      // does not hold it back. The pause still holds the status, the MRR row and the notice, as before.
      describe("SA-1335: under the rollout pause", () => {
        const pause = (h: any, paused: boolean) => {
          (h.svc as any).autoLocks = { isPaused: jest.fn().mockResolvedValue(paused) };
        };
        const cancelled = (h: any) =>
          [...h.tx.tenant.updateMany.mock.calls, ...h.prisma.tenant.updateMany.mock.calls].filter(
            ([a]: any[]) => a?.data?.status === "CANCELLED",
          );

        it("SA-1335 1: pause on, an ACTIVE production business linked unpaid, then the deletion: one UNLINKED, status held, the cancel recorded as held [no UNLINKED]", async () => {
          const h = setup(subOf("ALL_IN", "ACTIVE", null));
          h.prisma.auditLog.create.mockImplementation(h.record);
          await (h.svc as any).onCheckoutCompleted(unpaid());
          h.link();
          expect(await pending(h)).toBe(true);
          // recordAutoLockSkip claims `billingNotificationLog.createMany` (a NEW claim: count 1), then writes the skip audit row
          const claim = jest.fn().mockResolvedValue({ count: 1 });
          (h.tx as any).billingNotificationLog = { createMany: claim };
          pause(h, true);
          await (h.svc as any).cancelFromStripe(row, "subscription_deleted");
          expect(unlinkedRows(h)).toHaveLength(1);
          expect(unlinkedRows(h)[0]).toMatchObject({
            entityId: "sub_1",
            meta: { reason: "subscription_deleted" },
          });
          // R-391: the held cancel recorded its skip (one claim, one AUTO_LOCK_SKIP audit row, kind stripe_cancelled)
          expect(claim).toHaveBeenCalledTimes(1);
          const skips = h.marks.filter((m: any) => m.action === AUTO_LOCK_SKIP_AUDIT_ACTION);
          expect(skips).toHaveLength(1);
          expect(skips[0]).toMatchObject({
            tenantId: "t1",
            meta: {
              kind: "stripe_cancelled",
              wouldHaveSet: { status: "CANCELLED", from: "ACTIVE" },
            },
          });
          expect(await pending(h)).toBe(false);
          expect(cancelled(h)).toHaveLength(0);
          // the held cancel still records what Stripe said (holdStripeCancel)
          expect(h.prisma.tenantSubscription.update).toHaveBeenCalledWith(
            expect.objectContaining({ data: expect.objectContaining({ cancelAtPeriodEnd: true }) }),
          );
        });

        it("SA-1335 2: pause on, a TRIAL business linked unpaid, then the deletion: one UNLINKED, status unchanged [none]", async () => {
          const h = setup(TRIAL());
          h.prisma.auditLog.create.mockImplementation(h.record);
          await (h.svc as any).onCheckoutCompleted(unpaid());
          h.link();
          pause(h, true);
          await (h.svc as any).cancelFromStripe(row, "subscription_deleted");
          expect(unlinkedRows(h)).toHaveLength(1);
          expect(await pending(h)).toBe(false);
          expect(cancelled(h)).toHaveLength(0);
        });

        it("SA-1335 3: pause on, a subscription never linked unpaid: no UNLINKED row [one]", async () => {
          const h = setup(subOf("ALL_IN", "ACTIVE", null));
          h.prisma.auditLog.create.mockImplementation(h.record);
          pause(h, true);
          await (h.svc as any).cancelFromStripe(row, "subscription_deleted");
          expect(unlinkedRows(h)).toHaveLength(0);
        });

        it("SA-1335 4: pause off: unchanged, one UNLINKED and the business CANCELLED", async () => {
          const h = setup(subOf("ALL_IN", "ACTIVE", null));
          h.prisma.auditLog.create.mockImplementation(h.record);
          await (h.svc as any).onCheckoutCompleted(unpaid());
          h.link();
          pause(h, false);
          await (h.svc as any).cancelFromStripe(row, "subscription_deleted");
          expect(unlinkedRows(h)).toHaveLength(1);
          expect(cancelled(h).length).toBeGreaterThan(0);
        });
      });
    });

    describe("G1 / G2: the two readers switch on, from the real writer's output", () => {
      it("G1: while pending, a self-serve plan change (card-first ON) is refused CHECKOUT_PAYMENT_PROCESSING, never sent to a second checkout", async () => {
        const h = setup(TRIAL());
        await (h.svc as any).onCheckoutCompleted(unpaid());
        h.link();
        const mutations = Object.create(SubscriptionMutationService.prototype) as any;
        mutations.cardFirst = { read: jest.fn().mockResolvedValue("on") };
        mutations.prisma = {
          tenant: {
            findUnique: jest.fn().mockResolvedValue({ status: "TRIAL", readOnlyReason: null }),
          },
          tenantSubscription: {
            findUnique: jest
              .fn()
              .mockResolvedValue({ stripeSubId: "sub_1", externalPayment: false }),
          },
          auditLog: h.prisma.auditLog,
        };
        for (const op of ["subscribe", "upgrade", "downgrade"]) {
          const err = await mutations.enforceCardFirst("t1", op).then(
            () => null,
            (e: unknown) => e,
          );
          expect(err).toBeInstanceOf(ConflictException);
          expect((err as ConflictException).getResponse()).toMatchObject({
            code: API_ERROR_CODES.CHECKOUT_PAYMENT_PROCESSING,
          });
        }
      });

      it("G2: while pending, self-pay eligibility is link_pending", async () => {
        const h = setup(EXPIRED());
        await (h.svc as any).onCheckoutCompleted(unpaid());
        h.link();
        const subscription = new SubscriptionService(
          h.prisma as any,
          {} as any,
          {} as any,
          {} as any,
        );
        const view = await (subscription as any).selfPayOf("t1", {
          ent: { status: "READ_ONLY", readOnlyReason: "trial_expired", planKey: "ALL_IN" },
          sub: { stripeSubId: "sub_1", externalPayment: false, couponFull: false },
          planName: "Pro",
          monthly: 299,
          addons: [],
          alreadyHaveAddonSkus: [],
        });
        expect(view).toMatchObject({ eligible: false, reason: "link_pending" });
      });
    });

    // The price-push guard, through the real writer's LINKED row. A world is one business and its one Stripe subscription,
    // so a fan-out is the same call made on each world's service.
    describe("SA-1332 1-6 (7234990066): no price writer re-prices a link-pending subscription", () => {
      /** A stateful row and tenant (the SA-1327 shape) and a Stripe base item that the push reads and writes. */
      function world(o: { planKey: string; base: number; stripeCents: number; linked?: boolean }) {
        const state = {
          sub: {
            tenantId: "t1",
            planKey: o.planKey,
            basePriceSnapshot: o.base,
            discount: 0,
            couponFull: false,
            stripeSubId: o.linked ? "sub_1" : null, // the first (unpaid) delivery links it
            stripeCustomerId: "cus_1",
            trialConvertedAt: null,
            failedPaymentCount: 0,
            cancelAtPeriodEnd: false,
            priceOverrideMonthly: null as number | null,
          } as Record<string, any>,
          tenant: { status: "TRIAL", readOnlyReason: null, class: "PRODUCTION", deletedAt: null },
        };
        const h = setup({ ...state.sub, tenant: state.tenant });
        const read = async () => ({ ...state.sub, tenant: { ...state.tenant } });
        h.prisma.tenantSubscription.findUnique.mockImplementation(read);
        h.prisma.tenantSubscription.findFirst.mockImplementation(read);
        h.prisma.tenantSubscription.upsert.mockImplementation(async ({ update }: any) => {
          Object.assign(state.sub, update);
          return { ...state.sub };
        });
        h.prisma.tenant.findUnique.mockImplementation(async () => ({
          id: "t1",
          class: "PRODUCTION",
          status: state.tenant.status,
          readOnlyReason: state.tenant.readOnlyReason,
          plan: "ALL_IN",
          planVersionId: "v1",
        }));
        h.tx.tenant.updateMany.mockImplementation(async ({ data }: any) => {
          if (state.tenant.status === "ACTIVE" || data?.status !== "ACTIVE") return { count: 0 };
          state.tenant.status = "ACTIVE";
          state.tenant.readOnlyReason = null;
          return { count: 1 };
        });
        // Stripe: one base item at `cents`; a push rewrites it, a read returns it (so a settle judges what Stripe bills NOW)
        const item = { cents: o.stripeCents };
        h.stripe.getSubscription.mockImplementation(async () => stripeSubOf(item.cents));
        h.stripe.updateSubscription = jest.fn(async (_id: string, p: any) => {
          item.cents = p.items[0].price_data.unit_amount;
          return {};
        });
        const priceOf = (): number =>
          state.sub.priceOverrideMonthly ?? PRICE[state.sub.planKey as string] ?? 0;
        h.pricing.resolveTenantPricing = jest.fn(async () => ({
          planKey: state.sub.planKey,
          planName: String(state.sub.planKey),
          monthly: priceOf(),
          annual: priceOf() * 10,
          source: state.sub.priceOverrideMonthly == null ? "catalog" : "override",
          currency: "usd",
        }));
        h.pricing.checkoutPriceData = jest.fn(async () => ({
          currency: "usd",
          product: "rf_plan_x",
          unit_amount: Math.round(priceOf() * 100),
          recurring: { interval: "month" },
        }));
        const link = (metadata: Record<string, unknown>) =>
          (h.svc as any).onCheckoutCompleted(unpaid({ metadata }));
        const settle = (metadata: Record<string, unknown>) =>
          (h.svc as any).onCheckoutCompleted(pickSession({ metadata }));
        const fanOut = () => h.svc.syncStripeSubscriptionPrice("t1");
        const rows = () =>
          h.events.emit.mock.calls
            .filter((c: any[]) => typeof c[3]?.amountDelta === "number")
            .map((c: any[]) => [c[1], c[3].amountDelta]);
        const sum = () =>
          rows().reduce((t: number, r: any[]) => Math.round((t + r[1]) * 100) / 100, 0);
        return { ...h, state, item, link, settle, fanOut, rows, sum };
      }

      it("1: a catalog fan-out skips a trial that picked Essentials by bank debit (subscription_link_pending, base item unchanged); an applied Pro subscription is still pushed", async () => {
        const w = world({ planKey: "ALL_IN", base: 299, stripeCents: 9900 });
        await w.link(ESSENTIALS);
        const skipped = await w.fanOut();
        expect(skipped).toEqual({ synced: false, reason: "subscription_link_pending" });
        expect(w.stripe.updateSubscription).not.toHaveBeenCalled();
        expect(w.item.cents).toBe(9900); // never rewritten to 299.00
        // an override must still save locally with Stripe untouched: the reason is not a push FAILURE
        expect(isPricePushFailure(skipped)).toBe(false);

        // an applied Pro subscription (linked, then settled), its Stripe item behind the catalog
        const applied = world({ planKey: "ALL_IN", base: 299, stripeCents: 9900 });
        await applied.link(BODYLESS("ALL_IN"));
        await applied.settle(BODYLESS("ALL_IN"));
        applied.item.cents = 27900;
        const pushed = await applied.fanOut();
        expect(pushed).toMatchObject({ synced: true, oldAmount: 279, newAmount: 299 });
        expect(applied.item.cents).toBe(29900);
      });

      it("2: then the debit settles: the pick applies with no price mismatch, and the settle re-sync prices Essentials", async () => {
        const w = world({ planKey: "ALL_IN", base: 299, stripeCents: 9900 });
        await w.link(ESSENTIALS);
        await w.fanOut();
        const resync = jest.spyOn(w.svc, "syncStripeSubscriptionPrice");
        await w.settle(ESSENTIALS);
        expect(notApplied(w)).toHaveLength(0); // never pick_price_mismatch
        expect(w.state.sub.planKey).toBe("STARTER"); // applied, not held on Pro
        expect(upserts(w).filter((u: any) => u.update.planKey === "STARTER")).toHaveLength(1);
        // the settle's own re-sync ran (the link is no longer pending) and prices the plan it applied
        expect(resync).toHaveBeenCalledTimes(1);
        await expect(resync.mock.results[0].value).resolves.toMatchObject({
          synced: true,
          newAmount: 99,
        });
        expect(w.item.cents).toBe(9900);
      });

      it.each([true, false])(
        "3: order B (the invoice pays between the fan-out and the settle; plan-transition hook %s): skipped, then applied at settle, the ledger sum equals Stripe's figure",
        async (hook) => {
          const w = world({ planKey: "ALL_IN", base: 299, stripeCents: 9900 });
          if (!hook) {
            w.planTransition.isEnabled.mockResolvedValue(false);
            w.planTransition.prepare.mockResolvedValue({ enabled: false, planAllows: null });
          }
          await w.link(ESSENTIALS);
          await (w.svc as any).onPaymentSucceeded({
            id: "in_paid",
            amount_paid: 9900,
            customer: "cus_1",
            parent: { subscription_details: { subscription: "sub_1" } },
          });
          const skipped = await w.fanOut();
          expect(skipped).toMatchObject({ synced: false, reason: "subscription_link_pending" });
          await w.settle(ESSENTIALS);
          expect(notApplied(w)).toHaveLength(0);
          expect(w.item.cents).toBe(9900);
          expect(w.sum()).toBe(w.item.cents / 100); // no false mismatch: the ledger holds what Stripe bills
        },
      );

      it("4: a bodyless bank debit link-pending during a fan-out of its own plan: skipped; the settle re-sync pushes the new price", async () => {
        const w = world({ planKey: "ALL_IN", base: 299, stripeCents: 19900 });
        await w.link(BODYLESS("CORE")); // links the plan it names; Stripe bills CORE at 199.00
        expect(w.state.sub.planKey).toBe("CORE");
        PRICE.CORE = 249; // the catalog moves while the debit is in flight
        try {
          const skipped = await w.fanOut();
          expect(skipped).toMatchObject({ synced: false, reason: "subscription_link_pending" });
          expect(w.item.cents).toBe(19900);
          await w.settle(BODYLESS("CORE"));
          expect(w.item.cents).toBe(24900); // the settle re-sync, not the fan-out, moved it
        } finally {
          PRICE.CORE = 199;
        }
      });

      it("5: a custom fee on a link-pending business is stored but not pushed; the settle re-sync pushes the fee", async () => {
        const w = world({ planKey: "ALL_IN", base: 299, stripeCents: 29900 });
        await w.link(BODYLESS("ALL_IN"));
        w.state.sub.priceOverrideMonthly = 149; // staff set the fee while the debit is in flight
        const skipped = await w.fanOut();
        expect(skipped).toMatchObject({ synced: false, reason: "subscription_link_pending" });
        expect(isPricePushFailure(skipped)).toBe(false); // the override saves locally
        expect(w.stripe.updateSubscription).not.toHaveBeenCalled();
        expect(w.item.cents).toBe(29900); // not pushed mid-window
        await w.settle(BODYLESS("ALL_IN"));
        expect(w.item.cents).toBe(14900);
      });

      it("6: an applied subscription and a legacy row with no marker are pushed as today", async () => {
        const legacy = world({ planKey: "ALL_IN", base: 299, stripeCents: 27900, linked: true });
        expect(await legacy.fanOut()).toMatchObject({ synced: true, newAmount: 299 });
        expect(legacy.item.cents).toBe(29900);

        const applied = world({ planKey: "ALL_IN", base: 299, stripeCents: 9900 });
        await applied.link(BODYLESS("ALL_IN"));
        await applied.settle(BODYLESS("ALL_IN"));
        applied.item.cents = 27900;
        expect(await applied.fanOut()).toMatchObject({ synced: true, newAmount: 299 });
        expect(applied.item.cents).toBe(29900);
      });
    });
  });
});

describe("onCheckoutCompleted: the trial conversion stamp (SA-1547 R3)", () => {
  const session = (over: Record<string, unknown> = {}) => ({
    id: "cs_conv",
    metadata: { tenantId: "t1", planKey: "GROWTH" },
    subscription: "sub_1",
    customer: "cus_1",
    payment_status: "paid",
    ...over,
  });
  /** The subscription row the handler reads (its tenant's status rides the same read). */
  const subOf = (status: string, readOnlyReason: string | null) => ({
    tenantId: "t1",
    planKey: "BUSINESS",
    basePriceSnapshot: 349,
    discount: 0,
    stripeSubId: null,
    stripeCustomerId: "cus_1",
    trialConvertedAt: null,
    tenant: { status, readOnlyReason },
  });
  const converted = (events: any) =>
    events.emit.mock.calls.filter((c: any[]) => c[1] === BILLING_EVENTS.TRIAL_CONVERTED);
  /** The conditional stamp writes (L4): updateMany calls that carry trialConvertedAt. */
  const stampWrites = (tx: any): any[] =>
    tx.tenantSubscription.updateMany.mock.calls
      .map((c: any[]) => c[0])
      .filter((a: any) => a?.data && "trialConvertedAt" in a.data);

  it.each([
    ["the plan-transition hook on", true],
    ["the plan-transition hook off", false],
  ])(
    "R3: a trial-expired READ_ONLY business that pays is stamped and TRIAL_CONVERTED is emitted once (%s)",
    async (_name, hook) => {
      const { svc, prisma, tx, events, planTransition } = make({
        transitionCount: 1,
        sub: subOf("READ_ONLY", "trial_expired"),
      });
      planTransition.isEnabled.mockResolvedValue(hook);

      await (svc as any).onCheckoutCompleted(session());

      // L4: the stamp is its own write, conditional on trialConvertedAt IS NULL (never inside the upsert)
      expect(stampWrites(tx)).toHaveLength(1);
      expect(stampWrites(tx)[0].where).toEqual({ tenantId: "t1", trialConvertedAt: null });
      expect(stampWrites(tx)[0].data.trialConvertedAt).toBeInstanceOf(Date);
      expect(prisma.tenantSubscription.upsert.mock.calls[0][0].update).not.toHaveProperty(
        "trialConvertedAt",
      );
      expect(converted(events)).toHaveLength(1);
      expect(converted(events)[0][2]).toEqual({ planKey: "GROWTH" });
    },
  );

  it("a TRIAL business that pays is stamped too", async () => {
    const { svc, tx, events } = make({ transitionCount: 1, sub: subOf("TRIAL", null) });
    await (svc as any).onCheckoutCompleted(session());
    expect(stampWrites(tx)).toHaveLength(1);
    expect(converted(events)).toHaveLength(1);
  });

  it("an ACTIVE business (a renewal-shaped completion) is never stamped and emits no TRIAL_CONVERTED", async () => {
    const { svc, tx, events } = make({ transitionCount: 1, sub: subOf("ACTIVE", null) });
    await (svc as any).onCheckoutCompleted(session());
    expect(stampWrites(tx)).toHaveLength(0);
    expect(converted(events)).toHaveLength(0);
  });

  it("a suspended-and-reinstated business (paid before) is not a trial conversion", async () => {
    const { svc, events } = make({
      transitionCount: 1,
      sub: subOf("SUSPENDED", "overdue_suspended"),
    });
    await (svc as any).onCheckoutCompleted(session());
    expect(converted(events)).toHaveLength(0);
  });

  it("an UNSETTLED session (a bank debit in flight) links but does not stamp: nothing converted yet", async () => {
    const { svc, tx, events } = make({
      transitionCount: 1,
      sub: subOf("READ_ONLY", "trial_expired"),
    });
    await (svc as any).onCheckoutCompleted(session({ payment_status: "unpaid" }));
    expect(stampWrites(tx)).toHaveLength(0);
    expect(converted(events)).toHaveLength(0);
  });

  it("a redelivery of an already-applied session emits nothing (the APPLIED marker is the idempotency key)", async () => {
    const { svc, prisma, tx, events } = make({
      transitionCount: 1,
      sub: subOf("READ_ONLY", "trial_expired"),
    });
    const applied = (args: any) =>
      args?.where?.action === STRIPE_CHECKOUT_APPLIED_ACTION ? { id: "applied" } : null;
    prisma.auditLog.findFirst.mockImplementation(async (args: any) => applied(args));
    tx.auditLog.findFirst.mockImplementation(async (args: any) => applied(args));
    await (svc as any).onCheckoutCompleted(session());
    expect(converted(events)).toHaveLength(0);
  });
  // R-339 H1: the bank-debit settle (async_payment_succeeded) re-enters with the subscription already linked, so
  // "link pending" reads true. That must never turn an already-activated business into a trial conversion.
  describe("H1: an async bank-debit settle for a business that was activated before", () => {
    const linkedSub = (status: string, reason: string | null) => ({
      ...subOf(status, reason),
      stripeSubId: "sub_1", // the session's own subscription is already the stored one (alreadyLinked)
    });
    const withLinkMarker = (h: ReturnType<typeof make>) => {
      const read = async (args: any) =>
        args?.where?.action === STRIPE_CHECKOUT_LINKED_ACTION
          ? { meta: { sessionId: "cs_conv" }, createdAt: new Date(1) }
          : null;
      h.prisma.auditLog.findFirst.mockImplementation(read);
      h.tx.auditLog.findFirst.mockImplementation(read);
    };

    it.each([
      ["SUSPENDED", "overdue_suspended"],
      ["READ_ONLY", "admin_set"],
      ["READ_ONLY", "payment_overdue"],
      ["CANCELLED", "stripe_cancelled"],
    ])("%s (%s): no stamp and no TRIAL_CONVERTED", async (status, reason) => {
      const h = make({ transitionCount: 1, sub: linkedSub(status, reason) });
      withLinkMarker(h);
      await (h.svc as any).onCheckoutCompleted(session());
      expect(stampWrites(h.tx)).toHaveLength(0);
      expect(converted(h.events)).toHaveLength(0);
    });

    it("a real trial conversion settled the same way still stamps once", async () => {
      const h = make({ transitionCount: 1, sub: linkedSub("READ_ONLY", "trial_expired") });
      withLinkMarker(h);
      await (h.svc as any).onCheckoutCompleted(session());
      expect(stampWrites(h.tx)).toHaveLength(1);
      expect(converted(h.events)).toHaveLength(1);
    });
  });

  // R-340 F2: a business whose conversion is already stamped (by subscribe(), or an earlier completion) is never
  // stamped or announced again, even if its status still reads as a trial.
  it("F2: a second completion for an already-stamped business writes no stamp and emits no TRIAL_CONVERTED", async () => {
    const { svc, tx, events } = make({
      transitionCount: 1,
      sub: { ...subOf("READ_ONLY", "trial_expired"), trialConvertedAt: new Date("2026-11-01") },
    });
    await (svc as any).onCheckoutCompleted(session());
    expect(stampWrites(tx)).toHaveLength(0);
    expect(converted(events)).toHaveLength(0);
  });

  // R-339 L4: a concurrent subscribe() may have stamped first; the conditional write then matches no row.
  it("L4: when the conditional stamp matches no row (already stamped), no TRIAL_CONVERTED is emitted", async () => {
    const { svc, tx, events } = make({ transitionCount: 1, sub: subOf("TRIAL", null) });
    // only the stamp loses (the plan CAS above it, on the same mock, still wins)
    tx.tenantSubscription.updateMany.mockImplementation(async (args: any) => ({
      count: args?.data && "trialConvertedAt" in args.data ? 0 : 1,
    }));
    await (svc as any).onCheckoutCompleted(session());
    expect(stampWrites(tx)).toHaveLength(1);
    expect(converted(events)).toHaveLength(0);
  });
});

// W-1464 PR-B (SA-1538 R5): the live-payments wall in front of the billing portal and the Stripe customer create.
describe("W-1464: a business that is not PRODUCTION never reaches Stripe from BillingService", () => {
  const tenantOf = (cls: string | undefined) => ({
    id: "t1",
    slug: "acme",
    ...(cls === undefined ? {} : { class: cls }),
    status: "ACTIVE",
    plan: "STARTER",
    subscription: null,
    config: { businessName: "Acme" },
  });
  const refused = { status: 409, response: { code: "LIVE_PAYMENTS_OFF" } };

  it.each(["TEST", "DEMO", "INTERNAL", undefined])(
    "the billing portal: class %p is refused and no portal session is made",
    async (cls) => {
      const { svc, prisma, stripe } = make();
      prisma.tenant.findUnique.mockResolvedValue(tenantOf(cls));
      await expect(svc.createBillingPortalSession("t1")).rejects.toMatchObject(refused);
      expect(stripe.createBillingPortalSession).not.toHaveBeenCalled();
    },
  );

  it.each(["TEST", "DEMO", "INTERNAL", undefined])(
    "ensureStripeCustomer: class %p is refused and no Stripe customer is created",
    async (cls) => {
      const { svc, prisma, stripe } = make();
      stripe.createCustomer = jest.fn().mockResolvedValue({ id: "cus_new" });
      prisma.user = { findMany: jest.fn().mockResolvedValue([]) }; // the new customer's email read
      prisma.tenant.findUnique.mockResolvedValue(tenantOf(cls));
      prisma.tenantSubscription.findUnique.mockResolvedValue(null);
      await expect(svc.ensureStripeCustomer("t1")).rejects.toMatchObject(refused);
      expect(stripe.createCustomer).not.toHaveBeenCalled();
      expect(prisma.tenantSubscription.upsert).not.toHaveBeenCalled();
    },
  );

  it("guard: PRODUCTION still gets its portal session", async () => {
    const { svc, stripe } = make();
    await expect(svc.createBillingPortalSession("t1")).resolves.toEqual({
      portalUrl: "https://billing.stripe.test/p/session_1",
    });
    expect(stripe.createBillingPortalSession).toHaveBeenCalledTimes(1);
  });
});
