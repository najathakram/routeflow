/**
 * W-2917 P1: a paid checkout is applied even when Stripe's message never arrives, on real Postgres.
 *
 * The job (`reconcileFinishedCheckouts`) and the return from the pay page (`finishCheckout`) run the webhook's own
 * handler over Stripe's finished sessions. Only a database proves that the three together leave ONE applied row and ONE
 * monthly-count row. Stripe is an in-memory fake that filters its session list as Stripe does. Throwaway `qa-*` tenants.
 */
import { randomUUID } from "crypto";
import { Logger } from "@nestjs/common";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { _resetLockPoolForTests } from "../common/db-locks";
import { buildCheckoutHarness } from "../testing/checkout-completed-harness";
import { strictFake, strictMisses } from "../testing/strict-fake";
import { ADMIN_AUDIT_ENTITY, AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { BillingEventService } from "./billing-event.service";
import { CATCHUP_META } from "./catchup-claim";
import { CatchupClaimService } from "./catchup-claim.service";
import {
  STRIPE_CHECKOUT_APPLIED_ACTION,
  STRIPE_CHECKOUT_DUPLICATE_ACTION,
  STRIPE_CHECKOUT_ENTITY,
  STRIPE_CHECKOUT_LINKED_ACTION,
  STRIPE_CHECKOUT_PAYMENT_PROCESSING_ACTION,
} from "./config-snapshot-audit.constants";
import { BILLING_EVENTS } from "./plan-catalog.constants";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const HOUR_S = 3600;
const now = () => Math.floor(Date.now() / 1000);

describeDb(
  "W-2917: finished checkouts are applied without Stripe's message (real Postgres)",
  () => {
    let pool: Pool;
    let prisma: PrismaClient;
    const run = randomUUID().slice(0, 8);
    const tenantIds: string[] = [];
    let seq = 0;
    const misses = strictMisses();

    beforeAll(() => {
      pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
      prisma = new PrismaClient({ adapter: new PrismaPg(pool) } as any);
      (prisma as any).forSystem = (_reason: string, fn: (db: unknown) => unknown) => fn(prisma);
    });

    afterAll(async () => {
      const where = { tenantId: { in: tenantIds } };
      await prisma.auditLog.deleteMany({ where });
      await prisma.billingEvent.deleteMany({ where });
      await prisma.billingNotificationLog.deleteMany({ where });
      await prisma.tenantAddon.deleteMany({ where });
      await prisma.tenantSubscription.deleteMany({ where });
      await prisma.tenant.deleteMany({ where: { id: { in: tenantIds } } });
      await prisma.$disconnect();
      await pool.end();
      await _resetLockPoolForTests();
    });

    afterEach(() => jest.restoreAllMocks());

    /** One RouteFlow (database + Stripe account): its businesses, sessions and subscriptions. */
    function world() {
      const sessions: any[] = []; // newest first, as Stripe lists them
      const subs = new Map<string, any>();
      const list = jest.fn(async (p: any) => {
        const hit = sessions.filter(
          (s) =>
            (!p.customer || s.customer === p.customer) &&
            (!p.status || s.status === p.status) &&
            s.created >= (p.created?.gte ?? 0),
        );
        const from = p.starting_after ? hit.findIndex((s) => s.id === p.starting_after) + 1 : 0;
        const page = hit.slice(from, from + p.limit);
        const data = p.expand?.includes("data.subscription")
          ? page.map((s) => ({ ...s, subscription: subs.get(s.subscription) ?? s.subscription }))
          : page;
        return { data, has_more: from + p.limit < hit.length };
      });
      const create = jest.fn(async (p: any) => ({
        id: `cs_second_${run}`,
        url: "https://pay.test/second",
        status: "open",
        expires_at: p.expires_at,
        metadata: p.metadata,
      }));
      const getSubscription = jest.fn(async (id: string) => subs.get(id));
      const cancelSubscription = jest.fn(async (id: string) => {
        subs.get(id).status = "canceled";
      });
      const stripe = strictFake(
        {
          isConfigured: true,
          client: { checkout: { sessions: { list, create } } },
          getSubscription,
          cancelSubscription,
          getInvoice: jest.fn(async (id: string) => ({ id, status: "paid", amount_due: 24900 })),
          getInvoiceFacts: jest.fn(async () => ({
            status: "open",
            amountDue: 24900,
            amountPaid: 0,
          })),
        },
        "stripe",
        misses,
      );
      const events = new BillingEventService(prisma as any);
      const h = buildCheckoutHarness({ prisma, catalog: {}, stripe, events });
      const billing = h.billing as any;
      billing.catchup = new CatchupClaimService(prisma as any, stripe as any, events);

      async function business(
        label: string,
        tenant: Record<string, unknown> = {},
        sub: Record<string, unknown> = {},
      ) {
        seq += 1;
        const slug = assertTestTenant(
          `qa-w2917-${run}-${seq}-${label}`,
          "finished-checkouts.db.spec",
        );
        const t = await prisma.tenant.create({
          data: {
            slug,
            name: slug,
            class: TenantClass.PRODUCTION,
            status: TenantStatus.TRIAL,
            ...tenant,
          },
        });
        tenantIds.push(t.id);
        const customer = `cus_w2917_${run}_${seq}`;
        await prisma.tenantSubscription.create({
          data: {
            tenantId: t.id,
            planKey: "GROWTH",
            basePriceSnapshot: 249,
            stripeCustomerId: customer,
            ...sub,
          } as any,
        });
        return { id: t.id, customer };
      }

      /** A finished session at Stripe with its subscription. No message is sent for it. */
      function paid(b: { id: string; customer: string }, over: Record<string, unknown> = {}) {
        const n = `${run}_${(seq += 1)}`;
        subs.set(`sub_${n}`, {
          id: `sub_${n}`,
          status: "active",
          customer: b.customer,
          metadata: {},
          latest_invoice: `in_${n}`,
          items: {
            data: [
              {
                id: `si_${n}`,
                quantity: 1,
                current_period_start: now(),
                current_period_end: now() + 30 * 24 * HOUR_S,
                price: { unit_amount: 24900, product: { name: "Growth" } },
              },
            ],
          },
        });
        const s = {
          id: `cs_${n}`,
          status: "complete",
          payment_status: "paid",
          customer: b.customer,
          subscription: `sub_${n}`,
          created: now() - HOUR_S,
          metadata: { tenantId: b.id },
          ...over,
        };
        sessions.unshift(s);
        return s;
      }

      return {
        billing,
        business,
        paid,
        sessions,
        subs,
        list,
        create,
        getSubscription,
        cancelSubscription,
        job: (): Promise<void> => billing.reconcileFinishedCheckouts(),
        finish: (b: { id: string }): Promise<{ status: string }> => billing.finishCheckout(b.id),
        message: h.complete,
      };
    }

    const statusOf = async (b: { id: string }) =>
      (await prisma.tenant.findUniqueOrThrow({ where: { id: b.id } })).status;
    const subOf = (b: { id: string }) =>
      prisma.tenantSubscription.findUniqueOrThrow({ where: { tenantId: b.id } });
    const marks = (sessionId: string, action = STRIPE_CHECKOUT_APPLIED_ACTION) =>
      prisma.auditLog.count({
        where: { entityType: STRIPE_CHECKOUT_ENTITY, entityId: sessionId, action },
      });
    /** What the monthly count gained: one `subscription.resumed` row of $249 for the crossing. */
    const crossings = async (b: { id: string }) =>
      (
        await prisma.billingEvent.findMany({
          where: { tenantId: b.id, type: BILLING_EVENTS.SUBSCRIPTION_RESUMED },
        })
      ).map((e) => Number(e.amountDelta));

    async function appliedOnce(b: { id: string }, s: { id: string; subscription: string }) {
      expect(await statusOf(b)).toBe(TenantStatus.ACTIVE);
      expect((await subOf(b)).stripeSubId).toBe(s.subscription);
      expect(await marks(s.id)).toBe(1);
      expect(await crossings(b)).toEqual([249]);
    }

    it.each([
      ["trial", {}],
      ["ended trial", { trialEndsAt: new Date(Date.now() - 86_400_000) }],
      ["read-only", { status: TenantStatus.READ_ONLY, readOnlyReason: "trial_expired" }],
    ])(
      "job: a paid %s business with no message is ACTIVE after one run, once",
      async (label, t) => {
        const w = world();
        const b = await w.business(label.replace(" ", "-"), t);
        const s = w.paid(b);
        const warn = jest.spyOn(Logger.prototype, "warn");

        await w.job();
        await appliedOnce(b, s);
        const said = warn.mock.calls
          .map((c) => String(c[0]))
          .filter((m) => m.includes("no message"));
        expect(said).toHaveLength(1);
        expect(said[0]).toContain(s.id);
        expect(said[0]).toContain(b.id);

        await w.job();
        await appliedOnce(b, s);
      },
    );

    it.each(["job then message", "message then job", "return then job"])(
      "%s: applied once",
      async (order) => {
        const w = world();
        const b = await w.business("order");
        const s = w.paid(b);
        const step = { job: w.job, message: () => w.message(s), return: () => w.finish(b) };
        for (const k of order.split(" then ") as (keyof typeof step)[]) await step[k]();
        await appliedOnce(b, s);
      },
    );

    it("job, message and return at the same moment: applied once", async () => {
      const w = world();
      const b = await w.business("race");
      const s = w.paid(b);

      await Promise.allSettled([w.job(), w.message(s), w.finish(b), w.job()]);
      await w.message(s); // Stripe redelivers a message that lost the race
      await appliedOnce(b, s);
    });

    it("job: one failing session never stops the others", async () => {
      const w = world();
      const bad = await w.business("bad");
      const good = await w.business("good");
      w.paid(bad); // the older one, so it runs first
      const s = w.paid(good);
      w.getSubscription.mockRejectedValueOnce(new Error("Stripe is down"));

      await w.job();
      await appliedOnce(good, s);
      expect(await statusOf(bad)).toBe(TenantStatus.TRIAL);
    });

    it("job: a business this database does not know is skipped, no row written", async () => {
      const w = world();
      const s = w.paid({ id: randomUUID(), customer: "cus_elsewhere" });

      await w.job();
      expect(w.list).toHaveBeenCalled();
      expect(await prisma.auditLog.count({ where: { entityId: s.id } })).toBe(0);
    });

    it("job: an open park is left to the hourly parked-checkout job", async () => {
      const w = world();
      const b = await w.business("park");
      const s = w.paid(b);
      await prisma.auditLog.create({
        data: {
          tenantId: b.id,
          action: STRIPE_CHECKOUT_PAYMENT_PROCESSING_ACTION,
          entityType: STRIPE_CHECKOUT_ENTITY,
          entityId: s.id,
        },
      });

      await w.job();
      expect(await statusOf(b)).toBe(TenantStatus.TRIAL);
      expect(await marks(s.id)).toBe(0);
    });

    it("job: paid twice keeps the first; the second is judged once and cancelled once", async () => {
      const w = world();
      const b = await w.business("twice");
      const first = w.paid(b);
      const second = w.paid(b);

      await w.job();
      await w.job();
      await appliedOnce(b, first);
      expect(await marks(second.id, STRIPE_CHECKOUT_DUPLICATE_ACTION)).toBe(1);
      expect(w.cancelSubscription.mock.calls.map((c) => c[0])).toEqual([second.subscription]);
    });

    it("job: a duplicate whose cancel failed is cancelled on the next run, never judged again", async () => {
      const w = world();
      const b = await w.business("dup-retry");
      const first = w.paid(b);
      const second = w.paid(b);
      w.cancelSubscription.mockRejectedValueOnce(new Error("Stripe is down"));

      await w.job();
      expect(w.subs.get(second.subscription).status).toBe("active");
      await w.job();
      expect(w.subs.get(second.subscription).status).toBe("canceled");
      await w.job();
      expect(w.cancelSubscription).toHaveBeenCalledTimes(2);
      expect(await marks(second.id, STRIPE_CHECKOUT_DUPLICATE_ACTION)).toBe(1);
      await appliedOnce(b, first);
    });

    it("job: activated by hand after the page was opened: the duplicate rule decides", async () => {
      const w = world();
      const b = await w.business(
        "by-hand",
        { status: TenantStatus.ACTIVE },
        { externalPayment: true },
      );
      const s = w.paid(b);
      await prisma.auditLog.create({
        data: {
          tenantId: b.id,
          action: AdminAuditAction.TENANT_MANUAL_ACTIVATION_MARKER,
          entityType: ADMIN_AUDIT_ENTITY,
          entityId: b.id,
        },
      });

      await w.job();
      expect(await marks(s.id, STRIPE_CHECKOUT_DUPLICATE_ACTION)).toBe(1);
      expect(await marks(s.id)).toBe(0);
      expect((await subOf(b)).stripeSubId).toBeNull();
    });

    it("job: an unpaid bank debit links without activating, then applies once it is paid", async () => {
      const w = world();
      const b = await w.business("debit");
      const s = w.paid(b, { payment_status: "unpaid" });

      await w.job();
      await w.job();
      expect(await statusOf(b)).toBe(TenantStatus.TRIAL);
      expect((await subOf(b)).stripeSubId).toBe(s.subscription);
      expect(await marks(s.id)).toBe(0);
      expect(
        await prisma.auditLog.count({
          where: { tenantId: b.id, action: STRIPE_CHECKOUT_LINKED_ACTION },
        }),
      ).toBe(1);

      s.payment_status = "paid";
      await w.job();
      await appliedOnce(b, s);
    });

    it("job: a catch-up session advances its claim as the message does", async () => {
      const w = world();
      const b = await w.business(
        "catchup",
        { status: TenantStatus.ACTIVE },
        { externalPayment: true, catchupState: "SESSION_OPEN" },
      );
      const s = w.paid(b, {
        metadata: {
          tenantId: b.id,
          [CATCHUP_META.catchup]: "period",
          [CATCHUP_META.shape]: "trial_one_time",
        },
      });
      await prisma.tenantSubscription.update({
        where: { tenantId: b.id },
        data: { catchupSessionId: s.id },
      });

      await w.job();
      expect(await subOf(b)).toMatchObject({
        stripeSubId: s.subscription,
        catchupState: "AWAITING_FIRST_PAYMENT",
        externalPayment: false,
      });
    });

    it("job: over the page cap it says so and still handles what it read", async () => {
      const w = world();
      const b = await w.business("cap");
      const s = w.paid(b);
      const page = { data: [{ ...s, subscription: w.subs.get(s.subscription) }], has_more: true };
      w.list.mockResolvedValue(page as any);
      const error = jest.spyOn(Logger.prototype, "error");

      await w.job();
      expect(error.mock.calls.some((c) => String(c[0]).includes("more finished checkouts"))).toBe(
        true,
      );
      await appliedOnce(b, s);
    });

    it("paid in hour 23, message lost, job ran: at hour 30 Pay now opens no second page", async () => {
      const w = world();
      const b = await w.business("hour30");
      w.paid(b, { created: now() - 30 * HOUR_S });
      Object.assign(w.billing.pricing, {
        resolveTenantPricing: async () => ({ planKey: "GROWTH", planName: "Growth", monthly: 249 }),
        checkoutPriceData: async () => ({ currency: "usd", unit_amount: 24900 }),
      });
      jest
        .spyOn(w.billing.mutations, "checkoutAddonLines")
        .mockResolvedValue({ skus: [], lineItems: [] } as never);

      await w.job();
      await w.billing
        .createCheckoutSession(b.id, { surface: "TENANT_SELF" })
        .catch(() => undefined);
      expect(w.create).not.toHaveBeenCalled();
    });

    it("finish: applies the signed-in business's own payment, then answers done again", async () => {
      const w = world();
      const b = await w.business("return", {
        status: TenantStatus.READ_ONLY,
        readOnlyReason: "trial_expired",
      });
      const s = w.paid(b);

      expect(await w.finish(b)).toEqual({ status: "done" });
      expect(await w.finish(b)).toEqual({ status: "done" });
      await appliedOnce(b, s);
    });

    it("finish: another business's payment is never touched, even on a shared Stripe customer", async () => {
      const w = world();
      const a = await w.business("a");
      const b = await w.business("b");
      const other = w.paid(a);
      const shared = w.paid(a, { customer: b.customer });

      expect(await w.finish(b)).toEqual({ status: "none" });
      for (const t of [a, b]) {
        expect(await statusOf(t)).toBe(TenantStatus.TRIAL);
        expect((await subOf(t)).stripeSubId).toBeNull();
      }
      expect(
        await prisma.auditLog.count({ where: { entityId: { in: [other.id, shared.id] } } }),
      ).toBe(0);
    });

    it("finish: nothing paid is none; an unpaid debit or an unreachable Stripe is processing", async () => {
      const w = world();
      const b = await w.business("answers", {}, { stripeCustomerId: null });
      expect(await w.finish(b)).toEqual({ status: "none" });

      const debit = await w.business("answers-debit");
      w.paid(debit, { payment_status: "unpaid" });
      expect(await w.finish(debit)).toEqual({ status: "processing" });

      w.list.mockRejectedValueOnce(new Error("Stripe is down"));
      expect(await w.finish(debit)).toEqual({ status: "processing" });
      expect(await statusOf(debit)).toBe(TenantStatus.TRIAL);
    });
  },
);
