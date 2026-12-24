/**
 * W-2917 Ask to Pay, against real Postgres: two presses at once send one set, and a request opens Pay now for that one
 * business until it pays. Stand-ins: the mail provider, the plan catalog and the plan resolver. Throwaway `qa-*` tenants.
 */
import { randomUUID } from "crypto";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { Pool } from "pg";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { fakeStripeProducts } from "../testing/fake-stripe-products";
import { strictFake, strictMisses } from "../testing/strict-fake";
import { PlatformAdminService } from "../platform-admin/platform-admin.service";
import { BillingEventService } from "./billing-event.service";
import { BillingNotificationService } from "./billing-notification.service";
import { BillingService } from "./billing.service";
import { STRIPE_CHECKOUT_APPLIED_ACTION } from "./config-snapshot-audit.constants";
import { MrrService } from "./mrr.service";
import { PayRequestService } from "./pay-request.service";
import { PlanCatalogService } from "./plan-catalog.service";
import { PlatformPricingService } from "./platform-pricing.service";
import { SubscriptionService } from "./subscription.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-2917 Ask to Pay (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let subs: SubscriptionService;
  let requests: PayRequestService;
  const ids: string[] = [];
  const misses = strictMisses();
  const sendPlatform = jest.fn(async (_m: any) => ({ delivered: true }));

  beforeAll(() => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    const catalog = {
      getVersionForTenant: async () => ({
        definitions: [{ planKey: "GROWTH", monthlyPrice: 149, annualPrice: 1490, isCustom: false }],
        addonSkus: [],
      }),
    };
    const plan = { planKey: "GROWTH", planName: "Growth", status: "ACTIVE", planVersionId: "v" };
    subs = new SubscriptionService(
      prisma as any,
      catalog as any,
      { resolve: async () => plan } as any,
      {} as any,
    );
    requests = new PayRequestService(
      prisma as any,
      subs,
      {} as any,
      {
        checkoutPayNowLines: async () => ({
          lines: [],
          total: 149,
          firstChargeAt: new Date(Date.now() + 86_400_000),
        }),
      } as any,
      { resolveTenantPricing: async () => ({ source: "catalog" }) } as any,
      new BillingNotificationService(prisma as any, { sendPlatform } as any),
      { invalidate: () => undefined } as any,
    );
  });
  beforeEach(() => sendPlatform.mockClear());
  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { tenantId: { in: ids } } });
    await prisma.rfInvoice.deleteMany({ where: { tenantId: { in: ids } } });
    await prisma.user.deleteMany({ where: { tenantId: { in: ids } } });
    await prisma.tenant.deleteMany({ where: { id: { in: ids } } });
    await prisma.$disconnect();
    await pool.end();
  });

  /** No card, nothing recorded, two admins and one switched off. ACTIVE unless `o` says otherwise. */
  async function business(o: Partial<Prisma.TenantCreateInput> = {}) {
    const slug = `qa-ask-${randomUUID().slice(0, 8)}`;
    assertTestTenant(slug, { context: "pay-request.db.spec.ts" });
    const { id } = await prisma.tenant.create({
      data: { name: slug, slug, status: TenantStatus.ACTIVE, class: TenantClass.PRODUCTION, ...o },
    });
    ids.push(id);
    const user = (name: string, status: "ACTIVE" | "INACTIVE") => ({
      tenantId: id,
      username: `${name}-${slug}`,
      email: `${name}@${slug}.test`,
      password: "x",
      role: "TENANT_ADMIN" as const,
      status,
    });
    await prisma.user.createMany({
      data: [user("one", "ACTIVE"), user("two", "ACTIVE"), user("off", "INACTIVE")],
    });
    return id;
  }
  const payNow = async (id: string) => {
    const { eligible, reason } = (await subs.getSubscription(id)).selfPay;
    return { eligible, reason };
  };
  const paid = (tenantId: string, action: string) =>
    prisma.auditLog.create({
      data: { tenantId, action, entityType: "tenant", entityId: tenantId },
    });

  it("two presses at once: one record, one audit row naming who asked, one mail per active admin", async () => {
    const id = await business();
    const [a, b] = await Promise.all([requests.ask(id, "staff"), requests.ask(id, "staff")]);
    expect([a, b].filter((r) => r.alreadySentAt)).toHaveLength(1);
    expect(sendPlatform).toHaveBeenCalledTimes(2);
    expect(await prisma.billingNotificationLog.count({ where: { tenantId: id } })).toBe(1);
    const audit = await prisma.auditLog.findMany({ where: { tenantId: id } });
    expect(audit.map((r) => [r.action, r.userId])).toEqual([["TENANT_PAY_REQUESTED", "staff"]]);
  });

  it("a request opens Pay now for that business only, and its payment closes it for good", async () => {
    const [asked, other] = [await business(), await business()];
    expect(await payNow(asked)).toEqual({ eligible: false, reason: "active_no_card" });
    await requests.ask(asked, "staff");
    expect(await payNow(asked)).toEqual({ eligible: true, reason: "active_no_card" });
    expect(await payNow(other)).toEqual({ eligible: false, reason: "active_no_card" });

    await paid(asked, STRIPE_CHECKOUT_APPLIED_ACTION);
    expect(await payNow(asked)).toEqual({ eligible: false, reason: "active_no_card" });
    const { asked: row } = await requests.view(asked);
    expect(row).toMatchObject({ open: false, settledAt: expect.any(Date), settledBy: "card" });
  });

  it.each([
    AdminAuditAction.TENANT_MANUAL_ACTIVATION_MARKER,
    AdminAuditAction.RF_INVOICE_MARKED_PAID,
  ])("%s closes it as well", async (action) => {
    const id = await business();
    await requests.ask(id, "staff");
    await paid(id, action);
    expect(await payNow(id)).toEqual({ eligible: false, reason: "active_no_card" });
  });

  it("an open RouteFlow invoice still wins after a request", async () => {
    const id = await business();
    await requests.ask(id, "staff");
    await prisma.rfInvoice.create({
      data: {
        tenantId: id,
        number: `QA-${id.slice(0, 8)}`,
        status: "OPEN",
        amount: 149,
      },
    });
    expect(await payNow(id)).toEqual({ eligible: false, reason: "invoiced" });
  });

  it("a trial on a plan with no list price: no price yet, then the price staff save is the one asked for", async () => {
    const db = prisma as any;
    const noop: any = { invalidate: jest.fn() };
    const stripe: any = strictFake(
      { isConfigured: true, client: { products: fakeStripeProducts().products } },
      "stripe",
      misses,
    );
    const catalog = new PlanCatalogService(db);
    const priceless = {
      planKey: "ENTERPRISE",
      name: "Enterprise",
      monthlyPrice: null,
      annualPrice: null,
      isCustom: true,
    };
    jest
      .spyOn(catalog, "getVersionForTenant")
      .mockResolvedValue({ definitions: [priceless], addonSkus: [] } as any);
    const pricing = new PlatformPricingService(db, catalog, stripe);
    const events = new BillingEventService(db);
    const billing = new BillingService(db, stripe, noop, noop, events, pricing, noop, noop, {
      checkoutAddonLines: async () => ({ lineItems: [], skus: [], invalid: [] }),
    } as any);
    const admin = new PlatformAdminService(
      db,
      noop,
      noop,
      noop,
      billing,
      pricing,
      catalog,
      noop,
      noop,
      events,
      noop,
      noop,
      { log: async () => undefined } as any,
      new MrrService(db),
      noop,
      noop,
      noop,
      stripe,
    );
    const trialEndsAt = new Date(Date.now() + 9 * 86_400_000);
    const id = await business({ status: "TRIAL", plan: "ENTERPRISE", trialEndsAt });
    const ent = { planKey: "ENTERPRISE", planName: "Enterprise", status: "TRIAL", trialEndsAt };
    const subscriptions = new SubscriptionService(
      db,
      catalog,
      { resolve: async () => ent } as any,
      noop,
      undefined,
      undefined,
      undefined,
      undefined,
      pricing,
    );
    const real = new PayRequestService(
      db,
      subscriptions,
      noop,
      billing,
      pricing,
      new BillingNotificationService(db, { sendPlatform } as any),
      { invalidate: () => undefined } as any,
    );

    expect(await real.view(id)).toMatchObject({ price: null, needsPrice: true });
    await expect(real.ask(id, "staff")).rejects.toMatchObject({ status: 409 });

    await admin.updateTenantPriceOverride(id, { monthly: 100 }, null);
    // with days left the mail goes out only once the checkout itself takes their card
    const { eligible } = (await subscriptions.getSubscription(id)).selfPay;
    expect(await real.view(id)).toMatchObject({
      price: { monthly: 100, source: "override" },
      blocked: eligible ? null : expect.stringContaining("Not ready yet"),
      needsPrice: false,
    });

    ent.trialEndsAt = new Date(Date.now() - 86_400_000);
    await prisma.tenant.update({ where: { id }, data: { trialEndsAt: ent.trialEndsAt } });
    expect(await real.view(id)).toMatchObject({ blocked: null });
    expect((await real.ask(id, "staff")).sent).toHaveLength(2);
    expect(sendPlatform.mock.calls[0][0].text).toContain("the Enterprise plan: $100.00 a month.");
  });
});
