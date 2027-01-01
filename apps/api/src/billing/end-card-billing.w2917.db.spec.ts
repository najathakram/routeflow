/**
 * W-2917 P2 "safe exits", against real Postgres: a business that stops paying by card really stops being charged, and
 * the person's own action (record a payment, end the trial, extend the trial) is never refused for it.
 *
 * Real: every row, lock and transaction, the three doors, the hourly job and Stripe's messages through
 * `handleWebhookEvent`. Stand-in: Stripe itself (`FakeStripe` below keeps subscriptions and pay pages and counts calls).
 * Throwaway `qa-*` tenants only, every row removed in afterAll. The job scans the whole scratch database, so every
 * assertion is scoped to this run's ids.
 */
import { randomUUID } from "crypto";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { ADMIN_AUDIT_ENTITY } from "../platform-admin/audit-actions.constant";
import { PlatformAdminService } from "../platform-admin/platform-admin.service";
import { buildCheckoutHarness } from "../testing/checkout-completed-harness";
import { dropPublishedCatalog, ensurePublishedCatalog } from "../testing/ensure-published-catalog";
import { AddonService } from "./addon.service";
import { BillingCronService } from "./billing-cron.service";
import { BillingEventService } from "./billing-event.service";
import { CatchupCheckoutService } from "./catchup-checkout.service";
import { coveredFromNow } from "./catchup-markers";
import { paidEndFrom } from "./catchup-plan";
import {
  CARD_BILLING_END_ENTITY,
  CARD_BILLING_ENDED_ACTION,
  CARD_BILLING_STILL_TO_END_ACTION,
  STRIPE_CHECKOUT_LINK_ENTITY,
  STRIPE_CHECKOUT_LINKED_ACTION,
  STRIPE_CHECKOUT_UNLINKED_ACTION,
} from "./config-snapshot-audit.constants";
import { EndCardBillingJob } from "./end-card-billing";
import { MrrService } from "./mrr.service";
import { openCheckoutSession } from "./open-checkout-session";
import { PlanCatalogService } from "./plan-catalog.service";
import { ProrationService } from "./proration.service";
import { previewPayments } from "./rf-invoice/rf-invoice-activation-void";
import { isStale, RfInvoiceIssuerService } from "./rf-invoice/rf-invoice-issuer.service";
import { SubscriptionMutationService } from "./subscription-mutation.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { laterPaymentsStop } = require("../../scripts/lib/billing-correct-activation-core.cjs");

const SPEC = "end-card-billing.w2917.db.spec.ts";
const DAY = 86_400_000;
const nowS = () => Math.floor(Date.now() / 1000);

/** Stripe as these doors use it: subscriptions and pay pages by id, an off switch, and a count of every write. */
class FakeStripe {
  isConfigured = true;
  down = false;
  subs = new Map<string, any>();
  pages: any[] = [];
  private call(name: string, fn: (...a: any[]) => unknown) {
    return jest.fn(async (...a: any[]) => {
      if (this.down) throw Object.assign(new Error(`${name}: unreachable`), { statusCode: 500 });
      return fn(...a);
    });
  }
  getSubscription = this.call("retrieve", (id: string) => {
    if (!this.subs.has(id)) throw Object.assign(new Error("gone"), { code: "resource_missing" });
    return this.subs.get(id);
  });
  cancelSubscription = this.call("cancel", (id: string) => {
    const sub = this.subs.get(id);
    if (!sub) throw Object.assign(new Error("gone"), { code: "resource_missing" });
    if (sub.status === "canceled") throw Object.assign(new Error("over"), { statusCode: 400 });
    sub.status = "canceled";
    return sub;
  });
  expire = this.call("expire", (id: string) => {
    this.pages.find((p) => p.id === id)!.status = "expired";
  });
  list = this.call("list", ({ customer, created }: any) => ({
    has_more: false,
    data: this.pages.filter(
      (p) =>
        (!customer || p.customer === customer) &&
        p.created >= (created?.gte ?? 0) &&
        p.created <= (created?.lte ?? Infinity),
    ),
  }));
  updateSubscription = this.call("update", () => ({}));
  create = this.call("create", () => ({ id: "cs_new", url: "https://pay.example.test/c/new" }));
  client = {
    checkout: { sessions: { list: this.list, expire: this.expire, create: this.create } },
    products: {
      retrieve: this.call("product", (id: string) => ({ id, active: true })),
      create: this.call("productCreate", ({ name }: any) => ({ id: `prod_${name}` })),
    },
  };
}

