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
  LOST_CHECKOUTS_SINCE_S,
  STRIPE_CHECKOUT_APPLIED_ACTION,
  STRIPE_CHECKOUT_DUPLICATE_ACTION,
  STRIPE_CHECKOUT_ENTITY,
  STRIPE_CHECKOUT_FINISHED_ACTION,
  STRIPE_CHECKOUT_LINKED_ACTION,
  STRIPE_CHECKOUT_PAYMENT_PROCESSING_ACTION,
} from "./config-snapshot-audit.constants";
import { BILLING_EVENTS } from "./plan-catalog.constants";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

/** The release moment, put 36 hours back (inside the return's 2 days): every session here is from after it unless a case says otherwise. */
jest.mock("./config-snapshot-audit.constants", () => ({
  ...jest.requireActual("./config-snapshot-audit.constants"),
  LOST_CHECKOUTS_SINCE_S: Math.floor(Date.now() / 1000) - 36 * 3600,
}));

const HOUR_S = 3600;
const PACK = "CUSTOMER_PACK_100";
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
          // the coupon sync's two reads after an add-on is attached: no discount, no upcoming invoice
          retrieveSubscriptionWithDiscounts: jest.fn(async (id: string) => ({
            id,
            status: "active",
            discounts: [],
          })),
          previewNextInvoice: jest.fn(async () => null),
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
      const h = buildCheckoutHarness({
        prisma,
        catalog: {
          getVersionForTenant: async () => ({ addonSkus: [], plans: [], definitions: [] }),
        },
        stripe,
        events,
      });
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
        /** The step right after the APPLIED marker, made to break off by the case under test. */
        activation: () => jest.spyOn(billing, "transitionAndEmit"),
        packItems: jest.spyOn(billing.mutations, "adoptCheckoutAddons"),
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
    const notices = async (b: { id: string }, action: string) =>
      (await prisma.auditLog.findMany({ where: { tenantId: b.id, action } })).map((r) =>
        JSON.stringify(r.meta),
      );
    /** What the monthly count gained: one `subscription.resumed` row of $249 for the crossing. */
    const crossings = async (b: { id: string }) =>
      (
        await prisma.billingEvent.findMany({
          where: { tenantId: b.id, type: BILLING_EVENTS.SUBSCRIPTION_RESUMED },
        })
      ).map((e) => Number(e.amountDelta));

    /** The monthly count: every amount the ledger holds for the business. */
    const monthly = async (b: { id: string }) =>
      (await prisma.billingEvent.findMany({ where: { tenantId: b.id } })).reduce(
        (sum, e) => sum + Number(e.amountDelta ?? 0),
        0,
      );
    /** A trial on the $99 plan with a $50 pack x2, paid for in one checkout. */
    async function withPack(w: ReturnType<typeof world>, label: string) {
      const b = await w.business(label, {}, { planKey: "STARTER", basePriceSnapshot: 99 });
      await prisma.tenantAddon.create({
        data: { tenantId: b.id, addonKey: PACK, sku: PACK, quantity: 2, priceSnapshot: 0 },
      });
      const s = w.paid(b);
      const items = w.subs.get(s.subscription).items.data;
      items[0].price.unit_amount = 9900;
      items.push({
        ...items[0],
        id: `${items[0].id}_pack`,
        quantity: 2,
        price: { unit_amount: 5000, product: { name: PACK, metadata: { addonSku: PACK } } },
      });
      return { b, s, item: `${items[0].id}_pack` };
    }
    /** ACTIVE once, the pack attached to its one Stripe item, $99 + 2 x $50 a month, applied once and closed. */
    async function finishedWithPack(o: Awaited<ReturnType<typeof withPack>>) {
      expect(await statusOf(o.b)).toBe(TenantStatus.ACTIVE);
      const packs = await prisma.tenantAddon.findMany({ where: { tenantId: o.b.id } });
      expect(packs.map((a) => [a.stripeItemId, a.active, a.quantity])).toEqual([[o.item, true, 2]]);
      expect(await crossings(o.b)).toHaveLength(1);
      expect(await monthly(o.b)).toBe(199);
      expect(await marks(o.s.id)).toBe(1);
      // two runs that close it at the same moment may each say so: only "is there one" is ever read
      expect(await marks(o.s.id, STRIPE_CHECKOUT_FINISHED_ACTION)).toBeGreaterThan(0);
    }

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
      expect(w.subs.get(s.subscription).status).toBe("canceled");
      const told = await notices(b, AdminAuditAction.STRIPE_DUPLICATE_CHECKOUT);
      expect(told).toHaveLength(1);
      expect(told[0]).toContain(
        "Activated by hand after this pay page was opened. The card subscription is cancelled. " +
          "Refund the card payment, unless it is the payment you recorded.",
      );
      expect(told[0]).toContain(s.subscription);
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
        scheduledPrice: jest.fn(async () => null),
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

    describe("a pay page from before this release", () => {
      const old = { created: LOST_CHECKOUTS_SINCE_S - 1, amount_total: 24900, currency: "usd" };
      const LEFT = AdminAuditAction.STRIPE_PAID_CHECKOUT_NOT_APPLIED;
      const rowsOf = async (b: { id: string }) => {
        const where = { tenantId: b.id };
        return {
          tenant: await prisma.tenant.findUnique({ where: { id: b.id } }),
          sub: await subOf(b),
          addons: await prisma.tenantAddon.findMany({ where }),
          money: await prisma.billingEvent.findMany({ where }),
          mails: await prisma.billingNotificationLog.findMany({ where }),
        };
      };
      const audit = (b: { id: string }, action: string, entityType: string, entityId: string) =>
        prisma.auditLog.create({ data: { tenantId: b.id, action, entityType, entityId } });

      it.each([
        "never handled",
        "paid by hand since",
        "moved to a higher plan by staff since",
        "trial ended on purpose since",
        "an old duplicate whose subscription staff stored since",
        "a linked bank debit whose invoice made it active since",
      ])("%s: nothing changes, and staff are told once", async (since) => {
        const w = world();
        const b = await w.business("lost");
        const s = w.paid(b, { ...old, metadata: { tenantId: b.id, planKey: "STARTER" } });
        const set = (tenant: object, sub: object = {}) =>
          prisma.tenant.update({
            where: { id: b.id },
            data: { ...tenant, subscription: { update: sub } },
          });
        if (since.startsWith("paid by hand")) {
          await set({ status: TenantStatus.ACTIVE }, { externalPayment: true });
          await audit(
            b,
            AdminAuditAction.TENANT_MANUAL_ACTIVATION_MARKER,
            ADMIN_AUDIT_ENTITY,
            b.id,
          );
        }
        if (since.startsWith("moved")) await set({ status: TenantStatus.ACTIVE });
        if (since.startsWith("trial ended"))
          await set({ status: TenantStatus.READ_ONLY, readOnlyReason: "trial_cancelled" });
        if (since.startsWith("an old duplicate")) {
          await set({ status: TenantStatus.ACTIVE }, { stripeSubId: s.subscription });
          await audit(b, STRIPE_CHECKOUT_DUPLICATE_ACTION, STRIPE_CHECKOUT_ENTITY, s.id);
        }
        if (since.startsWith("a linked bank debit"))
          await set({ status: TenantStatus.ACTIVE }, { stripeSubId: s.subscription });
        const inUse = (await subOf(b)).stripeSubId === s.subscription;
        const before = await rowsOf(b);

        await w.finish(b); // the return page changes nothing and tells nobody
        expect(await rowsOf(b)).toEqual(before);
        expect(await notices(b, LEFT)).toEqual([]);

        await w.job();
        expect(await rowsOf(b)).toEqual(before);
        expect(w.subs.get(s.subscription).status).toBe("active");
        expect(w.cancelSubscription).not.toHaveBeenCalled();
        const told = await notices(b, LEFT);
        expect(told).toHaveLength(1);
        expect(told[0]).toContain(
          inUse
            ? "A payment from before this update was not finished. Its subscription is the stored one: " +
                "check the business's status and plan before you cancel it."
            : "A card payment is not applied yet. Its pay page was opened before this update. " +
                "Stripe may still apply it: check the business in RouteFlow first.",
        );
        expect(told[0]).not.toContain("refund");
        for (const part of ["-lost", "249.00 USD", s.subscription]) expect(told[0]).toContain(part);

        await w.job();
        expect(await notices(b, LEFT)).toEqual(told);
        expect(await rowsOf(b)).toEqual(before);
      });

      it("created at the release moment: applied as any later one", async () => {
        const w = world();
        const b = await w.business("boundary");
        const s = w.paid(b, { created: LOST_CHECKOUTS_SINCE_S });

        await w.job();
        await appliedOnce(b, s);
        expect(await notices(b, LEFT)).toEqual([]);
      });

      it("Stripe's late message still applies it, also after the notice", async () => {
        const w = world();
        const b = await w.business("late-message");
        const s = w.paid(b, old);

        await w.job();
        await w.message(s);
        await appliedOnce(b, s);
        await w.job();
        expect(await notices(b, LEFT)).toHaveLength(1);
      });

      it("applied by its message between the job's read and its notice: no notice", async () => {
        const w = world();
        const b = await w.business("in-between");
        const s = w.paid(b, old);
        const leave = w.billing.leaveToStaff.bind(w.billing);
        jest.spyOn(w.billing, "leaveToStaff").mockImplementationOnce(async (...a: unknown[]) => {
          await w.message(s);
          await leave(...a);
        });

        await w.job();
        await appliedOnce(b, s);
        expect(await notices(b, LEFT)).toEqual([]);
      });

      it("applied by its message after the release, then broken off: the job finishes it", async () => {
        const w = world();
        const b = await w.business("late-broken-off");
        const s = w.paid(b, old);
        w.activation().mockRejectedValueOnce(new Error("the database went away"));
        await w.message(s).catch(() => undefined);
        expect(await statusOf(b)).toBe(TenantStatus.TRIAL);

        await w.job();
        await appliedOnce(b, s);
        expect(await notices(b, LEFT)).toEqual([]);
      });

      it("already applied, or a bank debit not paid yet: nothing at all", async () => {
        const w = world();
        const b = await w.business("handled");
        const s = w.paid(b, old);
        await audit(b, STRIPE_CHECKOUT_APPLIED_ACTION, STRIPE_CHECKOUT_ENTITY, s.id);
        const debit = await w.business("old-debit");
        w.paid(debit, { ...old, payment_status: "unpaid" });
        const before = [await rowsOf(b), await rowsOf(debit)];

        await w.job();
        expect([await rowsOf(b), await rowsOf(debit)]).toEqual(before);
        for (const t of [b, debit]) expect(await notices(t, LEFT)).toEqual([]);
      });
    });

    describe("the handling breaks off after the payment was applied", () => {
      const brokenOff = new Error("the database went away");

      it.each(["job", "return", "message"] as const)(
        "an error in the activation: the next %s finishes it, once",
        async (by) => {
          const w = world();
          const o = await withPack(w, `error-${by}`);
          w.activation().mockRejectedValueOnce(brokenOff);
          await w.job();
          expect(await marks(o.s.id)).toBe(1);
          expect(await statusOf(o.b)).toBe(TenantStatus.TRIAL);

          if (by === "return") expect(await w.finish(o.b)).toEqual({ status: "done" });
          else await (by === "job" ? w.job() : w.message(o.s));
          await finishedWithPack(o);
          await w.job();
          await w.message(o.s);
          await finishedWithPack(o);
        },
      );

      it("an error on the add-on: processing until it is attached, then done", async () => {
        const w = world();
        const o = await withPack(w, "pack-error");
        w.packItems.mockRejectedValueOnce(brokenOff).mockRejectedValueOnce(brokenOff);

        await w.job();
        expect(await monthly(o.b)).toBe(99);
        expect(await w.finish(o.b)).toEqual({ status: "processing" });
        expect(await w.finish(o.b)).toEqual({ status: "done" });
        await finishedWithPack(o);
      });

      it("the job alone retries a failed add-on step, then a failed price step", async () => {
        const w = world();
        const o = await withPack(w, "job-retries");
        w.packItems.mockRejectedValueOnce(brokenOff);
        const price = jest.spyOn(w.billing, "syncStripeSubscriptionPrice");
        price.mockClear();

        await w.job(); // breaks off at the add-on
        expect(price).not.toHaveBeenCalled();
        price.mockRejectedValueOnce(brokenOff);
        await w.job(); // attaches it, breaks off at the price
        expect(price).toHaveBeenCalledTimes(1);
        expect(await marks(o.s.id, STRIPE_CHECKOUT_FINISHED_ACTION)).toBe(0);
        await w.job();
        await finishedWithPack(o);
        await w.job(); // closed: nothing runs again
        expect(price).toHaveBeenCalledTimes(2);
      });

      it("the return never says done before the business is ACTIVE; one marker of each kind, $249 once", async () => {
        const w = world();
        const b = await w.business("not-done");
        const s = w.paid(b);
        w.activation().mockRejectedValueOnce(brokenOff).mockRejectedValueOnce(brokenOff);
        const error = jest.spyOn(Logger.prototype, "error");
        await w.job();
        expect(error.mock.calls.map((c) => String(c[0])).join()).toContain(
          `${s.id} for tenant ${b.id} not finished, tried again later`,
        );
        expect(await w.finish(b)).toEqual({ status: "processing" });
        expect(await statusOf(b)).toBe(TenantStatus.TRIAL);

        await w.job();
        await appliedOnce(b, s);
        expect(await monthly(b)).toBe(249);
        expect(await marks(s.id, STRIPE_CHECKOUT_FINISHED_ACTION)).toBe(1);
        expect(await w.finish(b)).toEqual({ status: "done" });
      });

      it("a business deleted in between stays as it is", async () => {
        const w = world();
        const b = await w.business("deleted");
        w.paid(b);
        w.activation().mockRejectedValueOnce(brokenOff);
        await w.job();
        await prisma.tenant.update({ where: { id: b.id }, data: { deletedAt: new Date() } });

        await w.job();
        expect(await statusOf(b)).toBe(TenantStatus.TRIAL);
        expect(await crossings(b)).toEqual([]);
      });

      it("the server stops between the two (no error is ever raised): the job finishes it", async () => {
        const w = world();
        const o = await withPack(w, "stopped");
        let reached = () => undefined as void;
        const applied = new Promise<void>((r) => (reached = r));
        w.activation().mockImplementationOnce(() => {
          reached();
          return new Promise(() => undefined);
        });
        void w.message(o.s); // never answers
        await applied;
        expect(await marks(o.s.id)).toBe(1);

        await w.job();
        await finishedWithPack(o);
      });

      it("two runs at once finish it once, with one add-on", async () => {
        const w = world();
        const o = await withPack(w, "two");
        w.activation().mockRejectedValueOnce(brokenOff);
        await w.job();

        await Promise.allSettled([w.job(), w.finish(o.b), w.message(o.s)]);
        await w.job();
        await finishedWithPack(o);
      });

      it.each([
        ["the owner ends the trial", TenantStatus.READ_ONLY, "trial_cancelled"],
        ["the plan is cancelled", TenantStatus.READ_ONLY, "subscription_cancelled"],
        ["Stripe's cancellation arrives", TenantStatus.CANCELLED, "stripe_cancelled"],
        ["an admin cancels", TenantStatus.CANCELLED, null],
        ["an admin locks it", TenantStatus.READ_ONLY, "admin_set"],
      ])("%s in between: not activated again, and staff are told", async (_l, status, reason) => {
        const w = world();
        const b = await w.business("cancelled");
        const s = w.paid(b);
        w.activation().mockRejectedValueOnce(brokenOff);
        await w.job();
        await prisma.tenant.update({
          where: { id: b.id },
          data: { status, readOnlyReason: reason },
        });

        await w.job();
        await w.finish(b);
        await w.message(s);
        expect(await statusOf(b)).toBe(status);
        expect(await crossings(b)).toEqual([]);
        expect(await marks(s.id, STRIPE_CHECKOUT_FINISHED_ACTION)).toBe(1);
        const told = { tenantId: b.id, action: AdminAuditAction.PAID_WHILE_ADMIN_LOCKED };
        expect(await prisma.auditLog.count({ where: told })).toBe(1);
      });

      it("the trial runs out in between: it was paid for, so it is activated", async () => {
        const w = world();
        const b = await w.business("ran-out");
        const s = w.paid(b);
        w.activation().mockRejectedValueOnce(brokenOff);
        await w.job();
        await prisma.tenant.update({
          where: { id: b.id },
          data: { status: TenantStatus.READ_ONLY, readOnlyReason: "trial_expired" },
        });

        await w.job();
        await appliedOnce(b, s);
      });

      it.each(["trial_expired", "subscription_cancelled"])(
        "paid while read-only (%s), then staff extend the trial: activated, and no notice",
        async (readOnlyReason) => {
          const w = world();
          const b = await w.business(
            "extended",
            { status: TenantStatus.READ_ONLY, readOnlyReason },
            { planKey: "STARTER", basePriceSnapshot: 99 },
          );
          const s = w.paid(b);
          w.subs.get(s.subscription).items.data[0].price.unit_amount = 9900;
          w.activation().mockRejectedValueOnce(brokenOff);
          await w.job();
          await prisma.tenant.update({
            where: { id: b.id },
            data: { status: TenantStatus.TRIAL, readOnlyReason: null },
          });

          await w.job();
          await w.job();
          expect(await statusOf(b)).toBe(TenantStatus.ACTIVE);
          expect(await crossings(b)).toEqual([99]);
          expect(await monthly(b)).toBe(99);
          expect(await marks(s.id, STRIPE_CHECKOUT_FINISHED_ACTION)).toBe(1);
          expect(await notices(b, AdminAuditAction.PAID_WHILE_ADMIN_LOCKED)).toEqual([]);
        },
      );

      it.each([
        [TenantStatus.ACTIVE, "another"],
        [TenantStatus.TRIAL, "another"],
        [TenantStatus.TRIAL, "no"],
      ])(
        "the business is %s and %s subscription is stored by now: activates nothing, and staff are told once",
        async (status, stored) => {
          const w = world();
          const b = await w.business("replaced");
          const s = w.paid(b);
          w.activation().mockRejectedValueOnce(brokenOff);
          await w.job();
          await prisma.tenant.update({ where: { id: b.id }, data: { status } });
          await prisma.tenantSubscription.update({
            where: { tenantId: b.id },
            data: { stripeSubId: stored === "no" ? null : `sub_other_${b.id}` },
          });

          await w.job();
          await w.job();
          expect(await statusOf(b)).toBe(status);
          expect(await crossings(b)).toEqual([]);
          const told = await notices(b, AdminAuditAction.STRIPE_PAID_CHECKOUT_NOT_APPLIED);
          expect(told).toHaveLength(1);
          expect(told[0]).toContain(
            stored === "no"
              ? "no subscription is stored"
              : "its subscription is not the stored one",
          );
          expect(told[0]).toContain(
            "or cancel the subscription. If you cancel it, refund the payment too, unless it is the payment you recorded.",
          );
          expect(told[0]).toContain(s.subscription);
        },
      );

      it("paid after a cancelled plan, extended, then that trial runs out: activated", async () => {
        const w = world();
        const b = await w.business("extended-ran-out", {
          status: TenantStatus.READ_ONLY,
          readOnlyReason: "subscription_cancelled",
        });
        const s = w.paid(b);
        w.activation().mockRejectedValueOnce(brokenOff);
        await w.job();
        await prisma.tenant.update({
          where: { id: b.id },
          data: { readOnlyReason: "trial_expired" },
        });

        await w.job();
        await appliedOnce(b, s);
      });

      it("a marker from before this release is left alone, and its return is done", async () => {
        const w = world();
        const b = await w.business("old");
        const s = w.paid(b);
        await prisma.tenantSubscription.update({
          where: { tenantId: b.id },
          data: { stripeSubId: s.subscription },
        });
        await prisma.auditLog.create({
          data: {
            tenantId: b.id,
            action: STRIPE_CHECKOUT_APPLIED_ACTION,
            entityType: STRIPE_CHECKOUT_ENTITY,
            entityId: s.id,
            meta: { toPlanKey: "GROWTH", subscriptionId: s.subscription },
          },
        });

        await w.job();
        expect(w.getSubscription).not.toHaveBeenCalled();
        expect(await w.finish(b)).toEqual({ status: "done" });
        await w.message(s);
        expect(await statusOf(b)).toBe(TenantStatus.TRIAL);
        expect(await marks(s.id, STRIPE_CHECKOUT_FINISHED_ACTION)).toBe(0);
      });
    });
  },
);
