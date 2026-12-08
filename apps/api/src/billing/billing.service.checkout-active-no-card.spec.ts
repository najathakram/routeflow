// `@LeaderCron` wraps every cron tick in a Postgres advisory lock; no database here, so the lock is a pass-through.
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
import { BillingService } from "./billing.service";
import { BILLING_EVENTS } from "./plan-catalog.constants";

/**
 * AUTOPAY-1 PR-A1 (A1.7): "Pay now" on an ACTIVE business with no card is a bodyless checkout. Its completion writes the
 * plan's current catalog price into the snapshot, so when that price moved since the snapshot was taken, the MRR ledger
 * must book the difference once (PLAN_CHANGED, source "checkout_active_no_card"), or the ledger and the snapshot drift.
 * Synthetic tenant `t1` only.
 */
const OLD_BASE = 99;
const NEW_CATALOG = 129;

/** AUTOPAY-1 PR-A1 fix 1: the marker a Pay now session opened under the active_no_card verdict carries (a literal here). */
const PAY_NOW_MARK = { rfPayNow: "active_no_card" };

function harness(o: {
  hook: boolean;
  /** The completed session's metadata (default: a marked bodyless Pay now). */
  meta?: Record<string, string>;
  sub?: Record<string, unknown>;
}) {
  const marks: any[] = [];
  const state = {
    sub: {
      tenantId: "t1",
      planKey: "STARTER",
      basePriceSnapshot: OLD_BASE as number,
      discount: 0,
      couponFull: false,
      stripeSubId: null as string | null,
      stripeCustomerId: "cus_1",
      externalPayment: false,
      trialConvertedAt: null,
      ...o.sub,
    } as Record<string, unknown>,
    tenant: { status: "ACTIVE", readOnlyReason: null, class: "PRODUCTION", deletedAt: null },
  };
  const read = async () => ({ ...state.sub, tenant: { ...state.tenant } });
  const upsert = jest.fn(async ({ update }: any) => {
    Object.assign(state.sub, update);
    return { ...state.sub };
  });
  const find = async ({ where }: any) =>
    marks.find((m) => m.entityId === where.entityId && m.action === where.action) ?? null;
  const record = async ({ data }: any) => {
    marks.push(data);
    return {};
  };
  const tenantRead = async () => ({
    id: "t1",
    plan: "STARTER",
    planVersionId: "v1",
    ...state.tenant,
  });
  // The activation compare-and-swap: the business is already ACTIVE, so it never wins (no reinstatement delta).
  const tenantCas = jest.fn(async ({ data }: any) =>
    state.tenant.status === "ACTIVE" || data?.status !== "ACTIVE" ? { count: 0 } : { count: 1 },
  );
  const tx: any = {
    tenant: {
      update: jest.fn().mockResolvedValue({}),
      updateMany: tenantCas,
      findUniqueOrThrow: jest.fn(async () => ({ deletedAt: null, class: "PRODUCTION" })),
      findUnique: jest.fn(tenantRead),
    },
    tenantAddon: { findMany: jest.fn().mockResolvedValue([]) },
    tenantSubscription: {
      upsert,
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn(read),
    },
    auditLog: { create: jest.fn(record), findFirst: jest.fn(find) },
    $executeRaw: jest.fn().mockResolvedValue(0),
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const prisma: any = {
    forSystem: jest.fn((_r: string, fn: (db: any) => unknown) => fn(prisma)),
    tenant: {
      update: jest.fn().mockResolvedValue({}),
      updateMany: tenantCas,
      findUnique: jest.fn(tenantRead),
    },
    tenantAddon: { findMany: jest.fn().mockResolvedValue([]) },
    user: {
      findFirst: jest.fn().mockResolvedValue({ email: "admin@example.test", username: "admin" }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    emailDelivery: { findMany: jest.fn().mockResolvedValue([]) },
    tenantSubscription: {
      findFirst: jest.fn(read),
      findMany: jest.fn().mockResolvedValue([]),
      findUnique: jest.fn(read),
      update: jest.fn().mockResolvedValue({}),
      upsert,
    },
    auditLog: { create: jest.fn(record), findFirst: jest.fn(find) },
    tenantFeatureConfigSnapshot: { findFirst: jest.fn().mockResolvedValue(null) },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const stripe: any = {
    isConfigured: true,
    getSubscription: jest.fn().mockResolvedValue({
      customer: "cus_1",
      status: "active",
      items: {
        data: [
          {
            id: "si_base",
            price: { unit_amount: NEW_CATALOG * 100 },
            current_period_start: 1_700_000_000,
            current_period_end: 1_702_000_000,
          },
        ],
      },
    }),
    retrieveSubscriptionWithDiscounts: jest
      .fn()
      .mockResolvedValue({ id: "sub_1", status: "active", discounts: [] }),
    previewNextInvoice: jest.fn().mockResolvedValue({
      lines: { has_more: false, data: [] },
      total_discount_amounts: [],
    }),
  };
  const events = { emit: jest.fn().mockResolvedValue({}) } as any;
  const pricing = {
    resolveCatalogPricing: jest
      .fn()
      .mockResolvedValue({ planKey: "STARTER", monthly: NEW_CATALOG }),
  } as any;
  const planTransition = {
    isEnabled: jest.fn().mockResolvedValue(o.hook),
    prepare: jest.fn().mockResolvedValue({ enabled: o.hook, planAllows: null }),
    onPlanChange: jest.fn().mockResolvedValue({ action: "none" }),
    invalidateCaches: jest.fn(),
  } as any;
  const mutations = {
    checkoutAddonLines: jest.fn().mockResolvedValue({ lineItems: [], skus: [] }),
    adoptCheckoutAddons: jest.fn().mockResolvedValue(undefined),
    inclusionCatalog: jest.fn().mockResolvedValue({ addonSkus: [], planNameOf: (k: string) => k }),
    invalidatePlanCaches: jest.fn(),
  } as any;
  const svc = new BillingService(
    prisma,
    stripe,
    { send: jest.fn().mockResolvedValue({}) } as any,
    { invalidate: jest.fn() } as any,
    events,
    pricing,
    {
      notifyCancelled: jest.fn(),
      notifySuspended: jest.fn(),
      notifyCheckoutPlanNotApplied: jest.fn(),
    } as any,
    planTransition,
    mutations,
  );
  // The trailing price / coupon re-sync has its own specs; the ledger is what this one measures.
  jest
    .spyOn(svc as any, "syncStripeSubscriptionPrice")
    .mockResolvedValue({ synced: true, unchanged: true });
  jest.spyOn(svc as any, "syncCoupon").mockResolvedValue(undefined);
  const session = {
    id: "cs_paynow",
    metadata: o.meta ?? { tenantId: "t1", planKey: "STARTER", ...PAY_NOW_MARK },
    subscription: "sub_1",
    customer: "cus_1",
    payment_status: "paid",
  };
  const complete = () => (svc as any).onCheckoutCompleted(session);
  const deltas = () =>
    events.emit.mock.calls
      .filter((c: any[]) => typeof c[3]?.amountDelta === "number")
      .map((c: any[]) => [c[1], c[3].amountDelta]);
  const activeNoCardBooked = () =>
    events.emit.mock.calls.filter(
      (c: any[]) =>
        c[1] === BILLING_EVENTS.PLAN_CHANGED && c[2]?.source === "checkout_active_no_card",
    ).length;
  return { svc, state, events, complete, deltas, activeNoCardBooked };
}

describe("onCheckoutCompleted: Pay now on an ACTIVE business with no card (AUTOPAY-1 PR-A1, A1.7)", () => {
  it.each([true, false])(
    "Pay now on an ACTIVE no-card row whose price moved books the snapshot delta once (plan-transition hook %s)",
    async (hook) => {
      const h = harness({ hook });
      await h.complete();
      // Observed: the bodyless completion moves the snapshot to the plan's current catalog price.
      expect(h.state.sub.basePriceSnapshot).toBe(NEW_CATALOG);
      expect(h.deltas()).toEqual([[BILLING_EVENTS.PLAN_CHANGED, NEW_CATALOG - OLD_BASE]]);
      const changed = h.events.emit.mock.calls.find(
        (c: any[]) => c[1] === BILLING_EVENTS.PLAN_CHANGED,
      );
      expect(changed[2]).toEqual({
        source: "checkout_active_no_card",
        fromPlan: "STARTER",
        toPlan: "STARTER",
        checkoutSessionId: "cs_paynow",
      });
      // a redelivery adds nothing
      await h.complete();
      expect(h.deltas()).toHaveLength(1);
    },
  );

  it("an unchanged price books nothing (a zero delta is never emitted)", async () => {
    const h = harness({ hook: true });
    h.state.sub.basePriceSnapshot = NEW_CATALOG;
    await h.complete();
    expect(h.deltas()).toEqual([]);
  });
});

// AUTOPAY-1 PR-A1 fix 1: only a session the business opened as Pay now under the active_no_card verdict books the move,
// and the session says so (the marker). Row state alone also matches a catch-up checkout and the admin's hosted link.
describe("onCheckoutCompleted: the Pay now marker decides (AUTOPAY-1 PR-A1 fix 1)", () => {
  it("A1.10 a catch-up completion on an ACTIVE no-card row whose price moved books no checkout_active_no_card", async () => {
    const h = harness({
      hook: true,
      meta: { tenantId: "t1", planKey: "STARTER", catchup: "period" },
      sub: { externalPayment: true },
    });
    await h.complete();
    expect(h.activeNoCardBooked()).toBe(0);
  });

  it("A1.11 an unmarked bodyless completion (the admin's hosted link) on the same row books nothing", async () => {
    const h = harness({ hook: true, meta: { tenantId: "t1", planKey: "STARTER" } });
    await h.complete();
    expect(h.activeNoCardBooked()).toBe(0);
    expect(h.deltas()).toEqual([]);
  });

  it("A1.12 a marked session books once even after the switch went off (the completion never reads it); unmarked books 0", async () => {
    // The completion has no switch read: a session opened while the switch was on has taken the money.
    const marked = harness({ hook: false });
    await marked.complete();
    expect(marked.activeNoCardBooked()).toBe(1);
    expect(marked.deltas()).toEqual([[BILLING_EVENTS.PLAN_CHANGED, NEW_CATALOG - OLD_BASE]]);

    const unmarked = harness({ hook: false, meta: { tenantId: "t1", planKey: "STARTER" } });
    await unmarked.complete();
    expect(unmarked.activeNoCardBooked()).toBe(0);
  });
});