describeDb("W-2917 P2: leaving card billing (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let stripe: FakeStripe;
  let admin: PlatformAdminService;
  let mutations: SubscriptionMutationService;
  let job: EndCardBillingJob;
  let addons: AddonService;
  let harness: ReturnType<typeof buildCheckoutHarness>;
  let createdCatalogId: string | undefined;
  let locksPaused = false;
  const run = randomUUID().slice(0, 8);
  const tenantIds: string[] = [];
  let seq = 0;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
    (prisma as any).forSystem = (_reason: string, fn: (db: unknown) => unknown) => fn(prisma);
    createdCatalogId = await ensurePublishedCatalog(
      prisma,
      {
        plans: [
          { planKey: "STARTER", name: "Starter", monthlyPrice: 99 },
          { planKey: "GROWTH", name: "Growth", monthlyPrice: 249 },
        ],
        addons: [
          { sku: "ACME_EXTRA", name: "Acme extra", monthlyPrice: 15 },
          { sku: "FORECASTING", name: "Acme self-serve", monthlyPrice: 20 },
        ],
      },
      SPEC,
    );
  });

  beforeEach(() => {
    locksPaused = false;
    stripe = new FakeStripe();
    const s = stripe as any;
    const db = prisma as any;
    const events = new BillingEventService(db);
    const catalog = new PlanCatalogService(db);
    const noop: any = { invalidate: jest.fn() };
    const planTransition: any = {
      isEnabled: async () => false,
      prepare: async () => ({ enabled: false, planAllows: null }),
      onPlanChange: async () => ({ action: "none" }),
      transactionOptions: () => undefined,
      invalidateCaches: () => undefined,
    };
    const proration = new ProrationService(db, catalog);
    admin = new PlatformAdminService(
      db,
      {} as any, // jwtService
      {} as any, // config
      {} as any, // emailService
      {} as any, // billingService
      {} as any, // platformPricingService
      catalog,
      proration,
      noop,
      events,
      {} as any, // meterService
      noop,
      { log: jest.fn().mockResolvedValue(undefined) } as any,
      new MrrService(db),
      {} as any, // tenantMirror
      {} as any, // featureOverrides
      planTransition,
      s,
    );
    mutations = new SubscriptionMutationService(
      db,
      catalog,
      proration,
      { getSubscription: jest.fn() } as any,
      noop,
      events,
      noop,
      s,
      {} as any,
      planTransition,
      undefined,
      undefined,
      { isPaused: async () => locksPaused } as any,
    );
    job = new EndCardBillingJob(db, s);
    addons = new AddonService(
      db,
      s,
      noop,
      catalog,
      noop,
      { assertFeatureRequiresMet: async () => undefined } as any,
      events,
      { get: async () => null, getMany: async () => new Map() } as any,
    );
    harness = buildCheckoutHarness({ prisma, catalog, stripe, events });
  });

  afterAll(async () => {
    const where = { tenantId: { in: tenantIds } };
    await prisma.auditLog.deleteMany({ where });
    await prisma.billingEvent.deleteMany({ where });
    await prisma.billingNotificationLog.deleteMany({ where });
    await prisma.tenantAddon.deleteMany({ where });
    await prisma.tenantSubscription.deleteMany({ where });
    await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
    await dropPublishedCatalog(prisma, createdCatalogId);
    await prisma.$disconnect();
    await pool.end();
  });

  /** A business with a Stripe customer; `card` also stores a live subscription, one add-on item riding it. */
  async function business(o: {
    status: TenantStatus;
    card?: boolean;
    trialEndsAt?: Date;
    cls?: TenantClass;
    customer?: boolean;
  }) {
    seq += 1;
    const slug = assertTestTenant(`qa-w2917b-${run}-${seq}`, SPEC);
    const { id } = await prisma.tenant.create({
      data: {
        slug,
        name: slug,
        class: o.cls ?? TenantClass.PRODUCTION,
        status: o.status,
        trialEndsAt: o.trialEndsAt,
      },
    });
    tenantIds.push(id);
    const customer = `cus_w2917b_${run}_${seq}`;
    const subId = `sub_w2917b_${run}_${seq}`;
    const active = o.status === "ACTIVE";
    await prisma.tenantSubscription.create({
      data: {
        tenantId: id,
        planKey: active ? "GROWTH" : null,
        basePriceSnapshot: active ? 249 : null,
        cycle: "MONTHLY",
        periodStart: new Date(Date.now() - 5 * DAY),
        periodEnd: new Date(Date.now() + 25 * DAY),
        stripeCustomerId: o.customer === false ? null : customer,
        stripeSubId: o.card ? subId : null,
      },
    });
    if (o.card) {
      stripe.subs.set(subId, { id: subId, customer, status: "active", items: { data: [] } });
      await prisma.tenantAddon.create({
        data: {
          tenantId: id,
          addonKey: "acme_addon",
          active: true,
          priceSnapshot: 10,
          quantity: 1,
          stripeItemId: `si_${subId}`,
        },
      });
    }
    return { id, customer, subId };
  }

  function page(
    b: { id: string; customer: string },
    status: "open" | "complete",
    o: { sub?: string; created?: number } = {},
  ) {
    const p = {
      id: `cs_w2917b_${run}_${stripe.pages.length}_${b.id.slice(0, 8)}`,
      customer: b.customer,
      status,
      payment_status: status === "complete" ? "paid" : "unpaid",
      url: "https://pay.example.test/c/x",
      created: o.created ?? nowS() - 60,
      expires_at: nowS() + 3600,
      subscription: o.sub ?? null,
      metadata: { tenantId: b.id },
    };
    stripe.pages.push(p);
    return p;
  }

  const record = (id: string, over: Record<string, unknown> = {}) =>
    admin.activateManualSubscription(
      id,
      { plan: "GROWTH", billingPeriodDays: 30, paymentMethod: "CHECK", ...over } as any,
      null,
    ) as Promise<any>;
  const row = (tenantId: string) =>
    prisma.tenantSubscription.findUniqueOrThrow({ where: { tenantId } });
  const statusOf = async (id: string) =>
    (await prisma.tenant.findUniqueOrThrow({ where: { id } })).status;
  const audits = (tenantId: string, action: string, entityType = CARD_BILLING_END_ENTITY) =>
    prisma.auditLog.count({ where: { tenantId, entityType, action } });
  const stillOpen = async (tenantId: string) =>
    (await audits(tenantId, CARD_BILLING_STILL_TO_END_ACTION)) -
    (await audits(tenantId, CARD_BILLING_ENDED_ACTION));
  const mrrBooked = async (tenantId: string) =>
    (await prisma.billingEvent.findMany({ where: { tenantId } }))
      .map((e) => Number(e.amountDelta ?? 0))
      .filter((n) => n !== 0);
  const stripeSaysDeleted = (b: { customer: string; subId: string }) =>
    harness.billing.handleWebhookEvent({
      id: `evt_del_${b.subId}`,
      type: "customer.subscription.deleted",
      data: { object: { id: b.subId, customer: b.customer, status: "canceled" } },
    });

  describe("record a payment", () => {
    it("closes the open pay page once, and never another business's page or card", async () => {
      const b = await business({ status: "TRIAL" });
      const other = await business({ status: "ACTIVE", card: true });
      const mine = page(b, "open");
      const theirs = page(other, "open");
      const r = await record(b.id);
      expect(stripe.expire.mock.calls).toEqual([[mine.id]]);
      expect(r.cardBillingEnded).toBe(false);
      expect(theirs.status).toBe("open");
      expect(stripe.subs.get(other.subId).status).toBe("active");
      expect((await row(other.id)).stripeSubId).toBe(other.subId);
      expect(await mrrBooked(b.id)).toEqual([249]);
    });

    it("ends a live card subscription once, and Stripe's later message leaves the business ACTIVE with its period", async () => {
      const b = await business({ status: "ACTIVE", card: true });
      const r = await record(b.id);
      expect(r.cardBillingEnded).toBe(true);
      expect(stripe.cancelSubscription).toHaveBeenCalledTimes(1);
      expect(stripe.cancelSubscription).toHaveBeenCalledWith(
        b.subId,
        { prorate: false, invoice_now: false },
        { idempotencyKey: expect.stringContaining(b.subId) },
      );
      await stripeSaysDeleted(b);
      expect(await statusOf(b.id)).toBe("ACTIVE");
      const after = await row(b.id);
      expect(after).toMatchObject({ stripeSubId: null, externalPayment: true });
      expect(after.periodEnd).toEqual(r.periodEnd);
      expect(await mrrBooked(b.id)).toEqual([]); // it was paying and it still is
      const addon = await prisma.tenantAddon.findFirstOrThrow({ where: { tenantId: b.id } });
      expect(addon).toMatchObject({ active: true, stripeItemId: null });
      expect(Number(addon.priceSnapshot)).toBe(10);
      expect(await stillOpen(b.id)).toBe(0);
      // a second plain save, and a different second payment, both go through and end nothing twice
      expect((await record(b.id)).repeated).toBe(true);
      expect((await record(b.id, { paymentRef: "CHK-2" })).status).toBe("ACTIVE");
      expect(stripe.cancelSubscription).toHaveBeenCalledTimes(1);
    });

    it("two taps at once end the card once", async () => {
      const b = await business({ status: "ACTIVE", card: true });
      const rs = await Promise.all([record(b.id), record(b.id)]);
      expect(rs.filter((r) => r.repeated)).toHaveLength(1);
      expect(stripe.cancelSubscription).toHaveBeenCalledTimes(1);
      expect(await audits(b.id, CARD_BILLING_ENDED_ACTION)).toBe(1);
    });

    it("Stripe down: the payment is recorded, one row stays open, the next run ends it, the run after does nothing", async () => {
      const b = await business({ status: "ACTIVE", card: true });
      stripe.down = true;
      const r = await record(b.id);
      expect(r).toMatchObject({ status: "ACTIVE", cardBillingEnded: "pending" });
      expect(await stillOpen(b.id)).toBe(1);
      await job.endCardBilling();
      expect(await stillOpen(b.id)).toBe(1);
      stripe.down = false;
      stripe.cancelSubscription.mockClear();
      await job.endCardBilling();
      expect(stripe.subs.get(b.subId).status).toBe("canceled");
      expect(await stillOpen(b.id)).toBe(0);
      await job.endCardBilling();
      expect(stripe.cancelSubscription.mock.calls.filter((c) => c[0] === b.subId)).toHaveLength(1);
    });

    it("a retry never touches a page or a card the business chose after the action", async () => {
      const b = await business({ status: "TRIAL", card: true });
      stripe.down = true;
      await mutations.cancel(b.id);
      stripe.down = false;
      const later = page(b, "open", { created: nowS() + 120 });
      const newSub = `${b.subId}_new`;
      stripe.subs.set(newSub, { id: newSub, status: "active" });
      page(b, "complete", { created: nowS() + 60, sub: newSub });
      await prisma.tenantSubscription.update({
        where: { tenantId: b.id },
        data: { stripeSubId: newSub },
      });
      await job.endCardBilling();
      expect(stripe.subs.get(b.subId).status).toBe("canceled");
      expect(later.status).toBe("open");
      expect(stripe.subs.get(newSub).status).toBe("active");
      expect((await row(b.id)).stripeSubId).toBe(newSub);
    });

    it("a page paid just before is ended too, and its late message applies nothing", async () => {
      const b = await business({ status: "TRIAL" });
      const sub = `${b.subId}_paid`;
      stripe.subs.set(sub, {
        id: sub,
        customer: b.customer,
        status: "active",
        items: { data: [] },
      });
      const paid = page(b, "complete", { sub });
      expect((await record(b.id)).cardBillingEnded).toBe("payment_started");
      expect(stripe.subs.get(sub).status).toBe("canceled");
      await harness.complete(paid);
      expect(await row(b.id)).toMatchObject({ stripeSubId: null, externalPayment: true });
      expect(await mrrBooked(b.id)).toEqual([249]);
    });

    it.each([false, true])(
      "a paid page whose message never came, found by the recovery job after a check: nothing is applied (Stripe down at the check: %s)",
      async (down) => {
        jest.useFakeTimers({
          now: new Date("2027-01-10T08:00:00.000Z"), // a page from after the job's release
          doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"],
        });
        try {
          const b = await business({ status: "TRIAL" });
          const sub = `${b.subId}_paid`;
          stripe.subs.set(sub, {
            id: sub,
            customer: b.customer,
            status: "active",
            items: { data: [] },
          });
          page(b, "complete", { sub });
          stripe.down = down;
          await record(b.id);
          stripe.down = false;
          await harness.billing.reconcileFinishedCheckouts();
          await job.endCardBilling();
          await harness.billing.reconcileFinishedCheckouts();
          expect(stripe.subs.get(sub).status).toBe("canceled");
          expect(await statusOf(b.id)).toBe("ACTIVE");
          expect(await row(b.id)).toMatchObject({ stripeSubId: null, externalPayment: true });
          expect(await mrrBooked(b.id)).toEqual([249]);
          const told = await prisma.auditLog.findMany({
            where: { tenantId: b.id, action: { startsWith: "STRIPE_" } },
          });
          // one staff notice, however often the job runs: already cancelled, or judged a second payment and cancelled
          const notices = told.flatMap((n) => (n.meta as any)?.message ?? []);
          // staff may have recorded this very payment: never told to give it back without saying so
          expect(notices.join(" ")).toContain("unless it is the payment you recorded.");
          expect(notices).toEqual([
            expect.stringContaining(
              down ? "Activated by hand after this pay page was opened." : "was NOT applied",
            ),
          ]);
        } finally {
          jest.useRealTimers();
        }
      },
    );

    it("the same day, a plan change still goes through (the page behind the ended card is not 'in progress')", async () => {
      const b = await business({ status: "ACTIVE", card: true });
      page(b, "complete", { sub: b.subId });
      await record(b.id, { plan: "STARTER" });
      stripe.list.mockClear();
      await expect(
        admin.updatePlan(b.id, { plan: "GROWTH", reason: "asked" } as any, null),
      ).resolves.toMatchObject({ id: b.id });
      expect(stripe.list).toHaveBeenCalled(); // the pay pages were read
    });

    it.each([false, true])(
      "a bank payment still clearing is told to staff, also when Stripe is down (%p)",
      async (down) => {
        const b = await business({ status: "TRIAL", card: true });
        await prisma.auditLog.create({
          data: {
            tenantId: b.id,
            entityType: STRIPE_CHECKOUT_LINK_ENTITY,
            entityId: b.subId,
            action: STRIPE_CHECKOUT_LINKED_ACTION,
            meta: { sessionId: `cs_clearing_${b.subId}` },
          },
        });
        stripe.down = down;
        expect((await record(b.id)).cardBillingEnded).toBe("payment_started");
        expect(await stillOpen(b.id)).toBe(down ? 1 : 0);
      },
    );

    it.each([true, false])(
      "Enable add-on with a price still saves after a check, billed by hand (had a card: %p)",
      async (card) => {
        const b = await business({ status: "ACTIVE", card });
        await record(b.id);
        await addons.enableAddon(b.id, "ACME_EXTRA", "price_acme");
        const added = await prisma.tenantAddon.findFirstOrThrow({
          where: { tenantId: b.id, sku: "ACME_EXTRA" },
        });
        expect(added).toMatchObject({ active: true, stripeItemId: null });
        expect(Number(added.priceSnapshot)).toBe(15);
        expect((await mrrBooked(b.id)).at(-1)).toBe(15);
        const due = await prisma.auditLog.findMany({
          where: { tenantId: b.id, action: "ADDON_MANUAL_INVOICE_DUE" },
        });
        expect(due.map((n) => (n.meta as any).sku)).toContain("ACME_EXTRA");
        // off and on again: a second plain save goes through too
        await addons.disableAddon(b.id, "ACME_EXTRA");
        await addons.enableAddon(b.id, "ACME_EXTRA", "price_acme");
      },
    );

    it("the same check again with its reference corrected says nothing about the card payment that was right", async () => {
      const b = await business({ status: "ACTIVE", card: true });
      page(b, "complete", { sub: b.subId }); // applied: it is the stored subscription
      expect((await record(b.id, { paymentRef: "CHK-1" })).cardBillingEnded).toBe(true);
      expect((await record(b.id, { paymentRef: "CHK-2" })).cardBillingEnded).toBe(true);
    });

    it("no card and no Stripe customer: exactly as before, Stripe is not asked", async () => {
      const b = await business({ status: "TRIAL", customer: false });
      expect((await record(b.id)).cardBillingEnded).toBe(false);
      expect(stripe.list).not.toHaveBeenCalled();
      expect(await audits(b.id, CARD_BILLING_STILL_TO_END_ACTION)).toBe(0);
    });
  });

  describe("end the trial", () => {
    it("with a bank payment under way: the subscription is ended, the link is over, the business stays read-only", async () => {
      const b = await business({ status: "TRIAL", card: true });
      await prisma.auditLog.create({
        data: {
          tenantId: b.id,
          entityType: STRIPE_CHECKOUT_LINK_ENTITY,
          entityId: b.subId,
          action: STRIPE_CHECKOUT_LINKED_ACTION,
          meta: { sessionId: `cs_link_${b.subId}` },
        },
      });
      expect(await mutations.cancel(b.id)).toEqual({ cancelled: "trial" });
      expect(stripe.cancelSubscription).toHaveBeenCalledTimes(1);
      expect((await row(b.id)).stripeSubId).toBeNull();
      expect(await audits(b.id, STRIPE_CHECKOUT_UNLINKED_ACTION, STRIPE_CHECKOUT_LINK_ENTITY)).toBe(
        1,
      );
      await stripeSaysDeleted(b);
      expect(await statusOf(b.id)).toBe("READ_ONLY");
      expect(await mutations.cancel(b.id)).toEqual({ cancelled: "already_read_only" });
      expect(stripe.cancelSubscription).toHaveBeenCalledTimes(1);
    });

    it("closes an open pay page", async () => {
      const b = await business({ status: "TRIAL" });
      const p = page(b, "open");
      await mutations.cancel(b.id);
      expect(stripe.expire.mock.calls).toEqual([[p.id]]);
    });

    it("a page paid before, whose message was applied while Stripe did not answer us, is a paying business: never ended", async () => {
      const b = await business({ status: "TRIAL" });
      const sub = `${b.subId}_applied`;
      stripe.subs.set(sub, { id: sub, customer: b.customer, status: "active" });
      page(b, "complete", { sub });
      stripe.down = true;
      await mutations.cancel(b.id);
      stripe.down = false;
      await prisma.tenantSubscription.update({
        where: { tenantId: b.id },
        data: { stripeSubId: sub },
      });
      await job.endCardBilling();
      expect(stripe.subs.get(sub).status).toBe("active");
      expect((await row(b.id)).stripeSubId).toBe(sub);
      expect(await stillOpen(b.id)).toBe(0);
    });

    it("a bank payment that settles before the job runs is a paying business: never ended", async () => {
      const b = await business({ status: "TRIAL", card: true });
      const paid = page(b, "complete", { sub: b.subId });
      Object.assign(paid.metadata, { planKey: "GROWTH" }); // as every real pay page names its plan
      stripe.down = true;
      await mutations.cancel(b.id);
      expect(await stillOpen(b.id)).toBe(1);
      stripe.down = false;
      await harness.complete(paid);
      await job.endCardBilling();
      expect(stripe.subs.get(b.subId).status).toBe("active");
      expect(await row(b.id)).toMatchObject({ stripeSubId: b.subId });
      expect(await statusOf(b.id)).toBe("ACTIVE");
      expect(await mrrBooked(b.id)).toEqual([259]); // the plan and its $10 add-on, once
      expect(await stillOpen(b.id)).toBe(0);
    });

    it("while automatic locks are paused the trial goes on, and the card is still ended", async () => {
      locksPaused = true;
      const b = await business({ status: "TRIAL", card: true });
      expect(await mutations.cancel(b.id)).toEqual({ cancelled: "trial_recorded" });
      expect(stripe.subs.get(b.subId).status).toBe("canceled");
      expect(await statusOf(b.id)).toBe("TRIAL");
      expect(await stillOpen(b.id)).toBe(0);
    });

    it("Stripe down: the trial ends anyway and the job finishes", async () => {
      const b = await business({ status: "TRIAL", card: true });
      stripe.down = true;
      expect(await mutations.cancel(b.id)).toEqual({ cancelled: "trial" });
      expect(await stillOpen(b.id)).toBe(1);
      stripe.down = false;
      await job.endCardBilling();
      expect(stripe.subs.get(b.subId).status).toBe("canceled");
    });
  });

  it("Enable add-on with a price just after End trial still saves, on and unbilled until they pay", async () => {
    const b = await business({ status: "TRIAL", card: true });
    await mutations.cancel(b.id);
    await addons.enableAddon(b.id, "ACME_EXTRA", "price_acme");
    const added = await prisma.tenantAddon.findFirstOrThrow({
      where: { tenantId: b.id, sku: "ACME_EXTRA" },
    });
    expect(added).toMatchObject({ active: true, stripeItemId: null });
    expect(Number(added.priceSnapshot)).toBe(0);
    await addons.enableAddon(b.id, "FORECASTING", "price_acme"); // self-serve: the next checkout bills it, so no notice
    // only staff can grant ACME_EXTRA, so no checkout bills it: they are told to invoice it, at the catalog price
    const due = await prisma.auditLog.findMany({
      where: { tenantId: b.id, action: "ADDON_MANUAL_INVOICE_DUE" },
    });
    expect(due.map((n) => n.meta)).toEqual([
      expect.objectContaining({ sku: "ACME_EXTRA", monthlyPrice: 15, quantity: 1, kind: "add" }),
    ]);
    await addons.disableAddon(b.id, "ACME_EXTRA");
    await addons.enableAddon(b.id, "ACME_EXTRA", "price_acme");
  });

  describe("extend the trial", () => {
    const daysFromNow = (d: Date | null) => (d!.getTime() - Date.now()) / DAY;

    it.each([
      ["10 days left + 7 = 17", 10, 17],
      ["ended 3 days ago + 7 = 7 from now", -3, 7],
    ])("%s", async (_n, left, want) => {
      const b = await business({
        status: "TRIAL",
        trialEndsAt: new Date(Date.now() + left * DAY),
      });
      const r = await admin.extendTrial(b.id, 7);
      expect(daysFromNow(r.trialEndsAt)).toBeCloseTo(want, 2);
    });

    it("closes the open pay page; a stored subscription and a page already paid stay", async () => {
      const b = await business({ status: "TRIAL", card: true });
      const p = page(b, "open");
      const sub = `${b.subId}_paid`;
      stripe.subs.set(sub, { id: sub, status: "active" });
      page(b, "complete", { sub });
      await admin.extendTrial(b.id, 7);
      expect(stripe.expire.mock.calls).toEqual([[p.id]]);
      expect(stripe.cancelSubscription).not.toHaveBeenCalled();
      expect((await row(b.id)).stripeSubId).toBe(b.subId);
    });

    it("an ACTIVE business is still refused, and nothing is closed", async () => {
      const b = await business({ status: "ACTIVE", card: true });
      page(b, "open");
      await expect(admin.extendTrial(b.id, 7)).rejects.toMatchObject({ status: 409 });
      expect(stripe.expire).not.toHaveBeenCalled();
    });
  });

  describe("a new pay page the same day", () => {
    const openPage = (b: { id: string; customer: string }) =>
      openCheckoutSession({ prisma: prisma as any, stripe: stripe as any }, {
        tenantId: b.id,
        customerId: b.customer,
        surface: "TENANT_SELF",
        readOffer: async () => ({
          terms: {
            planKey: "GROWTH",
            unitAmount: 24900,
            addonSkus: [],
            addonLines: [],
            anchorAt: new Date("2027-01-01T12:00:00.000Z"),
          },
          params: { mode: "subscription", metadata: { tenantId: b.id } },
        }),
      } as any);

    it("opens after the card subscription behind the last page was ended", async () => {
      const b = await business({ status: "TRIAL", card: true });
      page(b, "complete", { sub: b.subId });
      await mutations.cancel(b.id);
      await expect(openPage(b)).resolves.toMatchObject({ sessionId: "cs_new" });
    });

    it("opens after a page that was paid but not applied yet was ended", async () => {
      const b = await business({ status: "TRIAL" });
      const sub = `${b.subId}_paid`;
      stripe.subs.set(sub, { id: sub, customer: b.customer, status: "active" });
      page(b, "complete", { sub });
      await mutations.cancel(b.id);
      await expect(openPage(b)).resolves.toMatchObject({ sessionId: "cs_new" });
    });

    it("still says payment in progress for a page nobody ended", async () => {
      const b = await business({ status: "TRIAL" });
      page(b, "open");
      await mutations.cancel(b.id);
      page(b, "complete", { sub: `${b.subId}_later` });
      await expect(openPage(b)).rejects.toMatchObject({
        response: { code: API_ERROR_CODES.CHECKOUT_PAYMENT_IN_PROGRESS },
      });
      expect(stripe.create).not.toHaveBeenCalled();
    });
  });

  describe("Create link after a check, for a business whose card was ended", () => {
    const createLinkCheck = (id: string) => (harness.billing as any).assertCheckoutAllowed(id);
    const catchup = (id: string) =>
      new CatchupCheckoutService(
        prisma as any,
        stripe as any,
        {
          scheduledPrice: jest.fn(async () => null),
          resolveTenantPricing: async () => ({
            planKey: "GROWTH",
            monthly: 249,
            source: "catalog",
          }),
          checkoutPriceData: async () => ({ currency: "usd", unit_amount: 24900 }),
        } as any,
        { checkoutAddonLines: async () => ({ lineItems: [], skus: [], invalid: [] }) } as any,
        {} as any,
        harness.billing,
      ).plan(id);

    /** Presses Create link and returns the body Stripe was asked to open. */
    const pressCreateLink = async (id: string) => {
      Object.assign((harness.billing as any).pricing, {
        scheduledPrice: jest.fn(async () => null),
        resolveTenantPricing: async () => ({
          planKey: "GROWTH",
          planName: "Growth",
          monthly: 249,
        }),
        checkoutPriceData: async () => ({
          currency: "usd",
          unit_amount: 24900,
          recurring: { interval: "month" },
        }),
      });
      await harness.billing.createCheckoutSession(id, { surface: "ADMIN_LINK" } as any);
      return (stripe.create.mock.calls.at(-1) as any[])[0];
    };
    const onDate = async (iso: string, fn: () => Promise<void>) => {
      jest.useFakeTimers({
        now: new Date(iso),
        doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"],
      });
      try {
        await fn();
      } finally {
        jest.useRealTimers();
      }
    };
    const day = (epochS: number) => new Date(epochS * 1000).toISOString();
    const expectNothingBefore = (params: any, firstCharge: string) => {
      expect(day(params.subscription_data.trial_end)).toBe(firstCharge);
      expect(params.subscription_data).not.toHaveProperty("billing_cycle_anchor");
      expect(params.subscription_data).not.toHaveProperty("proration_behavior");
      // a line that does not recur would be charged today, trial or not
      expect(params.line_items.every((l: any) => l.price_data.recurring)).toBe(true);
    };

    // On December 23: what the check paid is never charged again, so the invoiced-by-hand link is the one offered.
    it.each([
      [90, "2027-04-01", 7363],
      [365, "2028-01-01", 7363],
    ])(
      "a check for %i days on a live card: the first full charge is %s",
      async (days, firstFull, stubCents) => {
        jest.useFakeTimers({
          now: new Date("2026-12-23T08:00:00.000Z"),
          doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"],
        });
        try {
          const b = await business({ status: "ACTIVE", card: true });
          await prisma.tenantAddon.deleteMany({ where: { tenantId: b.id } });
          await record(b.id, { billingPeriodDays: days });
          const r = await catchup(b.id);
          expect(r).toMatchObject({ hasStripeSubscription: false, eligible: true, ineligible: [] });
          const plan = r.plan as any;
          expect(plan.trialEndAt.toISOString().slice(0, 10)).toBe(firstFull);
          expect(plan.stub.totalCents).toBe(stubCents);
        } finally {
          jest.useRealTimers();
        }
      },
    );

    it("check, card, check: no invoiced-by-hand plan is possible, so the ordinary link is offered and opens", async () => {
      // a fixed day: on the real clock the pay page is refused in the 91 minutes before a 1st (checkout-anchor.ts)
      await onDate("2026-12-23T08:00:00.000Z", async () => {
        const b = await business({ status: "ACTIVE", card: true });
        await record(b.id);
        // that check was for October; since then they paid by card again, and that card is over at Stripe
        for (const m of await prisma.auditLog.findMany({
          where: {
            tenantId: b.id,
            action: { in: ["TENANT_MANUAL_ACTIVATION_MARKER", "TENANT_SUBSCRIPTION_ACTIVATED"] },
          },
        }))
          await prisma.auditLog.update({
            where: { id: m.id },
            data: {
              createdAt: new Date(Date.now() - 80 * DAY),
              meta: {
                ...(m.meta as object),
                periodStart: new Date(Date.now() - 80 * DAY).toISOString(),
                periodEnd: new Date(Date.now() - 50 * DAY).toISOString(),
              },
            },
          });
        await prisma.tenantSubscription.update({
          where: { tenantId: b.id },
          data: {
            stripeSubId: b.subId,
            externalPayment: false,
            periodEnd: new Date(Date.now() + 5 * DAY),
          },
        });
        await record(b.id, { paymentRef: "CHK-LATER", billingPeriodDays: 45 });
        expect((await row(b.id)).stripeSubId).toBeNull();
        const r = await catchup(b.id);
        expect(r.plan).toEqual({ ok: false, reason: "paid_after_gap" });
        expect(r.hasStripeSubscription).toBe(true);
        await expect(createLinkCheck(b.id)).resolves.toBeUndefined();
        const paidThrough = (await row(b.id)).periodEnd!;
        const { trial_end } = (await pressCreateLink(b.id)).subscription_data;
        expect(trial_end * 1000).toBeGreaterThan(paidThrough.getTime() - DAY / 2); // a 1st is a 1st from noon
      });
    });

    describe("the ordinary link takes the card today and charges nothing before what was paid runs out", () => {
      /** The business finishes that page: the card is stored, nothing is due today, and Stripe says so twice. */
      const finish = async (
        b: { customer: string; subId: string },
        params: any,
        beforeWeHear?: () => Promise<unknown>,
      ) => {
        const sub = `${b.subId}_new`;
        const { trial_end, billing_cycle_anchor } = params.subscription_data;
        const period = {
          current_period_start: nowS(),
          current_period_end: trial_end ?? billing_cycle_anchor,
        };
        stripe.subs.set(sub, {
          id: sub,
          customer: b.customer,
          status: trial_end ? "trialing" : "active",
          trial_end,
          start_date: nowS(),
          items: { data: [{ id: `si_${sub}`, price: { unit_amount: 24900 }, ...period }] },
        });
        const session = {
          id: `cs_${sub}`,
          customer: b.customer,
          subscription: sub,
          status: "complete",
          payment_status: trial_end ? "no_payment_required" : "paid",
          amount_total: trial_end ? 0 : 23300,
          created: nowS(),
          metadata: params.metadata,
        };
        stripe.pages.push(session);
        await beforeWeHear?.();
        await harness.complete(session);
        await harness.complete(session);
        return sub;
      };
      it("a 90-day check, an add-on only staff can grant still on", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await record(b.id, { billingPeriodDays: 90 });
          expect((await catchup(b.id)).ineligible).toContain("billable_addon_not_card_billable");
          const params = await pressCreateLink(b.id);
          expectNothingBefore(params, "2027-04-01T12:00:00.000Z");
          expect(params.line_items).toHaveLength(1);
        });
      });

      it("a 90-day check, a self-serve add-on at an older price", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await prisma.tenantAddon.updateMany({
            where: { tenantId: b.id },
            data: { addonKey: "FORECASTING", sku: "FORECASTING", priceSnapshot: 18 },
          });
          await record(b.id, { billingPeriodDays: 90 });
          const params = await pressCreateLink(b.id);
          expectNothingBefore(params, "2027-04-01T12:00:00.000Z");
          expect(params.line_items.map((l: any) => l.price_data.unit_amount)).toEqual([
            24900, 2000,
          ]);
        });
      });

      it("pressed right after the check on a page not reloaded: the card is kept, nothing counts as paid", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          const { periodEnd } = await record(b.id, { billingPeriodDays: 90 });
          const params = await pressCreateLink(b.id);
          expectNothingBefore(params, "2027-04-01T12:00:00.000Z");
          expect(params.success_url).toContain("card=1"); // "Card added", never "Payment received"

          const sub = await finish(b, params);
          await harness.billing.handleWebhookEvent({
            id: `evt_inv_${sub}`,
            type: "invoice.payment_succeeded",
            data: {
              object: { id: `in_${sub}`, customer: b.customer, subscription: sub, amount_paid: 0 },
            },
          });
          expect(await statusOf(b.id)).toBe("ACTIVE");
          const after = await row(b.id);
          expect(after).toMatchObject({ stripeSubId: sub, externalPayment: false });
          expect(after.periodEnd!.getTime()).toBeGreaterThanOrEqual(periodEnd.getTime());
          expect(stripe.subs.get(sub).status).toBe("trialing");
          expect(await mrrBooked(b.id)).toEqual([]); // it was paying and it still is
          const notices = await prisma.auditLog.findMany({
            where: { tenantId: b.id, action: "STRIPE_CARD_REPLACED_MANUAL_PAY" },
          });
          expect(notices.map((n) => (n.meta as any).message)).toEqual([
            "A card was added for this business, so its manual (bank transfer) invoicing was turned off. Nothing was charged. The card is first charged on April 1, 2027. March 23 to March 31 isn't billed (about $73.63).",
          ]);
        });
      });

      /** One recorded payment, its audit rows dated by the test's clock (the planner tells payments apart by time). */
      const paid = async (id: string, billingPeriodDays: number, paymentRef: string, page = {}) => {
        const before = await activationRows(id);
        await record(id, { billingPeriodDays, paymentRef, ...page });
        const mine = (await activationRows(id)).filter((r) => !before.some((o) => o.id === r.id));
        await prisma.auditLog.updateMany({
          where: { id: { in: mine.map((r) => r.id) } },
          data: { createdAt: new Date() },
        });
        return mine.find((r) => r.action === "TENANT_MANUAL_ACTIVATION_MARKER")!.id;
      };
      const activationRows = (tenantId: string) =>
        prisma.auditLog.findMany({
          where: {
            tenantId,
            action: { in: ["TENANT_MANUAL_ACTIVATION_MARKER", "TENANT_SUBSCRIPTION_ACTIVATED"] },
          },
          select: { id: true, action: true },
        });
      const nextDay = () => jest.setSystemTime(new Date("2026-12-24T08:00:00.000Z"));

      it.each([
        [90, "2027-04-01T12:00:00.000Z"],
        [365, "2028-01-01T12:00:00.000Z"],
      ])(
        "a check for %i days, then one for 30 the next day: the longer one still counts, first charge %s",
        async (days, firstCharge) => {
          await onDate("2026-12-23T08:00:00.000Z", async () => {
            const b = await business({ status: "ACTIVE", card: true });
            await paid(b.id, days, "CHK-LONG");
            nextDay();
            await paid(b.id, 30, "CHK-SHORT");
            expect((await row(b.id)).periodEnd!.toISOString().slice(0, 10)).toBe("2027-01-23");
            const params = await pressCreateLink(b.id);
            expectNothingBefore(params, firstCharge);

            // finished seconds after that second check: the card is kept
            const sub = await finish(b, params);
            expect(await row(b.id)).toMatchObject({ stripeSubId: sub, externalPayment: false });
            expect(stripe.subs.get(sub).status).toBe("trialing");
          });
        },
      );

      const voidPayment = (tenantId: string, voidsMarkerId: string) =>
        prisma.auditLog.create({
          data: {
            tenantId,
            action: "TENANT_MANUAL_ACTIVATION_COVERAGE_VOID",
            entityType: ADMIN_AUDIT_ENTITY,
            entityId: tenantId,
            meta: { voidsMarkerId, reason: "bounced" },
          },
        });

      const roll = () =>
        (BillingCronService.prototype as any).rollCycles.call({
          prisma: onlyMine(),
          logger: { log: () => undefined },
        });
      /** The real roll and the real rows, for this run's businesses only (the scratch database is shared). */
      const onlyMine = () => {
        const subs = prisma.tenantSubscription;
        return {
          forSystem: (_: string, fn: () => unknown) => fn(),
          tenantSubscription: {
            findMany: (q: any) =>
              subs.findMany({ ...q, where: { ...q.where, tenantId: { in: tenantIds } } }),
            update: (q: any) => subs.update(q),
          },
        };
      };
      const february3 = async () => {
        jest.setSystemTime(new Date("2027-01-23T09:00:00.000Z"));
        await roll();
        jest.setSystemTime(new Date("2027-02-02T00:30:00.000Z"));
        await roll();
        jest.setSystemTime(new Date("2027-02-03T08:00:00.000Z"));
      };
      const expectChargesNow = (params: any, anchor: string) => {
        expect(params.subscription_data).not.toHaveProperty("trial_end");
        expect(day(params.subscription_data.billing_cycle_anchor)).toBe(anchor);
        expect(params.subscription_data.proration_behavior).toBe("create_prorations");
      };

      it("a 30-day check ran out and the nightly roll moved the period on twice: charges now", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await paid(b.id, 30, "CHK-ONLY");
          await february3();
          expect((await row(b.id)).periodEnd!.toISOString()).toBe("2027-03-01T12:00:00.000Z");
          expectChargesNow(await pressCreateLink(b.id), "2027-03-01T12:00:00.000Z");
          // the invoiced-by-hand link, for the same business without the add-on, charges from January 22 now
          await prisma.tenantAddon.deleteMany({ where: { tenantId: b.id } });
          expect(((await catchup(b.id)).plan as any).stub.totalCents).toBe(33066);
        });
      });

      const invoiced = (tenantId: string, status: string, from: string, to: string) =>
        prisma.rfInvoice.create({
          data: {
            tenantId,
            number: `RF-QA-${randomUUID().slice(0, 13)}`,
            amount: 249,
            status,
            periodStart: new Date(`${from}T12:00:00.000Z`),
            periodEnd: new Date(`${to}T12:00:00.000Z`),
          },
        });
      const voidInvoices = (tenantId: string) =>
        prisma.rfInvoice.updateMany({ where: { tenantId }, data: { status: "VOID" } });
      const february = (id: string, status = "OPEN") =>
        invoiced(id, status, "2027-02-01", "2027-03-01");
      const march = (id: string, status: string) =>
        invoiced(id, status, "2027-03-01", "2027-04-01");
      const ranOut = async (id: string) => {
        await paid(id, 30, "CHK-ONLY");
        await february3();
      };
      const february24 = () => jest.setSystemTime(new Date("2027-02-24T08:00:00.000Z"));
      const BILLS_NOW =
        "A card payment now bills this business, so its manual (bank transfer) invoicing was turned off.";
      const FIRST = (date: string) =>
        `A card was added for this business, so its manual (bank transfer) invoicing was turned off. Nothing was charged. The card is first charged on ${date}.`;
      type Row = {
        name: string;
        before: (id: string) => Promise<unknown>;
        /** Between the page being finished and Stripe's message. */
        then?: (id: string) => Promise<unknown>;
        /** null: charges now. */
        firstCharge: string | null;
        /** The 1st a link that charges now bills next. */
        anchor?: string;
        unbilled?: string;
        /** null: the new card is ended, so nothing replaced invoicing by hand. */
        notice: string | null;
      };
      it.each<Row>([
        {
          name: "two rolls with nobody paying",
          before: ranOut,
          firstCharge: null,
          notice: BILLS_NOW,
        },
        {
          name: "nothing recorded",
          before: async (id) => {
            await ranOut(id);
            const rows = await activationRows(id);
            await prisma.auditLog.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
          },
          firstCharge: null,
          notice: BILLS_NOW,
        },
        {
          name: "a gap, then an open invoice",
          before: async (id) => [await ranOut(id), await march(id, "OPEN")],
          firstCharge: null,
          notice: `${BILLS_NOW} Their invoice for March 2027 is also open. Void it, the card covers it.`,
        },
        {
          name: "a gap, then a paid invoice",
          before: async (id) => [await ranOut(id), await march(id, "PAID")],
          firstCharge: "2027-04-01",
          unbilled: "0",
          notice: `${FIRST("April 1, 2027")} February 3 to February 28 isn't billed.`,
        },
        {
          name: "a gap, then March invoiced and a 30-day check recorded for it",
          before: async (id) => {
            await ranOut(id);
            february24();
            await march(id, "OPEN");
            await paid(id, 30, "CHK-MARCH"); // counts from that invoice's start
          },
          firstCharge: "2027-04-01",
          unbilled: "0",
          notice: `${FIRST("April 1, 2027")} February 24 to February 28 isn't billed.`,
        },
        {
          name: "the same with March only invoiced",
          before: async (id) => {
            await ranOut(id);
            february24();
            await march(id, "OPEN");
          },
          firstCharge: null,
          notice: `${BILLS_NOW} Their invoice for March 2027 is also open. Void it, the card covers it.`,
        },
        {
          name: "a paid stretch that starts after the card's next charge",
          before: async (id) => {
            await ranOut(id);
            february24();
            await invoiced(id, "PAID", "2027-04-01", "2027-05-01");
          },
          firstCharge: null,
          notice: `${BILLS_NOW} They already paid for April 2027, and the card charges it too. Refund one of the two, unless the card payment is the one you recorded.`,
        },
        {
          name: "a check that still runs, a gap, then a paid month",
          before: async (id) => {
            await paid(id, 30, "CHK-ONLY");
            await february(id, "PAID");
          },
          firstCharge: "2027-03-01",
          unbilled: "0",
          notice: `${FIRST("March 1, 2027")} January 22 to January 31 isn't billed.`,
        },
        {
          name: "February open and March paid, February voided after the link was made",
          before: async (id) => {
            await ranOut(id);
            february24();
            await february(id);
            await march(id, "PAID");
          },
          then: (id) =>
            prisma.rfInvoice.updateMany({
              where: { tenantId: id, status: "OPEN" },
              data: { status: "VOID" },
            }),
          firstCharge: "2027-04-01",
          unbilled: "0",
          notice: `${FIRST("April 1, 2027")} February 24 to February 28 isn't billed.`,
        },
        {
          name: "the unbilled days, with Stripe's message heard two days late",
          before: async (id) => {
            await ranOut(id);
            february24();
            await march(id, "PAID");
          },
          then: async () => void jest.setSystemTime(new Date("2027-02-26T08:00:00.000Z")),
          firstCharge: "2027-04-01",
          unbilled: "0",
          notice: `${FIRST("April 1, 2027")} February 24 to February 28 isn't billed.`,
        },
        {
          name: "a January invoice that ended before we hear of the page still covers its days",
          before: async (id) => {
            await paid(id, 30, "CHK-ONLY");
            jest.setSystemTime(new Date("2027-01-30T09:00:00.000Z"));
            await invoiced(id, "OPEN", "2027-01-01", "2027-02-01");
            await february(id, "PAID");
          },
          then: async () => void jest.setSystemTime(new Date("2027-02-02T08:00:00.000Z")),
          firstCharge: "2027-03-01",
          unbilled: "0",
          notice: `${FIRST("March 1, 2027")} Their open invoice covers the time until February 1, 2027. Keep it.`,
        },
        {
          name: "December invoiced while the link is open, the page settled in January",
          before: async (id) => {
            jest.setSystemTime(new Date("2026-10-23T08:00:00.000Z"));
            await paid(id, 30, "CHK-ONLY");
            jest.setSystemTime(new Date("2026-12-29T09:00:00.000Z"));
          },
          then: async (id) => {
            await invoiced(id, "OPEN", "2026-12-01", "2027-01-01");
            jest.setSystemTime(new Date("2027-01-04T08:00:00.000Z"));
          },
          firstCharge: null,
          anchor: "2027-01-01",
          notice: `${BILLS_NOW} Their invoice for December 2026 is also open. The card covers it only from December 29.`,
        },
        {
          name: "the last days before the card invoiced after the link was made",
          before: (id) => paid(id, 90, "CHK-LONG"),
          then: (id) => invoiced(id, "OPEN", "2027-03-26", "2027-04-01"),
          firstCharge: "2027-04-01",
          unbilled: "7363",
          notice: `${FIRST("April 1, 2027")} March 23 to March 25 isn't billed. Their open invoice covers the time until April 1, 2027. Keep it.`,
        },
        {
          name: "this month invoiced only after the link was made",
          before: async (id) => {
            jest.setSystemTime(new Date("2026-10-23T08:00:00.000Z"));
            await paid(id, 30, "CHK-ONLY");
            jest.setSystemTime(new Date("2026-12-22T09:00:00.000Z"));
          },
          then: (id) => invoiced(id, "OPEN", "2026-12-01", "2027-01-01"),
          firstCharge: null,
          anchor: "2027-01-01",
          notice: `${BILLS_NOW} Their invoice for December 2026 is also open. The card covers it only from December 22.`,
        },
        {
          name: "this month marked paid only after the link was made",
          before: async (id) => {
            jest.setSystemTime(new Date("2026-10-23T08:00:00.000Z"));
            await paid(id, 30, "CHK-ONLY");
            jest.setSystemTime(new Date("2026-12-22T09:00:00.000Z"));
          },
          then: (id) => invoiced(id, "PAID", "2026-12-01", "2027-01-01"),
          firstCharge: null,
          anchor: "2027-01-01",
          notice: `${BILLS_NOW} They already paid for December 2026, and the card charges it too, from December 22. Refund the card payment, not the invoice, unless it is the payment you recorded.`,
        },
        {
          name: "an open invoice that starts on the card's first day",
          before: async (id) => {
            jest.setSystemTime(new Date("2026-10-23T08:00:00.000Z"));
            await paid(id, 30, "CHK-ONLY");
            jest.setSystemTime(new Date("2026-12-22T14:00:00.000Z"));
          },
          then: (id) => invoiced(id, "OPEN", "2026-12-22", "2027-01-01"),
          firstCharge: null,
          anchor: "2027-01-01",
          notice: `${BILLS_NOW} Their invoice for Dec 22 to Dec 31, 2026 is also open. Void it, the card covers it.`,
        },
        {
          name: "a paid invoice that starts on the card's first day",
          before: async (id) => {
            jest.setSystemTime(new Date("2026-10-23T08:00:00.000Z"));
            await paid(id, 30, "CHK-ONLY");
            jest.setSystemTime(new Date("2026-12-22T14:00:00.000Z"));
          },
          then: (id) => invoiced(id, "PAID", "2026-12-22", "2027-01-01"),
          firstCharge: null,
          anchor: "2027-01-01",
          notice: `${BILLS_NOW} They already paid for Dec 22 to Dec 31, 2026, and the card charges it too. Refund one of the two, unless the card payment is the one you recorded.`,
        },
        {
          name: "Stripe's message heard two days late",
          before: async (id) => {
            jest.setSystemTime(new Date("2026-10-23T08:00:00.000Z"));
            await paid(id, 30, "CHK-ONLY");
            jest.setSystemTime(new Date("2026-12-22T09:00:00.000Z"));
          },
          then: async (id) => {
            jest.setSystemTime(new Date("2026-12-24T08:00:00.000Z"));
            await invoiced(id, "OPEN", "2026-12-01", "2027-01-01");
          },
          firstCharge: null,
          anchor: "2027-01-01",
          notice: `${BILLS_NOW} Their invoice for December 2026 is also open. The card covers it only from December 22.`,
        },
        {
          name: "the same with no start date on the subscription",
          before: async (id) => {
            jest.setSystemTime(new Date("2026-10-23T08:00:00.000Z"));
            await paid(id, 30, "CHK-ONLY");
            jest.setSystemTime(new Date("2026-12-22T09:00:00.000Z"));
          },
          then: async (id) => {
            stripe.subs.forEach((sub) => delete sub.start_date);
            jest.setSystemTime(new Date("2026-12-24T08:00:00.000Z"));
            await invoiced(id, "OPEN", "2026-12-01", "2027-01-01");
          },
          firstCharge: null,
          anchor: "2027-01-01",
          notice: `${BILLS_NOW} Their invoice for December 2026 is also open. The card covers it only from December 24.`,
        },
        {
          name: "an open invoice covers today",
          before: async (id) => [await ranOut(id), await february(id)],
          firstCharge: "2027-03-01",
          unbilled: "0",
          notice: `${FIRST("March 1, 2027")} Their open invoice covers the time until March 1, 2027. Keep it.`,
        },
        {
          name: "an open invoice that a 30-day check already covers",
          before: async (id) => {
            jest.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
            await invoiced(id, "OPEN", "2026-12-01", "2027-01-01");
            await paid(id, 30, "CHK-ONE");
          },
          firstCharge: "2027-01-01",
          unbilled: "0",
          notice: FIRST("January 1, 2027"),
        },
        {
          name: "a paid invoice covers today",
          before: async (id) => [await ranOut(id), await february(id, "PAID")],
          firstCharge: "2027-03-01",
          unbilled: "0",
          notice: FIRST("March 1, 2027"),
        },
        {
          name: "that open invoice voided after the link was made",
          before: async (id) => [await ranOut(id), await february(id)],
          then: voidInvoices,
          firstCharge: "2027-03-01",
          unbilled: "0",
          notice: `${FIRST("March 1, 2027")} February 3 to February 28 isn't billed.`,
        },
        {
          name: "90 days, then 30 recorded with Stripe down after the page was finished",
          before: (id) => paid(id, 90, "CHK-LONG"),
          then: async (id) => {
            nextDay();
            stripe.down = true;
            await paid(id, 30, "CHK-SHORT");
            stripe.down = false;
          },
          firstCharge: "2027-04-01",
          unbilled: "7363",
          notice: null,
        },
        {
          name: "two checks that end at the same instant, one voided",
          before: async (id) => {
            jest.setSystemTime(new Date("2026-12-10T08:00:00.000Z"));
            await invoiced(id, "OPEN", "2026-12-01", "2027-01-01"); // both checks count from its start
            await paid(id, 30, "CHK-ONE");
            await voidPayment(id, await paid(id, 30, "CHK-TWO"));
            await voidInvoices(id);
          },
          firstCharge: "2027-01-01",
          unbilled: "0",
          notice: FIRST("January 1, 2027"),
        },
      ])("$name", async ({ before, then, firstCharge, anchor, unbilled, notice }) => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await before(b.id);
          const params = await pressCreateLink(b.id);
          if (firstCharge) expectNothingBefore(params, `${firstCharge}T12:00:00.000Z`);
          else expectChargesNow(params, `${anchor ?? "2027-03-01"}T12:00:00.000Z`);
          expect(params.metadata.unbilledCents).toBe(unbilled);

          const sub = await finish(b, params, then && (() => then(b.id)));
          await job.endCardBilling();
          const notices = await prisma.auditLog.findMany({
            where: { tenantId: b.id, action: "STRIPE_CARD_REPLACED_MANUAL_PAY" },
          });
          expect(notices.map((n) => (n.meta as any).message)).toEqual(notice ? [notice] : []);
          expect(stripe.subs.get(sub).status === "canceled").toBe(!notice);
          expect(await row(b.id)).toMatchObject({
            stripeSubId: notice ? sub : null,
            externalPayment: !notice,
          });
          if (notice) return;
          // a link pressed now is a new page, opened knowing the later check
          const next = await pressCreateLink(b.id);
          expect(next.metadata.termsHash).not.toBe(params.metadata.termsHash);
        });
      });

      it("a wrong payment voided and the right one recorded minutes later: the right one counts", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await voidPayment(b.id, await paid(b.id, 30, "CHK-WRONG"));
          jest.setSystemTime(new Date("2026-12-23T08:05:00.000Z"));
          await paid(b.id, 90, "CHK-RIGHT");
          expectNothingBefore(await pressCreateLink(b.id), "2027-04-01T12:00:00.000Z");
        });
      });

      it("on the last paid day: the next possible 1st, not today", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await paid(b.id, 30, "CHK-ONLY");
          jest.setSystemTime(new Date("2027-01-22T07:59:00.000Z"));
          expectNothingBefore(await pressCreateLink(b.id), "2027-02-01T12:00:00.000Z");
        });
      });

      it("the longer check is voided: only the shorter one counts", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          const voidsMarkerId = await paid(b.id, 90, "CHK-LONG");
          nextDay();
          await paid(b.id, 30, "CHK-SHORT");
          await voidPayment(b.id, voidsMarkerId);
          expectNothingBefore(await pressCreateLink(b.id), "2027-02-01T12:00:00.000Z");
        });
      });

      it("W-3061: the 30-day check names the 90-day one: both count, first charge May 1", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          const long = await paid(b.id, 90, "CHK-LONG", { lastPaymentId: null });
          nextDay();
          await paid(b.id, 30, "CHK-SHORT", { lastPaymentId: long });
          expect((await row(b.id)).periodEnd!.toISOString()).toBe("2027-04-22T08:00:00.000Z");
          expectNothingBefore(await pressCreateLink(b.id), "2027-05-01T12:00:00.000Z");
        });
      });

      describe("W-3061: the correction script and a payment that has a later one behind it", () => {
        const at = (iso: string) => jest.setSystemTime(new Date(iso));
        const iso = (d: Date) => d.toISOString().slice(0, 10);
        const invoicesOf = (tenantId: string) =>
          prisma.rfInvoice.findMany({ where: { tenantId }, orderBy: { periodStart: "asc" } });
        const pageOf = async (id: string) =>
          previewPayments(await coveredFromNow(prisma, id, new Date(0), true), new Date(), null);
        const issuer = () =>
          new (RfInvoiceIssuerService as any)(prisma, {
            build: async () => ({
              ok: true,
              lines: [],
              total: 249,
              currency: "USD",
              needsReview: false,
            }),
          }) as RfInvoiceIssuerService;
        const nightsUntil = async (id: string, end: string) => {
          for (let t = Date.now() + DAY; t <= Date.parse(end); t += DAY) {
            jest.setSystemTime(t);
            await roll();
            const sub = (await row(id)) as any;
            if (isStale(sub, new Date())) continue;
            for (const w of await issuer().windowsFor(sub, new Date()))
              await issuer().issuePeriod(sub, w, new Date());
          }
        };
        /** Both payments; the later one is for `days`. What both steps leave as paid, and the two invoices after it. */
        type Both = {
          name: string;
          pay: (id: string) => Promise<[wrong: string, later: string]>;
          days: number;
          paidFor: [string, string];
          next: [string, string][];
        };
        const two = async (id: string, first: number, second: string) => {
          const wrong = await paid(id, first, "CHK-1", { lastPaymentId: null });
          at(second);
          return [wrong, await paid(id, 30, "CHK-2", { lastPaymentId: wrong })] as [string, string];
        };
        const FROM_MARCH_3 = {
          days: 30,
          paidFor: ["2027-02-01", "2027-03-03"] as [string, string],
          next: [
            ["2027-03-03", "2027-04-01"],
            ["2027-04-01", "2027-05-01"],
          ] as [string, string][],
        };
        const both: Both[] = [
          {
            name: "90 and 30 days",
            pay: (id) => two(id, 90, "2026-12-24T08:00:00.000Z"),
            days: 30,
            paidFor: ["2026-12-23", "2027-01-22"],
            next: [
              ["2027-01-22", "2027-02-01"],
              ["2027-02-01", "2027-03-01"],
            ],
          },
          ...[30, 90].map((first) => ({
            name: `February open, ${first} and 30 days`,
            pay: async (id: string) => {
              await february(id);
              at("2027-01-26T12:00:00.000Z");
              return two(id, first, "2027-01-26T13:00:00.000Z");
            },
            ...FROM_MARCH_3,
          })),
          {
            name: "February paid, 30 made 90 with the box, then 90 more",
            pay: async (id) => {
              await february(id, "PAID");
              at("2027-01-02T12:00:00.000Z");
              const short = await paid(id, 30, "CHK-1", { lastPaymentId: null });
              at("2027-02-10T12:00:00.000Z");
              const wrong = await paid(id, 90, "CHK-BOX", {
                lastPaymentId: short,
                replaceLast: true,
              });
              at("2027-02-11T12:00:00.000Z");
              return [wrong, await paid(id, 90, "CHK-2", { lastPaymentId: wrong })];
            },
            days: 90,
            paidFor: ["2027-01-02", "2027-04-30"],
            next: [
              ["2027-05-01", "2027-06-01"],
              ["2027-06-01", "2027-07-01"],
            ],
          },
        ];

        it.each(both.flatMap((b) => [0, 20].map((wait) => ({ ...b, wait }))))(
          "$name, both steps $wait days later: every day is billed once",
          async ({ pay, days, paidFor, next, wait }) => {
            await onDate("2026-12-23T08:00:00.000Z", async () => {
              const { id } = await business({ status: "ACTIVE" });
              const [wrong, later] = await pay(id);
              jest.setSystemTime(Date.now() + 600_000);
              await nightsUntil(id, new Date(Date.now() + wait * DAY).toISOString());
              const seen = await invoicesOf(id);

              const { payments } = await coveredFromNow(prisma, id, new Date(0), true);
              const stop = laterPaymentsStop({
                rows: payments.map((p) => ({ ...p, createdAt: p.at })),
                read: payments,
                ids: [wrong],
                paidEnd: (end: Date) =>
                  paidEndFrom(end, seen.filter((i) => i.status === "PAID") as any),
              });
              expect(stop).toContain(`--void-coverage ${later} only.`);

              await voidPayment(id, later);
              const page = await pageOf(id);
              expect([page.last?.id, page.lastPaymentId]).toEqual([wrong, later]);
              const box = page.covers[days].replace!;
              await paid(id, days, "CHK-2", { lastPaymentId: wrong, replaceLast: true });
              expect([iso(box.windowStart), iso((await row(id)).periodEnd!)]).toEqual(paidFor);
              expect(iso(box.windowEnd)).toBe(paidFor[1]);
              expect(box.openAfter.map((i) => i.id)).toEqual(
                (await invoicesOf(id)).filter((i) => i.status === "OPEN").map((i) => i.id),
              );

              await nightsUntil(id, `${next[1][0]}T13:00:00.000Z`);
              const fresh = (await invoicesOf(id)).filter((i) => !seen.some((o) => o.id === i.id));
              expect(fresh.map((i) => [iso(i.periodStart!), iso(i.periodEnd!)])).toEqual(next);
              expect(fresh.every((i) => i.status === "OPEN")).toBe(true);
            });
          },
          120_000,
        );
      });

      it("a 90-day check, the link finished, then a 30-day check: the second link keeps April 1", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await paid(b.id, 90, "CHK-LONG");
          const first = await finish(b, await pressCreateLink(b.id));
          expect((await row(b.id)).stripeSubId).toBe(first);
          nextDay();
          await paid(b.id, 30, "CHK-SHORT");
          expect((await row(b.id)).stripeSubId).toBeNull();
          expectNothingBefore(await pressCreateLink(b.id), "2027-04-01T12:00:00.000Z");
        });
      });

      it("a 30-day check recorded after the page is finished, before we hear of it: the new card is ended", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await paid(b.id, 90, "CHK-LONG");
          const params = await pressCreateLink(b.id);
          const sub = await finish(b, params, async () => {
            nextDay();
            await paid(b.id, 30, "CHK-SHORT");
          });
          expect(stripe.subs.get(sub).status).toBe("canceled");
          expect(await row(b.id)).toMatchObject({ stripeSubId: null, externalPayment: true });
        });
      });

      it("the invoiced-by-hand link already counts the longer check", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await prisma.tenantAddon.deleteMany({ where: { tenantId: b.id } });
          await paid(b.id, 90, "CHK-LONG");
          nextDay();
          await paid(b.id, 30, "CHK-SHORT");
          const plan = (await catchup(b.id)).plan as any;
          expect(plan.trialEndAt.toISOString()).toBe("2027-04-01T12:00:00.000Z");
        });
      });

      it("paid through tomorrow, too close for Stripe: the next possible 1st, never today", async () => {
        await onDate("2026-12-30T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await record(b.id, { billingPeriodDays: 1 });
          expectNothingBefore(await pressCreateLink(b.id), "2027-02-01T12:00:00.000Z");
        });
      });

      it("nothing paid ahead any more: today's link, as before", async () => {
        await onDate("2026-12-23T08:00:00.000Z", async () => {
          const b = await business({ status: "ACTIVE", card: true });
          await record(b.id);
          jest.setSystemTime(new Date("2027-01-23T08:00:00.000Z")); // it ran out yesterday, before the nightly roll
          const { subscription_data } = await pressCreateLink(b.id);
          expect(subscription_data).not.toHaveProperty("trial_end");
          expect(day(subscription_data.billing_cycle_anchor)).toBe("2027-02-01T12:00:00.000Z");
        });
      });
    });

    it("waits while Stripe has not confirmed the old card is over", async () => {
      const b = await business({ status: "ACTIVE", card: true });
      await prisma.tenantAddon.deleteMany({ where: { tenantId: b.id } });
      stripe.cancelSubscription.mockRejectedValueOnce(new Error("unreachable"));
      await record(b.id);
      expect(await stillOpen(b.id)).toBe(1);
      await expect(createLinkCheck(b.id)).rejects.toThrow("already has a active");
      expect(await catchup(b.id)).toMatchObject({ hasStripeSubscription: true, eligible: false });
    });

    it("a business that never had a card still uses the invoiced-by-hand link", async () => {
      const b = await business({ status: "TRIAL" });
      await record(b.id);
      await expect(createLinkCheck(b.id)).rejects.toMatchObject({
        response: { code: API_ERROR_CODES.EXTERNAL_PAYMENT_USE_CATCHUP },
      });
      expect(await catchup(b.id)).toMatchObject({ hasStripeSubscription: false });
    });
  });

  it("Stripe not set up: all three doors work and write nothing about cards", async () => {
    stripe.isConfigured = false;
    const paid = await business({ status: "ACTIVE", card: true });
    const ended = await business({ status: "TRIAL", card: true });
    const longer = await business({ status: "TRIAL", card: true });
    expect((await record(paid.id)).cardBillingEnded).toBe(false);
    expect(await mutations.cancel(ended.id)).toEqual({ cancelled: "trial" });
    await admin.extendTrial(longer.id, 7);
    await job.endCardBilling();
    for (const b of [paid, ended, longer]) {
      expect((await row(b.id)).stripeSubId).toBe(b.subId);
      expect(await audits(b.id, CARD_BILLING_STILL_TO_END_ACTION)).toBe(0);
    }
    expect(stripe.list).not.toHaveBeenCalled();
  });

  it("the midnight run logs how many businesses paid by hand still store a subscription, and ends none", async () => {
    const b = await business({ status: "ACTIVE", card: true });
    await prisma.tenantSubscription.update({
      where: { tenantId: b.id },
      data: { externalPayment: true },
    });
    const dailyCount: unknown[] = [];
    const log = jest.spyOn((job as any).logger, "log").mockImplementation((m: unknown) => {
      dailyCount.push(m);
    });
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate", "setTimeout", "setInterval"] });
    try {
      jest.setSystemTime(new Date("2026-12-24T00:00:05.000Z"));
      await job.endCardBilling();
      jest.setSystemTime(new Date("2026-12-24T01:00:05.000Z"));
      await job.endCardBilling();
    } finally {
      jest.useRealTimers();
      log.mockRestore();
    }
    expect(dailyCount).toHaveLength(1);
    expect(stripe.subs.get(b.subId).status).toBe("active");
  });
});
