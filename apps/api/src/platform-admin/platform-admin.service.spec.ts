// SA-733 D8: the price-override flow runs under a per-tenant Postgres advisory lock; there is no database
// here, so the lock is a PASS-THROUGH that still runs the body (error classes stay real).
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
}));

jest.mock("../billing/needs-reconcile", () =>
  require("../testing/needs-reconcile-mock").needsReconcileMock(),
);
import { Prisma } from "@prisma/client";
import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Logger,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { JwtService } from "@nestjs/jwt";
import { ConfigService } from "@nestjs/config";
import { PlatformAdminService, isPublicWebBase } from "./platform-admin.service";
import { PrismaService } from "../prisma/prisma.service";
import { EmailService } from "../email/email.service";
import { BillingService } from "../billing/billing.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { ProrationService } from "../billing/proration.service";
import { PlatformPricingService } from "../billing/platform-pricing.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { BillingEventService } from "../billing/billing-event.service";
import { MeterService } from "../billing/meter.service";
import { MrrService } from "../billing/mrr.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanTransitionConfigService } from "../billing/plan-transition-config.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { assertSubscribeNotYearlyRow } from "../billing/subscribe-cycle-guard";
import { StripeService } from "../billing/stripe.service";
import { fakeStripeSubscription } from "../testing/fake-stripe-subscription";
import { ScheduledPriceChangeService } from "../billing/scheduled-price-change";
import { TenantStatusGuard } from "../tenant/tenant-status.guard";
import { SubscriptionBillingExtras } from "../billing/subscription-billing-extras";
import { AuditService } from "../audit/audit.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { TenantMirrorService } from "./tenant-mirror.service";
import { AdminAuditAction } from "./audit-actions.constant";
import { roundMoney } from "@routeflow/pricing";
import * as manualActivationAddons from "../billing/manual-activation-addons";
import { UserRole } from "@prisma/client";
import { DunningService } from "../billing/dunning.service";
import { isLinkPending } from "../billing/link-pending";
import { PICKUP_CLAIM_ACTION } from "../audit/audit-actions.constant";
import {
  STRIPE_CHECKOUT_LINK_ENTITY,
  STRIPE_CHECKOUT_LINKED_ACTION,
  STRIPE_CHECKOUT_UNLINKED_ACTION,
} from "../billing/config-snapshot-audit.constants";

/**
 * P1 regression: platform-admin lifecycle mutations MUST emit a purpose-built
 * audit row keyed to the TARGET tenant (tenantId=target, userId=super-admin,
 * entityType="tenant", entityId=target, structured action code). Before this,
 * only the generic interceptor logged these with tenantId=null, so they never
 * surfaced under a per-tenant filter — and impersonation writes weren't logged
 * at all despite the controller claiming they were.
 */
describe("PlatformAdminService — audit provenance", () => {
  let service: PlatformAdminService;
  let module: TestingModule;
  let prisma: ReturnType<typeof createMockPrisma>;
  let auditLog: jest.Mock;
  let planCatalogService: { getPublishedVersion: jest.Mock };
  let prorationService: { proratedDiff: jest.Mock };
  let entitlementsService: { resolve: jest.Mock; invalidate: jest.Mock };
  let billingEventService: { emit: jest.Mock };
  let meterService: { readAll: jest.Mock };
  let featureOverrides: { allActive: jest.Mock };
  let planTransition: {
    isEnabled: jest.Mock;
    prepare: jest.Mock;
    onPlanChange: jest.Mock;
    transactionOptions: jest.Mock;
    invalidateCaches: jest.Mock;
  };
  let platformPricingService: {
    resolveTenantPricing: jest.Mock;
    scheduledPrice: jest.Mock;
    resolveCatalogPricing?: jest.Mock;
  };
  let mrrService: {
    computeOverview: jest.Mock;
    priceTenant: jest.Mock;
    priceSubscription: jest.Mock;
    payingPriceClasses: jest.Mock;
  };
  // WP3b: named so the createTenant — LITE plan describe block can assert on the checkout
  // options passed through and on the welcome email body, instead of re-deriving them via
  // module.get() (every other collaborator mock here is already reachable this way).
  let billingServiceMock: {
    createCheckoutSession: jest.Mock;
    syncStripeSubscriptionPrice: jest.Mock;
    pushResolvedPriceToStripe: jest.Mock;
  };
  let emailServiceMock: {
    send: jest.Mock;
    sendTenantWelcomeEmail: jest.Mock;
    sendSetPasswordEmail: jest.Mock;
  };
  // #2439: named so the WEB_URL tests can point `urls.web` at a public host or localhost.
  let configMock: { get: jest.Mock };
  let tenantMirror: { upsert: jest.Mock };
  // SA-733r7 PR-B3: every exit from a dunning pause clears Stripe pause_collection after its commit.
  let dunning: { clearPauseAfterCommit: jest.Mock };
  // the owed-invoice re-read of the PAYMENT_OVERDUE guard
  let stripeMock: {
    isConfigured: boolean;
    getSubscription: jest.Mock;
    getCustomer: jest.Mock;
    getInvoiceFacts: jest.Mock;
  };

  const ADMIN_ID = "super-1";
  const TENANT_ID = "tenant-1";

  beforeEach(async () => {
    prisma = createMockPrisma();
    // createMockPrisma omits these models; the service touches them.
    (prisma as any).billingEvent = { findMany: jest.fn().mockResolvedValue([]) }; // W-3058: no move of its own
    (prisma as any).tenantSubscription = {
      upsert: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockResolvedValue(null),
      // getBillingOverview()'s subscriptions list (REG-743-N4).
      findMany: jest.fn().mockResolvedValue([]),
      // B216: updateStatus()'s admin-reactivation downgrade-disarm write (count 0 by default).
      // SA-485b: updatePlan's compare-and-set moves the plan (its data carries planKey) — by default the
      // row still holds what it read (count 1); a test wanting the lost race sets count 0 itself.
      updateMany: jest.fn(async (args: any) => ({ count: args?.data?.planKey ? 1 : 0 })),
      // ADMIN-UPDATEPLAN-1: updatePlan()'s downgrade-scheduling write (mirrors
      // SubscriptionMutationService.downgrade(), which also uses a plain update — the row
      // must already exist to carry a periodEnd to schedule against).
      update: jest.fn().mockResolvedValue({}),
      // B556: createTenant()/register() now create a subscription row alongside the tenant.
      create: jest.fn().mockResolvedValue({}),
    };
    // PR4a: the activation auto-voids covered OPEN RouteFlow invoices inside its transaction; none by default.
    (prisma as any).rfInvoice = {
      // the window anchor: the earliest OPEN invoice with a period (none by default -> the window starts now)
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    // getStats()'s weekly funnel reads demo bookings (W3 M1); createMockPrisma has no such model.
    (prisma as any).demoBooking = { findMany: jest.fn().mockResolvedValue([]) };
    (prisma as any).auditLog = {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      // S3: activateManualSubscription writes its billing marker row inside the transaction.
      create: jest.fn().mockResolvedValue({}),
      // PR4a: the repeat guard looks for the same payment's marker just written (none by default)
      findFirst: jest.fn().mockResolvedValue(null),
    };
    // createMockPrisma's default $transaction mock builds `tx` from its internal model
    // set, which — like the top level — omits tenantSubscription. updatePlan writes
    // both tenant and tenantSubscription inside one transaction, so extend tx to carry
    // it too (reusing the same mock instance the top-level assertions read from).
    (prisma.$transaction as jest.Mock).mockImplementation((fn: any) =>
      fn({ ...prisma, tenantSubscription: (prisma as any).tenantSubscription }),
    );

    auditLog = jest.fn().mockResolvedValue(undefined);
    // Default: unseeded catalog — MRR/entitlements tests override per-case.
    planCatalogService = { getPublishedVersion: jest.fn().mockResolvedValue(null) };
    prorationService = { proratedDiff: jest.fn().mockReturnValue(0) };
    entitlementsService = { resolve: jest.fn(), invalidate: jest.fn() };
    billingEventService = { emit: jest.fn().mockResolvedValue({}) };
    meterService = { readAll: jest.fn() };
    // Every pre-existing test in this file exercises a tenant with no override rows, so this
    // collaborator-contract addition (Opus review of 8130b204, item 4) defaults to "no
    // override" — the same raw-entitlements behavior those tests already assert on.
    featureOverrides = { allActive: jest.fn().mockResolvedValue(new Map()) };
    planTransition = {
      isEnabled: jest.fn().mockResolvedValue(true),
      prepare: jest.fn().mockResolvedValue({ enabled: true, planAllows: null }),
      onPlanChange: jest.fn().mockResolvedValue({ action: "none" }),
      transactionOptions: jest.fn().mockReturnValue(undefined),
      invalidateCaches: jest.fn(),
    };
    platformPricingService = {
      resolveTenantPricing: jest.fn(),
      scheduledPrice: jest.fn().mockResolvedValue(null), // W-3058: what a waiting move costs, read by the price notices
    };
    platformPricingService.resolveTenantPricing.mockResolvedValue({
      planKey: "ENTERPRISE",
      planName: "Enterprise",
      monthly: 800,
      annual: 8000,
      source: "override",
      currency: "usd",
    });
    // Default: zeroed overview — the getStats-enrichment describe block below overrides
    // per-case to prove getStats() reads MrrService, not a re-derived estimate.
    mrrService = {
      // SA-1539: the tab classifier prices the paying-set rows through MrrService in one batch.
      payingPriceClasses: jest.fn().mockResolvedValue(new Map()),
      computeOverview: jest.fn().mockResolvedValue({
        mrr: 0,
        baseMrr: 0,
        addonMrr: 0,
        discountTotal: 0,
        payingTenants: 0,
        trialTenants: 0,
        readOnlyTenants: 0,
        byPlan: [],
        ledgerMrr: 0,
        momDelta: 0,
      }),
      priceTenant: jest.fn().mockResolvedValue(0),
      // B557: real per-row pricing (mirrors MrrService.priceSubscription() exactly) so the
      // updateStatus()/activateManualSubscription() compensating-delta tests can assert on the
      // actual computed amount rather than a stubbed constant.
      priceSubscription: jest.fn(
        (
          sub: { basePriceSnapshot: unknown; discount?: unknown },
          addons: { priceSnapshot: unknown; quantity: number }[],
        ) => {
          const base = sub.basePriceSnapshot != null ? Number(sub.basePriceSnapshot) : 0;
          const discount = Number(sub.discount ?? 0);
          const addonSum = addons.reduce(
            (sum, a) => sum + (a.priceSnapshot != null ? Number(a.priceSnapshot) : 0) * a.quantity,
            0,
          );
          return roundMoney(base - discount + addonSum);
        },
      ),
    };
    configMock = { get: jest.fn().mockReturnValue({ secret: "s", expiresIn: "15m" }) };
    emailServiceMock = {
      send: jest.fn().mockResolvedValue(undefined),
      // #2439: createTenant's welcome email.
      sendTenantWelcomeEmail: jest.fn().mockResolvedValue({ delivered: true, transport: "smtp" }),
      // W-2442: the set-password link of the admin reset and of createTenantAdmin.
      sendSetPasswordEmail: jest.fn().mockResolvedValue({ delivered: true, transport: "smtp" }),
    };
    billingServiceMock = {
      createCheckoutSession: jest.fn().mockRejectedValue(new Error("no stripe")),
      syncStripeSubscriptionPrice: jest.fn().mockResolvedValue({ synced: false }),
      // D8: the override flow pushes to Stripe FIRST; no live subscription by default.
      pushResolvedPriceToStripe: jest
        .fn()
        .mockResolvedValue({ synced: false, reason: "no_active_stripe_subscription" }),
    };
    // R18: the mirror call sites are best-effort — tests that care override upsert to reject.
    tenantMirror = { upsert: jest.fn().mockResolvedValue(undefined) };
    dunning = { clearPauseAfterCommit: jest.fn().mockResolvedValue(undefined) };
    stripeMock = {
      isConfigured: false,
      getSubscription: jest.fn().mockResolvedValue({ status: "active", customer: "cus_1" }),
      getCustomer: jest.fn().mockResolvedValue({ id: "cus_1" }),
      getInvoiceFacts: jest.fn().mockResolvedValue({
        status: "open",
        amountPaid: 0,
        amountDue: 4900,
        amountRemaining: 4900,
        paymentProcessing: false,
        nextPaymentAttempt: null,
        attemptCount: 2,
        subscriptionId: "sub_1",
        hostedInvoiceUrl: "https://pay.example.test/i/in_1",
      }),
    };

    module = await Test.createTestingModule({
      providers: [
        PlatformAdminService,
        { provide: PrismaService, useValue: prisma },
        { provide: JwtService, useValue: { sign: jest.fn().mockReturnValue("signed.jwt") } },
        { provide: ConfigService, useValue: configMock },
        { provide: EmailService, useValue: emailServiceMock },
        { provide: BillingService, useValue: billingServiceMock },
        { provide: PlanCatalogService, useValue: planCatalogService },
        { provide: ProrationService, useValue: prorationService },
        { provide: PlatformPricingService, useValue: platformPricingService },
        { provide: EntitlementsService, useValue: entitlementsService },
        { provide: BillingEventService, useValue: billingEventService },
        { provide: MeterService, useValue: meterService },
        { provide: TenantStatusGuard, useValue: { invalidate: jest.fn() } },
        { provide: SubscriptionBillingExtras, useValue: { forget: jest.fn() } },
        { provide: AuditService, useValue: { log: auditLog } },
        { provide: MrrService, useValue: mrrService },
        { provide: TenantMirrorService, useValue: tenantMirror },
        { provide: FeatureOverrideService, useValue: featureOverrides },
        { provide: PlanTransitionConfigService, useValue: planTransition },
        { provide: StripeService, useValue: stripeMock },
        { provide: DunningService, useValue: dunning },
      ],
    }).compile();

    service = module.get<PlatformAdminService>(PlatformAdminService);
  });

  it("logs TENANT_SUSPENDED against the target tenant with the acting admin", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      class: "PRODUCTION",
    } as any);
    prisma.tenant.update.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      status: "SUSPENDED",
    } as any);

    await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);

    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        userId: ADMIN_ID,
        action: "TENANT_SUSPENDED",
        entityType: "tenant",
        entityId: TENANT_ID,
      }),
    );
  });

  it("maps a reactivation to TENANT_REACTIVATED", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      class: "PRODUCTION",
    } as any);
    prisma.tenant.update.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      status: "ACTIVE",
    } as any);

    await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: "TENANT_REACTIVATED", tenantId: TENANT_ID }),
    );
  });

  // B461 (SA-1116): the super-admin's tenant-admin password reset also kills a pending login-email change, in the
  // same transaction as the password write (one `$transaction`, the user update first, then the burn).
  it("resetTenantAdminPassword burns the admin's pending email change in the password write's transaction", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      class: "PRODUCTION",
    } as any);
    const adminRow = {
      id: "adm1",
      username: "acme_admin",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      deletedAt: null,
    };
    prisma.user.findFirst.mockResolvedValue(adminRow as any);
    prisma.user.findUnique.mockResolvedValue(adminRow as any);
    prisma.user.update.mockResolvedValue({} as any);
    (prisma.$transaction as jest.Mock).mockClear();

    const out = await service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID);

    expect(out.username).toBe("acme_admin");
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "adm1" },
        data: expect.objectContaining({ forcePasswordChange: true }),
      }),
    );
    const sql = (prisma.$executeRaw as jest.Mock).mock.calls.map((c: unknown[]) => String(c[0]));
    expect(sql.some((s: string) => s.includes('UPDATE "UserEmailChange"'))).toBe(true);
    expect((prisma.$executeRaw as jest.Mock).mock.calls.at(-1)?.slice(1)).toEqual([["adm1"]]);
  });

  // W-2442: the super admin's reset of a business admin: one chooser, coded refusals, a locked re-check, sessions ended
  // in the same transaction, the set-password link minted inside it and sent after the commit.
  describe("resetTenantAdminPassword — W-2442", () => {
    const row = (over: Record<string, unknown> = {}) => ({
      id: "adm1",
      username: "acme_admin",
      email: "ada@acme.test",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      tenantId: TENANT_ID,
      deletedAt: null,
      lastLoginAt: new Date("2026-12-01T00:00:00Z"),
      createdAt: new Date("2026-10-01T00:00:00Z"),
      ...over,
    });
    const codeOf = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        const r = (e as { getResponse(): { code?: string } }).getResponse();
        return { status: (e as { getStatus(): number }).getStatus(), code: r.code };
      }
      throw new Error("expected a refusal");
    };
    const raw = () =>
      (prisma.$executeRaw as jest.Mock).mock.calls.map((c: unknown[]) =>
        (c[0] as unknown as string[]).join("?"),
      );
    const arrange = (admin: Record<string, unknown> = row(), locked = admin) => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        name: "Acme Foods",
      } as any);
      prisma.user.findFirst.mockResolvedValue(admin as any);
      prisma.user.findUnique.mockResolvedValue(locked as any);
      prisma.user.update.mockResolvedValue({} as any);
      (prisma.$transaction as jest.Mock).mockClear();
      (prisma.$executeRaw as jest.Mock).mockClear();
      prisma.user.update.mockClear();
      prisma.passwordResetToken.create.mockClear();
      prisma.passwordResetToken.updateMany.mockClear();
      auditLog.mockClear();
      emailServiceMock.sendSetPasswordEmail.mockClear();
      emailServiceMock.sendSetPasswordEmail.mockResolvedValue({
        delivered: true,
        transport: "smtp",
      });
    };

    it("mints, mails, masks and audits the address and username read under the lock, not the first read", async () => {
      arrange(
        row({ email: "old@acme.test", username: "old_name" }),
        row({ email: "new@acme.test", username: "new_name" }),
      );
      const out = await service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID, "adm1");
      const mail = emailServiceMock.sendSetPasswordEmail.mock.calls[0][0];
      expect(mail).toMatchObject({ to: "new@acme.test", username: "new_name" });
      expect(out).toMatchObject({ username: "new_name", emailTo: "n***@acme.test" });
      expect(JSON.stringify(auditLog.mock.calls)).toContain("new_name");
      expect(JSON.stringify(auditLog.mock.calls)).not.toContain("old_name");
    });

    it("a locked row with no role is refused too: nothing written, minted or mailed", async () => {
      const { role: _drop, ...noRole } = row();
      arrange(row(), noRole);
      const out = await codeOf(service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID, "adm1"));
      expect(out).toEqual({ status: 404, code: API_ERROR_CODES.TENANT_ADMIN_NOT_FOUND });
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
      expect(emailServiceMock.sendSetPasswordEmail).not.toHaveBeenCalled();
    });

    it("a row that is no longer a TENANT_ADMIN under the lock gives 404 TENANT_ADMIN_NOT_FOUND and writes nothing", async () => {
      arrange(row(), row({ role: "OPERATOR" }));
      const out = await codeOf(service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID, "adm1"));
      expect(out).toEqual({ status: 404, code: API_ERROR_CODES.TENANT_ADMIN_NOT_FOUND });
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
      expect(emailServiceMock.sendSetPasswordEmail).not.toHaveBeenCalled();
    });

    it("a userId must be a non-deleted TENANT_ADMIN of THIS tenant, else 404 TENANT_ADMIN_NOT_FOUND and nothing is written", async () => {
      arrange();
      prisma.user.findFirst.mockResolvedValue(null);
      const out = await codeOf(service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID, "u-other"));
      expect(out).toEqual({ status: 404, code: API_ERROR_CODES.TENANT_ADMIN_NOT_FOUND });
      expect(prisma.user.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { tenantId: TENANT_ID, role: "TENANT_ADMIN", deletedAt: null, id: "u-other" },
        }),
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it("no admin at all is 404 NO_TENANT_ADMIN", async () => {
      arrange();
      prisma.user.findFirst.mockResolvedValue(null);
      expect(await codeOf(service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID))).toEqual({
        status: 404,
        code: API_ERROR_CODES.NO_TENANT_ADMIN,
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("a pending sign-up is 409 ADMIN_PENDING_SIGNUP; nothing is written", async () => {
      // never signed in, still holds a live sign-up link
      arrange(row({ status: "INACTIVE", lastLoginAt: null, createdAt: new Date("2026-12-01") }));
      prisma.userEmailVerificationToken.count.mockResolvedValue(1);
      prisma.refreshToken.count.mockResolvedValue(0);
      expect(await codeOf(service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID))).toEqual({
        status: 409,
        code: API_ERROR_CODES.ADMIN_PENDING_SIGNUP,
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it("a turned-off admin who once signed up is 409 ADMIN_NOT_ACTIVE, not pending", async () => {
      arrange(row({ status: "INACTIVE" })); // lastLoginAt is set
      prisma.userEmailVerificationToken.count.mockResolvedValue(1);
      expect(await codeOf(service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID))).toEqual({
        status: 409,
        code: API_ERROR_CODES.ADMIN_NOT_ACTIVE,
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it("a turned-off admin who never signed in but holds no live sign-up link is ADMIN_NOT_ACTIVE; SUSPENDED too", async () => {
      for (const status of ["INACTIVE", "SUSPENDED"]) {
        arrange(row({ status, lastLoginAt: null, createdAt: new Date("2026-12-01") }));
        prisma.userEmailVerificationToken.count.mockResolvedValue(0);
        prisma.refreshToken.count.mockResolvedValue(0);
        expect((await codeOf(service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID))).code).toBe(
          API_ERROR_CODES.ADMIN_NOT_ACTIVE,
        );
      }
    });

    it("an admin deactivated after the read is refused under the row lock: 409, no password written, no session ended", async () => {
      arrange(row(), row({ status: "INACTIVE" }));
      expect(await codeOf(service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID))).toEqual({
        status: 409,
        code: API_ERROR_CODES.ADMIN_NOT_ACTIVE,
      });
      expect(raw().some((q) => q.includes('FROM "User"') && q.includes("FOR UPDATE"))).toBe(true);
      expect(raw().some((q) => q.includes("DELETE FROM"))).toBe(false);
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(emailServiceMock.sendSetPasswordEmail).not.toHaveBeenCalled();
      // a soft delete between the read and the lock is refused the same way
      arrange(row(), row({ deletedAt: new Date() }));
      expect((await codeOf(service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID))).code).toBe(
        API_ERROR_CODES.ADMIN_NOT_ACTIVE,
      );
    });

    it("the password is hashed before the transaction opens", async () => {
      arrange();
      const bcryptMod = jest.requireActual("bcrypt");
      const hash = jest.spyOn(bcryptMod, "hash");
      await service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID);
      const tx = (prisma.$transaction as jest.Mock).mock.invocationCallOrder[0]!;
      expect(hash.mock.invocationCallOrder[0]).toBeLessThan(tx);
      hash.mockRestore();
    });

    it("clears the lockout, ends every session in the same transaction and puts the count on the audit row", async () => {
      arrange();
      (prisma.$executeRaw as jest.Mock).mockImplementation(async (q: TemplateStringsArray) =>
        q.join("?").includes('DELETE FROM "RefreshToken"') ? 3 : 0,
      );
      const out = await service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID);
      (prisma.$executeRaw as jest.Mock).mockResolvedValue(0);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "adm1" },
          data: expect.objectContaining({
            forcePasswordChange: true,
            failedLoginAttempts: 0,
            lockedUntil: null,
          }),
        }),
      );
      const sql = raw();
      expect(sql.some((q) => q.includes('DELETE FROM "RefreshToken" WHERE "userId" ='))).toBe(true);
      expect(sql.some((q) => q.includes('UPDATE "UserEmailChange"'))).toBe(true);
      const meta = auditLog.mock.calls.at(-1)![0].meta;
      expect(meta).toEqual({
        platformAdmin: true,
        username: "acme_admin",
        userId: "adm1",
        emailSent: true,
        refreshTokensRevoked: 3,
      });
      expect(out.tempPassword).toMatch(/^[0-9A-F]{6}-[0-9A-F]{6}$/);
      expect(JSON.stringify(meta)).not.toContain(out.tempPassword);
      expect(JSON.stringify(meta)).not.toContain("acme.test");
    });

    it("burns live reset links even when there is no email, and sends nothing", async () => {
      arrange(row({ email: "no-email+1@placeholder.local" }));
      const out = await service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID);
      expect(prisma.passwordResetToken.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: "adm1", usedAt: null } }),
      );
      expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
      expect(emailServiceMock.sendSetPasswordEmail).not.toHaveBeenCalled();
      expect(out).toMatchObject({
        emailSent: false,
        emailTo: null,
        emailSkippedReason: "no-email",
        tempPassword: expect.any(String),
      });
      arrange(row({ email: "" }));
      expect((await service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID)).emailSkippedReason).toBe(
        "no-email",
      );
    });

    it("delivered: the link is minted inside the transaction, sent as the reset wording, the address comes back masked", async () => {
      arrange();
      let inTx = false;
      (prisma.$transaction as jest.Mock).mockImplementation(async (fn: any) => {
        inTx = true;
        try {
          return await fn({ ...prisma });
        } finally {
          inTx = false;
        }
      });
      let mintedInTx: boolean | null = null;
      prisma.passwordResetToken.create.mockImplementation(async () => {
        mintedInTx = inTx;
        return {};
      });
      let sentInTx: boolean | null = null;
      emailServiceMock.sendSetPasswordEmail.mockImplementation(async () => {
        sentInTx = inTx;
        return { delivered: true, transport: "smtp" };
      });
      const out = await service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID);
      expect(mintedInTx).toBe(true);
      expect(sentInTx).toBe(false);
      expect(emailServiceMock.sendSetPasswordEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "reset",
          businessName: "Acme Foods",
          tenantId: TENANT_ID,
          to: "ada@acme.test",
          username: "acme_admin",
          expiryHours: 72,
        }),
      );
      expect(out).toEqual({
        userId: "adm1",
        username: "acme_admin",
        tempPassword: expect.stringMatching(/^[0-9A-F]{6}-[0-9A-F]{6}$/),
        emailSent: true,
        emailTo: "a***@acme.test",
        emailSkippedReason: null,
      });
    });

    it("held by the mail wall: emailSent false, 'held', the temporary password is still returned", async () => {
      arrange();
      emailServiceMock.sendSetPasswordEmail.mockResolvedValue({
        delivered: false,
        transport: "none",
        holdCode: "MAIL_WALL_HELD",
      });
      const out = await service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID);
      expect(out).toMatchObject({
        emailSent: false,
        emailSkippedReason: "held",
        emailTo: "a***@acme.test",
        tempPassword: expect.any(String),
      });
    });
  });

  // W-2442: one chooser for the reset, the Admin Account read and the support sign-in.
  describe("tenant admin chooser — W-2442", () => {
    const RANK: Record<string, number> = { ACTIVE: 0, INACTIVE: 1, SUSPENDED: 2 };
    const roster = [
      { id: "b", username: "b", status: "INACTIVE", createdAt: new Date("2026-01-01") },
      { id: "d", username: "d", status: "ACTIVE", createdAt: new Date("2026-03-01") },
      { id: "c", username: "c", status: "ACTIVE", createdAt: new Date("2026-02-01") },
      { id: "a", username: "a", status: "ACTIVE", createdAt: new Date("2026-02-01") },
    ].map((r) => ({
      ...r,
      email: `${r.id}@acme.test`,
      role: "TENANT_ADMIN",
      tenantId: TENANT_ID,
      deletedAt: null,
      lastLoginAt: new Date("2026-04-01"),
      forcePasswordChange: false,
      isAdmin: true,
      canActAsDriver: false,
    }));
    // Postgres orders an enum by its declared order (ACTIVE, INACTIVE, SUSPENDED), then the keys named after it.
    const sorted = (orderBy: Array<Record<string, "asc" | "desc">>) =>
      [...roster].sort((x: any, y: any) => {
        for (const o of orderBy) {
          const [k] = Object.keys(o);
          const a = k === "status" ? RANK[x[k!]] : x[k!];
          const b = k === "status" ? RANK[y[k!]] : y[k!];
          if (a < b) return -1;
          if (a > b) return 1;
        }
        return 0;
      });

    it("reset, getTenantAdmin and impersonate pass the same orderBy and pick the same admin", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        name: "Acme Foods",
      } as any);
      prisma.user.findFirst.mockImplementation(async (a: any) => sorted(a.orderBy)[0]);
      prisma.user.findMany.mockImplementation(async (a: any) => sorted(a.orderBy));
      prisma.user.findUnique.mockResolvedValue({ ...roster[3] } as any);
      prisma.user.update.mockResolvedValue({} as any);

      const read = await service.getTenantAdmin(TENANT_ID);
      await service.impersonate(TENANT_ID, ADMIN_ID);
      const out = await service.resetTenantAdminPassword(TENANT_ID, ADMIN_ID);

      const orders = [...prisma.user.findMany.mock.calls, ...prisma.user.findFirst.mock.calls].map(
        (c: any[]) => c[0].orderBy,
      );
      expect(orders).toHaveLength(3);
      for (const o of orders)
        expect(o).toEqual([{ status: "asc" }, { createdAt: "asc" }, { id: "asc" }]);
      for (const c of [...prisma.user.findMany.mock.calls, ...prisma.user.findFirst.mock.calls]) {
        expect((c as any[])[0].where).toMatchObject({
          tenantId: TENANT_ID,
          role: "TENANT_ADMIN",
          deletedAt: null,
        });
      }
      // ACTIVE first, then oldest, then id: "a" (same createdAt as "c", smaller id)
      expect(read.admin?.id).toBe("a");
      expect(out.userId).toBe("a");
      expect(auditLog.mock.calls.map((c) => c[0].meta)).toEqual(
        expect.arrayContaining([expect.objectContaining({ impersonatedUserId: "a" })]),
      );
      expect(read.admins.map((a) => a.id)).toEqual(["a", "c", "d", "b"]);
      expect(read.admins.every((a) => a.pendingSignup === false)).toBe(true);
    });

    it("getTenantAdmin marks a pending sign-up on the admin and on its row in admins[]", async () => {
      prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID, slug: "acme" } as any);
      const pending = {
        ...roster[0]!,
        lastLoginAt: null,
        createdAt: new Date("2026-12-01"),
        status: "INACTIVE",
      };
      prisma.user.findMany.mockResolvedValue([pending] as any);
      prisma.userEmailVerificationToken.count.mockResolvedValue(1);
      prisma.refreshToken.count.mockResolvedValue(0);
      const read = await service.getTenantAdmin(TENANT_ID);
      expect(read.admin?.pendingSignup).toBe(true);
      expect(read.admins[0]!.pendingSignup).toBe(true);
    });

    it("getTenantAdmin with no admin answers admin null and an empty list", async () => {
      prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID, slug: "acme" } as any);
      prisma.user.findMany.mockResolvedValue([]);
      expect(await service.getTenantAdmin(TENANT_ID)).toEqual({ admin: null, admins: [] });
    });

    it("impersonate still requires an ACTIVE admin: when the first in order is not ACTIVE there is none", async () => {
      prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID, slug: "acme" } as any);
      prisma.user.findFirst.mockResolvedValue({ ...roster[0] } as any); // INACTIVE sorts after every ACTIVE
      await expect(service.impersonate(TENANT_ID, ADMIN_ID)).rejects.toMatchObject({
        status: 404,
      });
    });
  });

  // F4: an admin-set READ_ONLY carries the reason `admin_set` (never null) so a later renewal can tell it from a
  // lapsed trial; and a CANCELLED over a LIVE Stripe subscription is refused - cancel the subscription first.
  describe("updateStatus - F4 admin_set / cancel-the-subscription-first", () => {
    const before = (over: Record<string, unknown> = {}) => {
      // M2: the Stripe gate reads the stored subscription id BEFORE the transaction (a plain read).
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        stripeSubId:
          (over.subscription as { stripeSubId?: string } | undefined)?.stripeSubId ?? null,
        stripeCustomerId: "cus_1",
      });
      return prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
        status: "ACTIVE",
        readOnlyReason: null,
        class: "PRODUCTION",
        deletedAt: null,
        subscription: {
          planKey: "STARTER",
          basePriceSnapshot: 99,
          discount: 0,
          couponFull: false,
          stripeSubId: null,
        },
        ...over,
      } as any);
    };

    it("READ_ONLY is written with readOnlyReason 'admin_set', never null", async () => {
      before();
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "READ_ONLY",
      } as any);
      await service.updateStatus(TENANT_ID, { status: "READ_ONLY" } as any, ADMIN_ID);
      expect(prisma.tenant.update.mock.calls[0][0].data).toEqual({
        status: "READ_ONLY",
        readOnlyReason: "admin_set",
      });
    });

    it("READ_ONLY over a payment_overdue pause is 'admin_set' too (not nulled)", async () => {
      before({ status: "READ_ONLY", readOnlyReason: "payment_overdue" });
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "READ_ONLY",
      } as any);
      await service.updateStatus(TENANT_ID, { status: "READ_ONLY" } as any, ADMIN_ID);
      expect(prisma.tenant.update.mock.calls[0][0].data.readOnlyReason).toBe("admin_set");
    });

    // SA-832 / 453: the admin SUSPENDED writer stamps the same reason, so the shared payment predicate
    // (paymentReinstatable) can tell it from a billing suspension (which carries none) and a payment cannot lift it.
    it("SUSPENDED is written with readOnlyReason 'admin_set', never null (a payment must not lift an admin suspension)", async () => {
      before();
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "SUSPENDED",
      } as any);
      await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);
      expect(prisma.tenant.update.mock.calls[0][0].data).toEqual({
        status: "SUSPENDED",
        readOnlyReason: "admin_set",
      });
    });

    it("SUSPENDED over a payment_overdue pause is 'admin_set' too (not nulled)", async () => {
      before({ status: "READ_ONLY", readOnlyReason: "payment_overdue" });
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "SUSPENDED",
      } as any);
      await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);
      expect(prisma.tenant.update.mock.calls[0][0].data.readOnlyReason).toBe("admin_set");
    });

    // SA-832b: an admin CANCELLED is stamped too, so it is never mistaken for a Stripe churn (stripe_cancelled), which
    // a payment / the back-office win-back link CAN lift.
    it("CANCELLED is written with readOnlyReason 'admin_set' (never null, never stripe_cancelled)", async () => {
      before({ status: "CANCELLED", readOnlyReason: "stripe_cancelled" });
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "CANCELLED",
      } as any);
      await service.updateStatus(TENANT_ID, { status: "CANCELLED" } as any, ADMIN_ID);
      expect(prisma.tenant.update.mock.calls[0][0].data).toEqual({
        status: "CANCELLED",
        readOnlyReason: "admin_set",
      });
    });

    it("CANCELLED with a live stripeSubId: 409 TENANT_CANCEL_SUBSCRIPTION_FIRST, nothing written", async () => {
      before({
        subscription: {
          planKey: "STARTER",
          basePriceSnapshot: 99,
          discount: 0,
          couponFull: false,
          stripeSubId: "sub_live",
        },
      });
      stripeMock.isConfigured = true;
      stripeMock.getSubscription.mockResolvedValue({ status: "active", customer: "cus_1" });
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      const err: any = await service
        .updateStatus(TENANT_ID, { status: "CANCELLED" } as any, ADMIN_ID)
        .catch((e) => e);
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toMatchObject({ code: "TENANT_CANCEL_SUBSCRIPTION_FIRST" });
      expect(prisma.tenant.update).not.toHaveBeenCalled();
    });

    const withSub = () =>
      before({
        subscription: {
          planKey: "STARTER",
          basePriceSnapshot: 99,
          discount: 0,
          couponFull: false,
          stripeSubId: "sub_ended",
        },
      });
    const cancelOk = async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "CANCELLED",
      } as any);
      await service.updateStatus(TENANT_ID, { status: "CANCELLED" } as any, ADMIN_ID);
      expect(prisma.tenant.update.mock.calls[0][0].data.status).toBe("CANCELLED");
    };

    it("CANCELLED over an ENDED Stripe subscription (stripeSubId kept) is allowed", async () => {
      withSub();
      stripeMock.isConfigured = true;
      stripeMock.getSubscription.mockResolvedValue({ status: "canceled", customer: "cus_1" });
      await cancelOk();
      expect(stripeMock.getSubscription).toHaveBeenCalledWith("sub_ended");
    });

    it("CANCELLED when Stripe no longer knows the subscription (404) is allowed", async () => {
      withSub();
      stripeMock.isConfigured = true;
      stripeMock.getSubscription.mockRejectedValue({ code: "resource_missing", statusCode: 404 });
      await cancelOk();
    });

    it("a Stripe read failure FAILS CLOSED: 409, nothing written", async () => {
      withSub();
      stripeMock.isConfigured = true;
      stripeMock.getSubscription.mockRejectedValue(new Error("network"));
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      const err: any = await service
        .updateStatus(TENANT_ID, { status: "CANCELLED" } as any, ADMIN_ID)
        .catch((e) => e);
      expect(err.getStatus()).toBe(409);
      expect(prisma.tenant.update).not.toHaveBeenCalled();
    });

    it("Stripe not configured with a stored subscription FAILS CLOSED too", async () => {
      withSub();
      stripeMock.isConfigured = false;
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      const err: any = await service
        .updateStatus(TENANT_ID, { status: "CANCELLED" } as any, ADMIN_ID)
        .catch((e) => e);
      expect(err.getStatus()).toBe(409);
      expect(prisma.tenant.update).not.toHaveBeenCalled();
    });

    it("CANCELLED with no Stripe subscription is allowed", async () => {
      before();
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "CANCELLED",
      } as any);
      await service.updateStatus(TENANT_ID, { status: "CANCELLED" } as any, ADMIN_ID);
      expect(prisma.tenant.update.mock.calls[0][0].data.status).toBe("CANCELLED");
    });
  });

  // FINDING-4 RULING (2026-09-14, lead): an admin reactivation LEAVES an armed downgrade armed.
  // Only downgrade() (the tenant) and updatePlan()'s scheduled branch ever set
  // downgradeToPlanKey, so the field set is always a CHOSEN schedule and never a dunning threat
  // the system armed — clearing it here revoked the tenant's own choice by someone else's
  // action, silently and unaudited, leaving them on the higher plan they had asked to leave.
  // B216's earlier reading (a stale schedule must not fire against a paying tenant) is
  // superseded: firing IS the tenant's stated intent. The Stripe-webhook disarm in
  // billing.service.ts is out of scope here and unchanged — see the note raised to the lead.
  describe("updateStatus — FINDING-4 the armed downgrade survives reactivation", () => {
    const ARMED_AT = new Date("2026-03-01T00:00:00.000Z");

    it("REG-B402 keeps a tenant's armed downgrade when an admin reactivates a lapsed (SUSPENDED) tenant, and names it in the audit meta", async () => {
      // FINDING-3 shape: the prior-status read is a CAS `updateMany` predicated on
      // status != ACTIVE — count === 1 means THIS call performed a real transition.
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
      } as any);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        downgradeToPlanKey: "STARTER",
        downgradeEffectiveAt: ARMED_AT,
      });

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      // RED against the round-2 build, which cleared the three fields here. The ONLY subscription write is the
      // one path back to ACTIVE clearing the dunning clock + pause (SA-733r7): never the schedule.
      expect((prisma as any).tenantSubscription.updateMany.mock.calls).toEqual([
        [
          {
            where: { tenantId: TENANT_ID },
            data: { pastDueSince: null, pastDueInvoiceId: null, pausedAt: null },
          },
        ],
      ]);
      expect(auditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "TENANT_REACTIVATED",
          meta: expect.objectContaining({
            downgradeLeftArmed: "STARTER",
            downgradeEffectiveAt: ARMED_AT.toISOString(),
          }),
        }),
      );
    });

    it("PR-B3: reactivating a PAUSED tenant clears the dunning clock and then Stripe's pause_collection (after commit)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        pausedAt: new Date("2026-11-08T09:00:00.000Z"),
        stripeSubId: "sub_1",
        downgradeToPlanKey: null,
        downgradeEffectiveAt: null,
      });

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      expect(dunning.clearPauseAfterCommit).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        stripeSubId: "sub_1",
        exitAt: expect.any(Date),
      });
      // a non-ACTIVE target never exits a pause
      dunning.clearPauseAfterCommit.mockClear();
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "SUSPENDED",
      } as any);
      await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);
      expect(dunning.clearPauseAfterCommit).toHaveBeenCalledWith(null);
    });

    it("REG-B402 a reactivation with NO armed downgrade audits neither schedule field", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
      } as any);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        downgradeToPlanKey: null,
        downgradeEffectiveAt: null,
      });

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      const meta = auditLog.mock.calls.at(-1)![0].meta;
      expect(meta).not.toHaveProperty("downgradeLeftArmed");
      expect(meta).not.toHaveProperty("downgradeEffectiveAt");
    });

    it("guard: updateStatus NEVER writes the schedule or cancelAtPeriodEnd — the tenant's to change; its only subscription write clears the dunning clock (SA-733r7)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
      } as any);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        downgradeToPlanKey: "STARTER",
        downgradeEffectiveAt: ARMED_AT,
      });

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      expect((prisma as any).tenantSubscription.updateMany.mock.calls).toEqual([
        [
          {
            where: { tenantId: TENANT_ID },
            data: { pastDueSince: null, pastDueInvoiceId: null, pausedAt: null },
          },
        ],
      ]);
      expect((prisma as any).tenantSubscription.update).not.toHaveBeenCalled();
    });

    it("guard: an already-ACTIVE tenant set ACTIVE again never even reads the schedule (lost CAS)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      // Lost CAS: the where clause (status != ACTIVE) matched nothing — already ACTIVE.
      prisma.tenant.updateMany.mockResolvedValue({ count: 0 });
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
      } as any);

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      expect((prisma as any).tenantSubscription.findUnique).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.updateMany).not.toHaveBeenCalled();
    });

    it("guard: transitioning to a non-ACTIVE status (READ_ONLY) never runs the CAS or reads the schedule", async () => {
      prisma.tenant.findUnique.mockResolvedValueOnce({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "READ_ONLY",
      } as any);

      await service.updateStatus(TENANT_ID, { status: "READ_ONLY" } as any, ADMIN_ID);

      // A non-ACTIVE target never runs the CAS at all.
      expect(prisma.tenant.updateMany).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.findUnique).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.updateMany).not.toHaveBeenCalled();
    });

    // FINDING-3 (SHOULD, round 2 review): the old version read `wasActive`, wrote the status,
    // then touched the downgrade as THREE separate, unserialized queries. This is a STRUCTURAL
    // PIN, not a live race test: jest's Prisma mock has no real concurrency to exercise, so it
    // can only assert the SHAPE is atomic — one `$transaction` call wrapping a CAS predicated on
    // the prior status, exactly like billing.service.ts's transitionAndEmit(). It still matters
    // after FINDING-4: the schedule the audit line reports must be the row as it stood AT the
    // transition, not one a concurrent downgrade() armed a moment later.
    it("REG-B402 folds the status CAS and the schedule read into ONE transaction (structural pin — see note)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
      } as any);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        downgradeToPlanKey: null,
        downgradeEffectiveAt: null,
      });

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      // RED against pre-fix updateStatus(), which never wraps any of this in a transaction.
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      // SA-733r2 N5: the ONE path back to ACTIVE also nulls readOnlyReason.
      expect(prisma.tenant.updateMany).toHaveBeenCalledWith({
        where: { id: TENANT_ID, status: { not: "ACTIVE" } },
        data: { status: "ACTIVE", readOnlyReason: null },
      });
    });
  });

  // B556: updateStatus() (the tenant detail page's plain Suspend/Reactivate control) used to
  // write ONLY Tenant.status — a tenant that reaches ACTIVE this way with no
  // TenantSubscription row (or one with a null planKey) is the exact "shown as paying,
  // contributes $0 forever" shape B556 reports, and per the DB-verified evidence this IS the
  // real onboarding path's failure mode (create as TRIAL with no subscription → flip to
  // ACTIVE here → nothing ever creates one).
  describe("updateStatus — B556 fills a missing planKey on activation", () => {
    it("B556 backfills TenantSubscription.planKey (resolved from Tenant.plan) when a TRIAL tenant is activated with no subscription row at all", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "PROFESSIONAL",
      } as any);
      // The "before" read this fix adds — no subscription row exists yet.
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
        status: "TRIAL",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: null,
      } as any);

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      // PROFESSIONAL normalizes to SCALE via planKeyFromEnum — the same total mapping every
      // other consumer already falls back to.
      expect((prisma as any).tenantSubscription.upsert).toHaveBeenCalledWith({
        where: { tenantId: TENANT_ID },
        create: { tenantId: TENANT_ID, currentPlan: "PROFESSIONAL", planKey: "SCALE" },
        update: { planKey: "SCALE" },
      });
    });

    it("B556 backfills planKey when a subscription row exists but its planKey is null", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "STARTER",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "TRIAL",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { planKey: null, basePriceSnapshot: null, discount: null },
      } as any);

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      expect((prisma as any).tenantSubscription.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { planKey: "STARTER" } }),
      );
    });

    it("never overwrites an already-resolved planKey (guard against clobbering a real, priced subscription)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "PROFESSIONAL",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "SUSPENDED",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { planKey: "SCALE", basePriceSnapshot: 499, discount: null },
      } as any);

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
    });

    it("never fills planKey when the target status is not ACTIVE", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "SUSPENDED",
        plan: "PROFESSIONAL",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: null,
      } as any);

      await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);

      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
    });
  });

  // Back-office P2: an ACTIVE (paying) tenant is never moved to TRIAL, on EITHER server path that
  // can write TRIAL (extend-trial and the status PATCH): a coded 409 and NO write.
  describe("ACTIVE -> TRIAL is refused (TENANT_TRIAL_EXTEND_NOT_ALLOWED)", () => {
    const refusedWith = async (run: () => Promise<unknown>) => {
      const err = await run().then(
        () => null,
        (e) => e,
      );
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getStatus()).toBe(409);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: "TENANT_TRIAL_EXTEND_NOT_ALLOWED",
      });
    };

    describe("extendTrial", () => {
      beforeEach(() => {
        prisma.tenant.findUnique.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          class: "PRODUCTION",
        } as any);
        prisma.tenant.findUniqueOrThrow.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          status: "TRIAL",
          trialEndsAt: new Date("2026-11-01T00:00:00.000Z"),
        } as any);
      });

      it("W-3011: a RUNNING trial that is extended drops the stored answers too", async () => {
        prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
        (prisma as any).tenantSubscription.findUnique.mockResolvedValue({ catchupState: null });
        await service.extendTrial(TENANT_ID, 30, ADMIN_ID);
        expect(module.get(SubscriptionBillingExtras).forget).toHaveBeenCalledWith(TENANT_ID);
      });

      it("SA-733r5: a tenant with a catch-up claim held is refused 409 CATCHUP_SUBSCRIPTION before any write", async () => {
        (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
          catchupState: "AWAITING_FIRST_PAYMENT",
        });
        const err = await service.extendTrial(TENANT_ID, 30, ADMIN_ID).catch((e) => e);
        expect(err).toBeInstanceOf(ConflictException);
        expect((err as ConflictException).getResponse()).toMatchObject({
          code: "CATCHUP_SUBSCRIPTION",
        });
        expect(prisma.tenant.updateMany).not.toHaveBeenCalled();
        expect(auditLog).not.toHaveBeenCalled();
      });

      it("an ACTIVE tenant: the predicate write matches nothing, so 409 with the code and no audit row", async () => {
        prisma.tenant.updateMany.mockResolvedValue({ count: 0 });

        await refusedWith(() => service.extendTrial(TENANT_ID, 30, ADMIN_ID));

        // the refusal is part of the write itself (no read-then-write gap)
        expect(prisma.tenant.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ where: { id: TENANT_ID, status: { not: "ACTIVE" } } }),
        );
        expect(prisma.tenant.update).not.toHaveBeenCalled();
        expect(auditLog).not.toHaveBeenCalled();
      });

      it("PR-B3 (r4 F4 #7): extending the trial of a PAUSED tenant clears the dunning columns itself and queues the unpause", async () => {
        prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
        (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
          catchupState: null,
          pausedAt: new Date("2026-11-08T09:00:00.000Z"),
          stripeSubId: "sub_1",
        });

        await service.extendTrial(TENANT_ID, 14, ADMIN_ID);
        // W-3011: the 30 s entitlement answer goes too, so the page never shows the old end
        expect(module.get(SubscriptionBillingExtras).forget).toHaveBeenCalledWith(TENANT_ID);

        // Tenant FOR UPDATE first, then the subscription clear, in ONE transaction
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.$queryRaw as jest.Mock).toHaveBeenCalled();
        expect((prisma as any).tenantSubscription.updateMany).toHaveBeenCalledWith({
          where: { tenantId: TENANT_ID },
          data: { pastDueSince: null, pastDueInvoiceId: null, pausedAt: null },
        });
        expect(dunning.clearPauseAfterCommit).toHaveBeenCalledWith({
          tenantId: TENANT_ID,
          stripeSubId: "sub_1",
          exitAt: expect.any(Date),
        });
      });

      it("PR-B3: a refused extension (ACTIVE) clears nothing and unpauses nothing", async () => {
        prisma.tenant.updateMany.mockResolvedValue({ count: 0 });
        await refusedWith(() => service.extendTrial(TENANT_ID, 30, ADMIN_ID));
        expect((prisma as any).tenantSubscription.updateMany).not.toHaveBeenCalled();
        expect(dunning.clearPauseAfterCommit).not.toHaveBeenCalled();
      });

      it.each(["TRIAL", "SUSPENDED", "READ_ONLY"])(
        "a %s tenant is extended: status TRIAL, a new end date, audited",
        async () => {
          prisma.tenant.updateMany.mockResolvedValue({ count: 1 });

          const out = await service.extendTrial(TENANT_ID, 14, ADMIN_ID);

          const data = prisma.tenant.updateMany.mock.calls[0][0].data as any;
          expect(data.status).toBe("TRIAL");
          expect(data.trialEndsAt).toBeInstanceOf(Date);
          expect(out).toMatchObject({ trialEndsAt: expect.any(Date) });
          expect(auditLog).toHaveBeenCalledWith(
            expect.objectContaining({ action: "TENANT_TRIAL_EXTENDED", tenantId: TENANT_ID }),
          );
        },
      );
    });

    describe("updateStatus (the status PATCH accepts any TenantStatus)", () => {
      beforeEach(() => {
        prisma.tenant.findUnique.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          class: "PRODUCTION",
        } as any);
      });

      const prior = (status: string) =>
        prisma.tenant.findUniqueOrThrow.mockResolvedValue({
          status,
          class: "PRODUCTION",
          deletedAt: null,
          subscription: null,
        } as any);

      it("ACTIVE -> TRIAL: 409 with the code, and nothing is written or audited", async () => {
        prior("ACTIVE");

        await refusedWith(() =>
          service.updateStatus(TENANT_ID, { status: "TRIAL" } as any, ADMIN_ID),
        );

        expect(prisma.tenant.update).not.toHaveBeenCalled();
        expect(prisma.tenant.updateMany).not.toHaveBeenCalled();
        expect(auditLog).not.toHaveBeenCalled();
      });

      it.each(["SUSPENDED", "READ_ONLY", "TRIAL"])("%s -> TRIAL is still allowed", async (from) => {
        prior(from);
        prisma.tenant.update.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          status: "TRIAL",
          plan: "STARTER",
        } as any);

        await service.updateStatus(TENANT_ID, { status: "TRIAL" } as any, ADMIN_ID);

        expect(prisma.tenant.update).toHaveBeenCalledWith(
          expect.objectContaining({ data: { status: "TRIAL" } }),
        );
      });

      it("ACTIVE -> SUSPENDED is untouched by the refusal", async () => {
        prior("ACTIVE");
        prisma.tenant.update.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          status: "SUSPENDED",
          plan: "STARTER",
        } as any);

        await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);

        expect(prisma.tenant.update).toHaveBeenCalled();
      });
    });
  });

  // B557: computeOverview()'s two queries filter differently — live mrr requires (planKey
  // non-null, status ACTIVE, deletedAt null, class PRODUCTION) but the ledger sum
  // (BillingEvent.amountDelta) requires only tenant.class = PRODUCTION. A tenant billed once
  // then suspended via this plain status control leaves a permanent +residue in ledgerMrr
  // while live mrr correctly drops it — this fix books a compensating delta so the two stay
  // reconciled, WITHOUT narrowing the ledger query (which would silence the reconciliation
  // check instead of fixing the underlying data).
  describe("updateStatus — B557 compensates the ledger when a status flip crosses the paying-set boundary", () => {
    it("B557 emits a NEGATIVE compensating delta when an ACTIVE paying tenant is suspended", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "SUSPENDED",
        plan: "PROFESSIONAL",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { planKey: "SCALE", basePriceSnapshot: 499, discount: 0 },
      } as any);

      await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);

      expect(billingEventService.emit).toHaveBeenCalledWith(
        TENANT_ID,
        "subscription.suspended",
        expect.objectContaining({
          fromStatus: "ACTIVE",
          toStatus: "SUSPENDED",
          platformAdmin: true,
        }),
        expect.objectContaining({ amountDelta: -499, actorId: ADMIN_ID }),
      );
    });

    it("B557 emits a POSITIVE compensating delta when a suspended paying tenant is reactivated (the mirror direction)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "PROFESSIONAL",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "SUSPENDED",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { planKey: "SCALE", basePriceSnapshot: 499, discount: 0 },
      } as any);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        downgradeToPlanKey: null,
        downgradeEffectiveAt: null,
      });

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      expect(billingEventService.emit).toHaveBeenCalledWith(
        TENANT_ID,
        "subscription.resumed",
        expect.objectContaining({
          fromStatus: "SUSPENDED",
          toStatus: "ACTIVE",
          platformAdmin: true,
        }),
        expect.objectContaining({ amountDelta: 499, actorId: ADMIN_ID }),
      );
      // B556's fill-in must not fire — this tenant already has a resolved planKey.
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
    });

    // SA r-note 5 A5 (N4): a comp add-on is a platform grant - never billed, never in MRR. updateStatus must read
    // the add-ons through billableAddonWhere (isComp: false) like every other MRR reader.
    describe("N4: comp add-ons are never in the status flip's MRR delta", () => {
      const addons = [
        { priceSnapshot: 20, quantity: 1, isComp: true }, // a comp: 0
        { priceSnapshot: 12, quantity: 2, isComp: false }, // a paid add-on: 24
      ];
      const honourWhere = () =>
        (prisma as any).tenantAddon.findMany.mockImplementation(async (a: any) =>
          addons.filter((x) => (a?.where?.isComp === false ? !x.isComp : true)),
        );
      const payingTenant = (status: string) =>
        prisma.tenant.findUniqueOrThrow.mockResolvedValue({
          status,
          class: "PRODUCTION",
          deletedAt: null,
          subscription: { planKey: "SCALE", basePriceSnapshot: 499, discount: 0 },
        } as any);

      it("suspending an ACTIVE paying tenant: -(499 + 24), the comp's 20 is not in it; the paid add-on still is", async () => {
        prisma.tenant.findUnique.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          class: "PRODUCTION",
        } as any);
        prisma.tenant.update.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          status: "SUSPENDED",
          plan: "PROFESSIONAL",
        } as any);
        payingTenant("ACTIVE");
        honourWhere();
        await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);
        expect(billingEventService.emit).toHaveBeenCalledWith(
          TENANT_ID,
          "subscription.suspended",
          expect.anything(),
          expect.objectContaining({ amountDelta: -523 }),
        );
      });

      it("reactivating: +(499 + 24), not +543", async () => {
        prisma.tenant.findUnique.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          class: "PRODUCTION",
        } as any);
        prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
        prisma.tenant.update.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          status: "ACTIVE",
          plan: "PROFESSIONAL",
        } as any);
        payingTenant("SUSPENDED");
        (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
          downgradeToPlanKey: null,
          downgradeEffectiveAt: null,
        });
        honourWhere();
        await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);
        expect(billingEventService.emit).toHaveBeenCalledWith(
          TENANT_ID,
          "subscription.resumed",
          expect.anything(),
          expect.objectContaining({ amountDelta: 523 }),
        );
      });

      it("the add-on read is billableAddonWhere (isComp: false), asserted on the query itself", async () => {
        prisma.tenant.findUnique.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          class: "PRODUCTION",
        } as any);
        prisma.tenant.update.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          status: "SUSPENDED",
          plan: "PROFESSIONAL",
        } as any);
        payingTenant("ACTIVE");
        honourWhere();
        await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);
        expect((prisma as any).tenantAddon.findMany.mock.calls[0][0].where).toEqual({
          tenantId: TENANT_ID,
          active: true,
          isComp: false,
        });
      });
    });

    it("emits nothing when the tenant was never in the paying set (TRIAL → SUSPENDED)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "SUSPENDED",
        plan: "STARTER",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "TRIAL",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: null,
      } as any);

      await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);

      expect(billingEventService.emit).not.toHaveBeenCalled();
    });

    it("emits nothing for a non-PRODUCTION tenant even though status/planKey say 'paying' (class already excludes it from both live and ledger)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID, slug: "qa-1" } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "qa-1",
        status: "SUSPENDED",
        plan: "PROFESSIONAL",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "ACTIVE",
        class: "TEST",
        deletedAt: null,
        subscription: { planKey: "SCALE", basePriceSnapshot: 499, discount: 0 },
      } as any);

      await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);

      expect(billingEventService.emit).not.toHaveBeenCalled();
    });

    it("emits nothing when suspending and reactivating an already-ACTIVE tenant redundantly (idempotent, no double-count)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 0 }); // lost CAS: already ACTIVE
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "PROFESSIONAL",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { planKey: "SCALE", basePriceSnapshot: 499, discount: 0 },
      } as any);

      await service.updateStatus(TENANT_ID, { status: "ACTIVE" } as any, ADMIN_ID);

      expect(billingEventService.emit).not.toHaveBeenCalled();
    });
  });

  it("#2223 / SA-444a: an override row's upgrade keeps basePriceSnapshot = the fee, quotes 0 with the note, books delta 0, and still moves the plan", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      plan: "STARTER",
      status: "ACTIVE",
      class: "PRODUCTION",
      deletedAt: null,
    } as any);
    prisma.tenant.update.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      plan: "PROFESSIONAL",
    } as any);
    planCatalogService.getPublishedVersion.mockResolvedValue({
      id: "v-9",
      definitions: [
        { planKey: "STARTER", monthlyPrice: 99 },
        { planKey: "GROWTH", monthlyPrice: 249 },
        { planKey: "SCALE", monthlyPrice: 499 },
        { planKey: "ENTERPRISE", monthlyPrice: null },
      ],
    });
    // A negotiated $80 fee on STARTER; the snapshot already holds what the tenant pays.
    (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
      planKey: "STARTER",
      basePriceSnapshot: 80,
      priceOverrideMonthly: 80,
      discount: null,
      cycle: "MONTHLY",
      periodStart: null,
      periodEnd: null,
    });
    prorationService.proratedDiff.mockReturnValue(400); // what a catalog quote would say

    const res: any = await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);

    expect(res).toMatchObject({
      proratedNow: 0,
      note: "custom fee unchanged — adjust it in Pricing",
    });
    const write = (prisma as any).tenantSubscription.updateMany.mock.calls[0][0];
    expect(write.data).toMatchObject({ planKey: "SCALE", basePriceSnapshot: 80 }); // plan moves, price doesn't
    expect(write.data).not.toHaveProperty("priceOverrideMonthly"); // never cleared or rewritten
    const planChanged = billingEventService.emit.mock.calls.find(
      (c: any[]) => c[1] === "plan.changed",
    );
    expect(planChanged?.[3]?.amountDelta).toBe(0);
  });

  // R49 / T49: the reason an admin gives for a plan move lands in the plan-change audit row.
  describe("R49 updatePlan - the reason is written to the audit row", () => {
    const planChangedMeta = () =>
      auditLog.mock.calls
        .map((c: any[]) => c[0])
        .find((a: any) => a.action === AdminAuditAction.TENANT_PLAN_CHANGED)?.meta;
    const periodEnd = new Date("2026-12-01T00:00:00.000Z");

    it("an instant move records the reason", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
        status: "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99 },
          { planKey: "SCALE", monthlyPrice: 499 },
        ],
      });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "STARTER",
        basePriceSnapshot: 99,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart: null,
        periodEnd: null,
      });
      await service.updatePlan(
        TENANT_ID,
        { plan: "PROFESSIONAL", reason: "Moved up after the sales call" } as any,
        ADMIN_ID,
      );
      expect(planChangedMeta()).toMatchObject({ reason: "Moved up after the sales call" });
    });

    it("a scheduled downgrade records the reason too", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
        status: "ACTIVE",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99 },
          { planKey: "SCALE", monthlyPrice: 499 },
        ],
      });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "SCALE",
        basePriceSnapshot: 499,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart: new Date("2026-11-01T00:00:00.000Z"),
        periodEnd,
      });
      await service.updatePlan(
        TENANT_ID,
        { plan: "STARTER", reason: "Customer asked to downsize" } as any,
        ADMIN_ID,
      );
      expect(planChangedMeta()).toMatchObject({
        scheduled: true,
        reason: "Customer asked to downsize",
      });
    });
  });

  // #2470 (Opus (5) on #2458): the admin paths an override row can take besides a ranked upgrade.
  describe("#2470 admin updatePlan — same-rank and a free (0) override keep the fee", () => {
    const catalog = () =>
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99 },
          { planKey: "GROWTH", monthlyPrice: 249 },
          { planKey: "SCALE", monthlyPrice: 499 },
        ],
      });
    const tenant = (plan: string) => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan,
        status: "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
      } as any);
      prisma.tenant.update.mockResolvedValue({ id: TENANT_ID, slug: "acme", plan } as any);
    };
    const sub = (planKey: string, fee: number) =>
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey,
        basePriceSnapshot: fee,
        priceOverrideMonthly: fee,
        discount: null,
        cycle: "MONTHLY",
        periodStart: null,
        periodEnd: null,
      });
    const planDelta = () =>
      billingEventService.emit.mock.calls.find((c: any[]) => c[1] === "plan.changed")?.[3]
        ?.amountDelta;

    // #2045 (6): updatePlan's ledger delta is gated by the shared isPayingRow — a non-PRODUCTION
    // tenant (or a soft-deleted one) is outside the paying set on both sides, so it books Δ0 even on
    // a ranked upgrade that moves its snapshot.
    it.each([
      ["a TEST-class tenant", { class: "TEST", deletedAt: null }],
      [
        "a soft-deleted PRODUCTION tenant",
        { class: "PRODUCTION", deletedAt: new Date("2026-09-01") },
      ],
      ["control: a live PRODUCTION tenant", { class: "PRODUCTION", deletedAt: null }],
    ])("#2045: %s — updatePlan's ranked-upgrade delta", async (label, extra) => {
      catalog();
      tenant("STARTER");
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
        status: "ACTIVE",
        ...extra,
      } as any);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "STARTER",
        basePriceSnapshot: 99,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart: null,
        periodEnd: null,
      });
      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
      // PROFESSIONAL resolves to SCALE (499); a paying row books 499 − 99, a non-paying one Δ0.
      expect(planDelta() ?? 0).toBe(label.startsWith("control") ? 400 : 0);
    });

    it("same-rank change (PROFESSIONAL → SCALE) on an override row: snapshot = the fee, Δ0, no quote", async () => {
      catalog();
      tenant("PROFESSIONAL");
      sub("SCALE", 80);
      const res: any = await service.updatePlan(TENANT_ID, { plan: "SCALE" } as any, ADMIN_ID);
      const write = (prisma as any).tenantSubscription.updateMany.mock.calls[0][0];
      expect(write.data).toMatchObject({ planKey: "SCALE", basePriceSnapshot: 80 });
      expect(write.data).not.toHaveProperty("priceOverrideMonthly");
      expect(res.proratedNow ?? null).toBeNull();
      expect(planDelta() ?? 0).toBe(0);
    });

    // #2470 Opus fold (2) / SA-485b (i): updatePlan read priorSub before its tx; its subscription write is
    // now a compare-and-set on {tenantId, planKey, fee, snapshot} as READ and its tenant write matches the
    // status as read — a Pricing change / reconcile / status change since the read is a 409.
    it("SA-485b: the subscription write is a compare-and-set on planKey + fee + snapshot as read", async () => {
      catalog();
      tenant("STARTER");
      sub("STARTER", 80);
      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
      expect((prisma as any).tenantSubscription.updateMany.mock.calls[0][0].where).toEqual({
        tenantId: TENANT_ID,
        planKey: "STARTER",
        priceOverrideMonthly: 80,
        priceOverridePlanKey: null,
        basePriceSnapshot: 80,
      });
      expect(prisma.tenant.update.mock.calls[0][0].where).toEqual({
        id: TENANT_ID,
        status: "ACTIVE",
      });
    });

    // #2549: on a 409 the tx rolled back, so the post-commit cache invalidations and the admin audit
    // row must be SKIPPED too — a lost race changed nothing.
    const nothingAfterCommit = () => {
      expect(planTransition.invalidateCaches).not.toHaveBeenCalled();
      expect(entitlementsService.invalidate).not.toHaveBeenCalled();
      expect(auditLog).not.toHaveBeenCalled();
    };

    it("#2549: two concurrent first-plan writes — the loser's create hits P2002 ⇒ the same 409, nothing written after", async () => {
      catalog();
      tenant("STARTER");
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue(null);
      (prisma as any).tenantSubscription.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
          code: "P2002",
          clientVersion: "test",
        }),
      );
      const err = await service
        .updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(billingEventService.emit).not.toHaveBeenCalled();
      nothingAfterCommit();
    });

    it("SA-485b: the guarded subscription write misses (a Pricing change since the read) ⇒ 409, nothing booked", async () => {
      catalog();
      tenant("STARTER");
      sub("STARTER", 80);
      (prisma as any).tenantSubscription.updateMany.mockResolvedValueOnce({ count: 0 });
      const err = await service
        .updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(billingEventService.emit).not.toHaveBeenCalled();
      nothingAfterCommit(); // #2549
    });

    it("SA-485b: the tenant row changed status since the read (P2025 on the guarded update) ⇒ 409", async () => {
      catalog();
      tenant("STARTER");
      sub("STARTER", 80);
      prisma.tenant.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("Record not found", {
          code: "P2025",
          clientVersion: "test",
        }),
      );
      const err = await service
        .updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID)
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect(billingEventService.emit).not.toHaveBeenCalled();
      nothingAfterCommit(); // #2549
    });

    it("SA-485b: no subscription row before ⇒ it is CREATED (never a guarded update of nothing)", async () => {
      catalog();
      tenant("STARTER");
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue(null);
      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
      // no guarded compare-and-set of nothing: the only updateMany is the pin writer's (SA-815a), after the create
      expect((prisma as any).tenantSubscription.updateMany.mock.calls).toEqual([
        [{ where: { tenantId: TENANT_ID }, data: { planVersionId: "v-9" } }],
      ]);
      expect((prisma as any).tenantSubscription.create).toHaveBeenCalledWith({
        data: expect.objectContaining({ tenantId: TENANT_ID, planKey: "SCALE" }),
      });
    });

    it("fold: updatePlan locks the Tenant row inside its tx before writing the subscription", async () => {
      catalog();
      tenant("STARTER");
      sub("STARTER", 80);
      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
      const calls = (prisma.$queryRaw as jest.Mock).mock.calls;
      const i = calls.findIndex((c: any[]) =>
        String(c[0]?.join?.("?") ?? c[0]).includes('"Tenant"'),
      );
      expect(i).toBeGreaterThan(-1);
      expect((prisma.$queryRaw as jest.Mock).mock.invocationCallOrder[i]).toBeLessThan(
        ((prisma as any).tenantSubscription.updateMany as jest.Mock).mock.invocationCallOrder[0],
      );
    });

    it("a free (override 0) row upgraded by an admin: snapshot 0, quote 0 with the note, Δ0", async () => {
      catalog();
      tenant("STARTER");
      sub("STARTER", 0);
      prorationService.proratedDiff.mockReturnValue(400);
      const res: any = await service.updatePlan(
        TENANT_ID,
        { plan: "PROFESSIONAL" } as any,
        ADMIN_ID,
      );
      expect(res).toMatchObject({
        proratedNow: 0,
        note: "custom fee unchanged — adjust it in Pricing",
      });
      const write = (prisma as any).tenantSubscription.updateMany.mock.calls[0][0];
      expect(write.data).toMatchObject({ planKey: "SCALE", basePriceSnapshot: 0 });
      expect(planDelta() ?? 0).toBe(0);
    });
  });

  it("logs TENANT_PLAN_CHANGED with the previous and new plan in meta, writes planKey/planVersionId consistent with subscribe(), and invalidates entitlements", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      plan: "STARTER",
      status: "ACTIVE",
      // SA-140: updatePlan()'s wasPaying/isPaying now route through isPayingRow, which needs
      // class/deletedAt too.
      class: "PRODUCTION",
      deletedAt: null,
    } as any);
    prisma.tenant.update.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      plan: "PROFESSIONAL",
    } as any);
    planCatalogService.getPublishedVersion.mockResolvedValue({
      id: "v-9",
      definitions: [
        { planKey: "STARTER", monthlyPrice: 99 },
        { planKey: "GROWTH", monthlyPrice: 249 },
        { planKey: "SCALE", monthlyPrice: 499 },
        { planKey: "ENTERPRISE", monthlyPrice: null },
      ],
    });
    (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
      planKey: "STARTER",
      basePriceSnapshot: 99,
      priceOverrideMonthly: null,
      discount: null,
    });

    await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);

    // PROFESSIONAL normalizes to SCALE (planKeyFromEnum) — the write must carry the
    // catalog's resolved planKey + the published version id, the same shape
    // SubscriptionMutationService.subscribe() writes (subscription-mutation.service.ts:132-163).
    // basePriceSnapshot moves with planKey: MrrService prices from the snapshot alone, so a
    // stale/absent one would report SCALE tenants at the old plan's price (or $0).
    expect(prisma.tenant.update).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: TENANT_ID }), // SA-485b: + the status as read
      data: { plan: "PROFESSIONAL" },
    });
    // SA-815a: BOTH pins are written by the one pin writer, after the subscription write
    expect(prisma.tenant.updateMany).toHaveBeenCalledWith({
      where: { id: TENANT_ID },
      data: { planVersionId: "v-9" },
    });
    expect((prisma as any).tenantSubscription.updateMany).toHaveBeenCalledWith({
      where: { tenantId: TENANT_ID },
      data: { planVersionId: "v-9" },
    });
    expect((prisma as any).tenantSubscription.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ tenantId: TENANT_ID }), // SA-485b: a compare-and-set
      data: {
        currentPlan: "PROFESSIONAL",
        planKey: "SCALE",
        priceOverridePlanKey: null,
        basePriceSnapshot: 499,
        // A committing plan write disarms any scheduled downgrade (round 3, findings 2/9):
        // the 02:00 sweep filters on downgradeEffectiveAt alone, so one left armed would undo
        // this admin's change and deactivate every operator/driver over the target seat cap.
        downgradeToPlanKey: null,
        downgradeEffectiveAt: null,
        retainedUserIds: [],
      },
    });
    // …but it must NOT revoke a cancellation the tenant asked for — that is resume()'s job.
    expect((prisma as any).tenantSubscription.updateMany.mock.calls[0][0].data).not.toHaveProperty(
      "cancelAtPeriodEnd",
    );
    expect(entitlementsService.invalidate).toHaveBeenCalledWith(TENANT_ID);

    // The snapshot run-rate moved $99 → $499, so the append-only ledger must move with it —
    // otherwise `mrr` and `ledgerMrr`/`momDelta` (mrr.service.ts:21-27) diverge by $400 forever.
    expect(billingEventService.emit).toHaveBeenCalledWith(
      TENANT_ID,
      "plan.changed",
      expect.objectContaining({ fromPlan: "STARTER", toPlan: "SCALE", platformAdmin: true }),
      expect.objectContaining({ amountDelta: 400, actorId: ADMIN_ID }),
    );

    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "TENANT_PLAN_CHANGED",
        tenantId: TENANT_ID,
        userId: ADMIN_ID,
        meta: expect.objectContaining({ from: "STARTER", to: "PROFESSIONAL", platformAdmin: true }),
      }),
    );
  });

  it("prices a custom (ENTERPRISE) plan from the tenant's negotiated monthly fee, not $0", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      plan: "STARTER",
      status: "ACTIVE",
      class: "PRODUCTION",
      deletedAt: null,
    } as any);
    prisma.tenant.update.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      plan: "ENTERPRISE",
    } as any);
    planCatalogService.getPublishedVersion.mockResolvedValue({
      id: "v-9",
      definitions: [
        { planKey: "STARTER", monthlyPrice: 99 },
        { planKey: "ENTERPRISE", monthlyPrice: null, isCustom: true },
      ],
    });
    (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
      planKey: "STARTER",
      basePriceSnapshot: 99,
      priceOverrideMonthly: 1200,
      discount: null,
    });

    await service.updatePlan(TENANT_ID, { plan: "ENTERPRISE" } as any, ADMIN_ID);

    // The custom definition carries no catalog price; writing planKey with a null snapshot
    // would enter the tenant in the rollup at $0 base while its add-ons book MRR behind it.
    expect((prisma as any).tenantSubscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ planKey: "ENTERPRISE", basePriceSnapshot: 1200 }),
      }),
    );
    expect(billingEventService.emit).toHaveBeenCalledWith(
      TENANT_ID,
      "plan.changed",
      expect.anything(),
      expect.objectContaining({ amountDelta: 1101 }),
    );
  });

  it("books the add-ons of a plan-less ACTIVE tenant that this change makes paying", async () => {
    // Manual/external activation leaves planKey null, so neither the base nor the add-ons
    // counted (mrr.service.ts:60-66). Setting planKey crosses the tenant INTO the paying
    // set — the ledger delta is the whole contribution, add-ons and discount included.
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      plan: "STARTER",
      status: "ACTIVE",
      class: "PRODUCTION",
      deletedAt: null,
    } as any);
    prisma.tenant.update.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      plan: "PROFESSIONAL",
    } as any);
    planCatalogService.getPublishedVersion.mockResolvedValue({
      id: "v-9",
      definitions: [{ planKey: "SCALE", monthlyPrice: 499 }],
    });
    (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
      planKey: null,
      basePriceSnapshot: null,
      priceOverrideMonthly: null,
      discount: 10,
    });
    prisma.tenantAddon.findMany.mockResolvedValue([
      { priceSnapshot: 39, quantity: 1 },
      { priceSnapshot: 15, quantity: 2 },
    ] as any);

    await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);

    // 499 base + (39 + 30) add-ons − 10 discount
    expect(billingEventService.emit).toHaveBeenCalledWith(
      TENANT_ID,
      "plan.changed",
      expect.objectContaining({ fromPlan: null, toPlan: "SCALE" }),
      expect.objectContaining({ amountDelta: 558 }),
    );
  });

  // SA r-note 5 A5 / Lead follow-up: a comp add-on is a platform grant - never billed, never in MRR. updatePlan's
  // paying-set crossing reads the add-ons through billableAddonWhere (isComp: false) like updateStatus.
  it("N4: a plan change that moves a tenant INTO the paying set books only BILLABLE add-ons (the comp's 20 is not in the delta)", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      plan: "STARTER",
      status: "ACTIVE",
      class: "PRODUCTION",
      deletedAt: null,
    } as any);
    prisma.tenant.update.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      plan: "PROFESSIONAL",
    } as any);
    planCatalogService.getPublishedVersion.mockResolvedValue({
      id: "v-9",
      definitions: [{ planKey: "SCALE", monthlyPrice: 499 }],
    });
    (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
      planKey: null,
      basePriceSnapshot: null,
      priceOverrideMonthly: null,
      discount: 10,
    });
    const rows = [
      { priceSnapshot: 39, quantity: 1, isComp: false },
      { priceSnapshot: 15, quantity: 2, isComp: false },
      { priceSnapshot: 20, quantity: 1, isComp: true },
    ];
    prisma.tenantAddon.findMany.mockImplementation(
      async (a: any) => rows.filter((r) => (a?.where?.isComp === false ? !r.isComp : true)) as any,
    );

    await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);

    // 499 base + (39 + 30) paid add-ons - 10 discount; NOT +20 for the comp
    expect(billingEventService.emit).toHaveBeenCalledWith(
      TENANT_ID,
      "plan.changed",
      expect.anything(),
      expect.objectContaining({ amountDelta: 558 }),
    );
    expect(prisma.tenantAddon.findMany.mock.calls[0][0].where).toEqual({
      tenantId: TENANT_ID,
      active: true,
      isComp: false,
    });
  });

  it("404s updatePlan when no published plan catalog exists, without writing or invalidating", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      class: "PRODUCTION",
      id: TENANT_ID,
      slug: "acme",
      plan: "STARTER",
      status: "ACTIVE",
    } as any);
    planCatalogService.getPublishedVersion.mockResolvedValue(null);

    await expect(
      service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID),
    ).rejects.toThrow("No published plan catalog exists");

    expect(prisma.tenant.update).not.toHaveBeenCalled();
    expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
    expect(entitlementsService.invalidate).not.toHaveBeenCalled();
    expect(billingEventService.emit).not.toHaveBeenCalled();
  });

  // SA-1254 V2 (P-41): the DTOs now accept CORE and ALL_IN (V1), so this is the guard that keeps
  // them unselectable. The published catalog (v13 today) has no row for either key.
  it.each(["CORE", "ALL_IN"])(
    "SA-1254 V2: updatePlan refuses %s while no published catalog row holds it, without writing",
    async (plan) => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
        status: "ACTIVE",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v13",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99 },
          { planKey: "GROWTH", monthlyPrice: 249 },
          { planKey: "SCALE", monthlyPrice: 499 },
          { planKey: "ENTERPRISE", monthlyPrice: null },
        ],
      });

      await expect(service.updatePlan(TENANT_ID, { plan } as any, ADMIN_ID)).rejects.toThrow(
        `Plan "${plan}" is not in the published plan catalog`,
      );

      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect(billingEventService.emit).not.toHaveBeenCalled();
    },
  );

  // SA-1254 V2 (P-41, R-56 F2): the same guard on the other two admin paths that set a plan.
  const V13_WITHOUT_CORE_OR_ALL_IN = {
    id: "v13",
    definitions: [
      { planKey: "STARTER", monthlyPrice: 99 },
      { planKey: "GROWTH", monthlyPrice: 249 },
      { planKey: "SCALE", monthlyPrice: 499 },
      { planKey: "ENTERPRISE", monthlyPrice: null },
    ],
  };

  it.each(["CORE", "ALL_IN"])(
    "SA-1254 V2: activateManualSubscription refuses %s while no published catalog row holds it, without writing",
    async (plan) => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue(V13_WITHOUT_CORE_OR_ALL_IN);

      await expect(
        service.activateManualSubscription(
          TENANT_ID,
          { plan, billingPeriodDays: 30, paymentMethod: "BANK_TRANSFER" } as any,
          ADMIN_ID,
        ),
      ).rejects.toThrow(`Plan "${plan}" is not in the published plan catalog`);

      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect(billingEventService.emit).not.toHaveBeenCalled();
    },
  );

  it.each(["CORE", "ALL_IN"])(
    "SA-1254 V2: createTenant refuses %s while no published catalog row holds it, before creating",
    async (plan) => {
      prisma.tenant.findUnique.mockResolvedValue(null); // slug not taken
      prisma.user.findFirst.mockResolvedValue(null);
      planCatalogService.getPublishedVersion.mockResolvedValue(V13_WITHOUT_CORE_OR_ALL_IN);

      await expect(
        service.createTenant({
          slug: "acme-v2",
          businessName: "Acme V2 Co",
          adminEmail: "owner@acme-v2.example.com",
          adminUsername: "acme_v2_owner",
          timezone: "America/Chicago",
          plan,
        } as any),
      ).rejects.toThrow(`Plan "${plan}" is not in the published plan catalog`);

      expect(prisma.tenant.create).not.toHaveBeenCalled();
    },
  );

  // ADMIN-UPDATEPLAN-1: updatePlan() never computed or surfaced a mid-cycle prorated amount,
  // and applied every change — upgrade AND downgrade — instantly, unlike the tenant-facing
  // path (subscribe()/upgrade()/downgrade()), which schedules a downgrade at period end with
  // no proration/credit. The lead ruling aligns the admin path to the tenant path: an upgrade
  // stays instant but now surfaces `proratedNow` from the promoted ProrationService.proratedDiff;
  // a downgrade now SCHEDULES instead of applying immediately.
  describe("updatePlan — ADMIN-UPDATEPLAN-1 proration + downgrade scheduling", () => {
    const periodStart = new Date("2026-09-01T00:00:00Z");
    const periodEnd = new Date("2026-10-01T00:00:00Z");

    it("REG-ADMIN-UPDATEPLAN-1 an UPGRADE surfaces proratedNow from the shared ProrationService.proratedDiff, called with the tenant path's own inputs, and still applies instantly", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
        status: "ACTIVE",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99 },
          { planKey: "SCALE", monthlyPrice: 499 },
        ],
      });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "STARTER",
        basePriceSnapshot: 99,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart,
        periodEnd,
      });
      prorationService.proratedDiff.mockReturnValue(200);

      const result = await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);

      // Same inputs the tenant-facing upgrade() passes to the SAME shared helper: the sub's
      // cycle/period window, and the monthly-price DELTA (new catalog price − old catalog
      // price) — never the ledger-adjusted amountDelta computed below it.
      expect(prorationService.proratedDiff).toHaveBeenCalledWith(
        { cycle: "MONTHLY", periodStart, periodEnd },
        400, // 499 − 99
      );
      expect(result.proratedNow).toBe(200);
      // An upgrade still applies instantly — unchanged from today.
      expect(prisma.tenant.update).toHaveBeenCalledWith({
        where: expect.objectContaining({ id: TENANT_ID }), // SA-485b: + the status as read
        data: { plan: "PROFESSIONAL" },
      });
      expect(prisma.tenant.updateMany).toHaveBeenCalledWith({
        where: { id: TENANT_ID },
        data: { planVersionId: "v-9" }, // SA-815a: the one pin writer
      });
    });

    it("REG-ADMIN-UPDATEPLAN-1 a DOWNGRADE schedules at period end (downgradeToPlanKey/downgradeEffectiveAt) and does NOT change the tenant's plan today", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
        status: "ACTIVE",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99 },
          { planKey: "SCALE", monthlyPrice: 499 },
        ],
      });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "SCALE",
        basePriceSnapshot: 499,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart,
        periodEnd,
      });

      const result = await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);

      // FINDING-1 (round 2 review): cancelAtPeriodEnd is no longer part of this write at all —
      // the admin path has no standing to silently flip a tenant's own cancellation flag (see
      // the dedicated "FINDING-1" describe block below). Was: `..., cancelAtPeriodEnd: false`.
      expect((prisma as any).tenantSubscription.update).toHaveBeenCalledWith({
        where: { tenantId: TENANT_ID },
        data: {
          downgradeToPlanKey: "STARTER",
          priceOverridePlanKey: null,
          downgradeEffectiveAt: periodEnd,
          retainedUserIds: [],
        },
      });
      // Nothing applies today: no instant plan write, no upsert (that is the cron's job at
      // period end, mirroring downgrade() never touching tenant.plan either).
      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect(result.plan).toBe("PROFESSIONAL");
      expect(result.downgradeToPlanKey).toBe("STARTER");
    });

    it("REG-R4 a scheduled downgrade books NO plan.changed ledger delta at request time — billing-cron applyScheduledDowngrades books it when it actually fires", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
        status: "ACTIVE",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99 },
          { planKey: "SCALE", monthlyPrice: 499 },
        ],
      });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "SCALE",
        basePriceSnapshot: 499,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart,
        periodEnd,
      });

      await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);

      // RED against pre-fix updatePlan(), which always emits "plan.changed" with the full
      // instant run-rate delta, upgrade or downgrade alike — the run-rate has not actually
      // changed yet, so booking it now (and again when the cron fires) would double-book.
      const changedCalls = billingEventService.emit.mock.calls.filter(
        (c: any[]) => c[1] === "plan.changed",
      );
      expect(changedCalls).toHaveLength(0);
    });

    // #2551 fold (SA-503a delta): the scheduled-downgrade branch writes the subscription row and then
    // inserts a BillingEvent (Tenant FK ⇒ KEY SHARE) — it must take the Tenant lock FIRST, the house
    // order, or it can 40P01 against a Tenant-first writer (reconcile/Pricing).
    it("#2551: the scheduled-downgrade tx takes the Tenant lock before its subscription write", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
        status: "ACTIVE",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99 },
          { planKey: "SCALE", monthlyPrice: 499 },
        ],
      });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "SCALE",
        basePriceSnapshot: 499,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart: new Date("2026-07-01"),
        periodEnd: new Date("2026-08-01"),
      });
      const order: string[] = [];
      (prisma.$queryRaw as jest.Mock).mockImplementation(async (strings: TemplateStringsArray) => {
        if (/FROM "Tenant" WHERE id = \? FOR UPDATE/.test(Array.from(strings).join("?")))
          order.push("tenant-lock");
        return [];
      });
      (prisma as any).tenantSubscription.update.mockImplementation(async () => {
        order.push("sub-write");
        return {};
      });

      await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);

      expect(order).toEqual(["tenant-lock", "sub-write"]);
    });

    // Coverage gap flagged when the row above landed: the DOWNGRADE branch's own guard —
    // it cannot SCHEDULE a downgrade against a subscription with no `periodEnd` to schedule
    // against (mirrors SubscriptionMutationService.downgrade()'s identical check at
    // subscription-mutation.service.ts:712-716 — same precondition, same reasoning: a
    // schedule written with `downgradeEffectiveAt: null` is filtered OUT by
    // billing-cron.service.ts's applyScheduledDowngrades() query, so the UI would report the
    // downgrade as accepted while the cron can never apply it) — was untested.
    it("REG a DOWNGRADE with no periodEnd on the subscription rejects with BadRequestException — writes nothing, emits nothing", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
        status: "ACTIVE",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99 },
          { planKey: "SCALE", monthlyPrice: 499 },
        ],
      });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "SCALE",
        basePriceSnapshot: 499,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart,
        periodEnd: null, // no active billing period to schedule against
      });

      await expect(
        service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID),
      ).rejects.toThrow(/no active billing period/);

      expect((prisma as any).tenantSubscription.update).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect(billingEventService.emit).not.toHaveBeenCalled();
    });
  });

  // FINDING-1 (MUST-FIX, money, round 2 review): updatePlan()'s DOWNGRADE branch used to write
  // `cancelAtPeriodEnd: false`, silently revoking a tenant's own pending cancellation with no
  // SUBSCRIPTION_RESUMED event and no audit line — billing then continued indefinitely on a
  // tenant who had cancelled. downgrade() (subscription-mutation.service.ts) may clear its OWN
  // tenant's cancellation because that is the tenant replacing their own choice; updatePlan() is
  // a platform admin acting on someone else's subscription and has no standing to make that
  // call. The fix refuses the WHOLE mutation — either direction — up front, before either branch
  // runs, whenever a cancellation is armed.
  describe("updatePlan — FINDING-1 refuses an admin plan change while a cancellation is armed", () => {
    const periodStart = new Date("2026-09-01T00:00:00Z");
    const periodEnd = new Date("2026-10-01T00:00:00Z");

    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
        status: "ACTIVE",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99 },
          { planKey: "SCALE", monthlyPrice: 499 },
        ],
      });
    });

    it("REG-B401 refuses an UPGRADE attempt for a tenant with cancelAtPeriodEnd: true — nothing written, no event", async () => {
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "STARTER",
        basePriceSnapshot: 99,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart,
        periodEnd,
        cancelAtPeriodEnd: true,
      });

      // PROFESSIONAL normalizes to SCALE — rankTo > rankFrom, an upgrade.
      await expect(
        service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID),
      ).rejects.toThrow(/cancellation pending/i);

      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.update).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect(billingEventService.emit).not.toHaveBeenCalled();
    });

    it("REG-B401 refuses a DOWNGRADE attempt for a tenant with cancelAtPeriodEnd: true — nothing written, no event", async () => {
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "SCALE",
        basePriceSnapshot: 499,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart,
        periodEnd,
        cancelAtPeriodEnd: true,
      });

      // STARTER is a downgrade from the prior SCALE plan — rankTo < rankFrom.
      await expect(
        service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID),
      ).rejects.toThrow(/cancellation pending/i);

      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.update).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect(billingEventService.emit).not.toHaveBeenCalled();
    });

    it("E6: a refused plan change (cancellation pending) leaves the open payment link alone", async () => {
      const now = Math.floor(Date.now() / 1000);
      const expire = jest.fn().mockResolvedValue({});
      (stripeMock as any).client = {
        checkout: {
          sessions: {
            list: jest.fn().mockResolvedValue({
              data: [
                {
                  id: "cs_open",
                  status: "open",
                  url: "https://pay.test/1",
                  created: now,
                  expires_at: now + 3600,
                  metadata: { tenantId: TENANT_ID },
                  subscription: null,
                },
              ],
              has_more: false,
            }),
            expire,
          },
        },
      };
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "STARTER",
        basePriceSnapshot: 99,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart,
        periodEnd,
        cancelAtPeriodEnd: true,
        stripeCustomerId: "cus_1",
      });
      await expect(
        service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID),
      ).rejects.toThrow(/cancellation pending/i);
      expect(expire).not.toHaveBeenCalled();
    });
  });

  // FINDING-2 (MUST-FIX, money, round 2 review): the scheduling branch guarded periodEnd but not
  // the tenant's status. billing-cron.service.ts's applyScheduledDowngrades() filters on
  // `tenant.status === "ACTIVE"`, so a READ_ONLY or TRIAL tenant's "scheduled" downgrade could
  // never fire — the tenant kept the higher plan's entitlements/MRR forever. Before this wave
  // that path applied instantly, so this closes a regression the wave introduced. `before.status`
  // (read once, at the top of updatePlan, before this call writes anything) is the gate.
  describe("updatePlan — FINDING-2 gates scheduling on the tenant actually being ACTIVE", () => {
    const periodStart = new Date("2026-09-01T00:00:00Z");
    const periodEnd = new Date("2026-10-01T00:00:00Z");

    it.each(["READ_ONLY", "TRIAL"])(
      "REG-B401 a DOWNGRADE for a %s tenant applies instantly and does not schedule",
      async (status) => {
        prisma.tenant.findUnique.mockResolvedValue({
          class: "PRODUCTION",
          id: TENANT_ID,
          slug: "acme",
          plan: "PROFESSIONAL",
          status,
        } as any);
        prisma.tenant.update.mockResolvedValue({
          id: TENANT_ID,
          slug: "acme",
          plan: "STARTER",
        } as any);
        planCatalogService.getPublishedVersion.mockResolvedValue({
          id: "v-9",
          definitions: [
            { planKey: "STARTER", monthlyPrice: 99 },
            { planKey: "SCALE", monthlyPrice: 499 },
          ],
        });
        (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
          planKey: "SCALE",
          basePriceSnapshot: 499,
          priceOverrideMonthly: null,
          discount: null,
          cycle: "MONTHLY",
          periodStart,
          periodEnd,
          cancelAtPeriodEnd: false,
        });

        const result = await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);

        // RED today: the pre-fix scheduling branch guards only periodEnd, not tenant status, so
        // a READ_ONLY/TRIAL tenant gets "scheduled" against a cron that filters ACTIVE-only —
        // the change never fires and the tenant keeps paying (and using) the higher plan.
        expect((prisma as any).tenantSubscription.update).not.toHaveBeenCalled();
        expect(prisma.tenant.update).toHaveBeenCalledWith({
          where: expect.objectContaining({ id: TENANT_ID }), // SA-485b: + the status as read
          data: { plan: "STARTER" },
        });
        expect(prisma.tenant.updateMany).toHaveBeenCalledWith({
          where: { id: TENANT_ID },
          data: { planVersionId: "v-9" }, // SA-815a: the one pin writer
        });
        // SA-485b: the instant write is the compare-and-set updateMany (still disarms a downgrade).
        const written = (prisma as any).tenantSubscription.updateMany.mock.calls.find(
          (c: any[]) => "downgradeToPlanKey" in c[0].data,
        )[0];
        expect(written.data.downgradeToPlanKey).toBeNull();
        expect(result.downgradeToPlanKey).toBeUndefined();
      },
    );
  });

  // SA-733 D8 / SA-733r [M7] (B1104 + B1103): the admin plan edit reaches Stripe like the tenant upgrade does —
  // Stripe-first, one update, the override beating the plan price, the included add-ons stop billing and stay on (SA-786).
  describe("updatePlan — Stripe-first plan change (SA-733 D8)", () => {
    const periodStart = new Date("2026-09-01T00:00:00Z");
    const periodEnd = new Date("2026-10-01T00:00:00Z");
    const ITEM = (id: string, cents: number, product: string, quantity = 1) => ({
      id,
      quantity,
      price: { unit_amount: cents, currency: "usd", recurring: { interval: "month" }, product },
    });
    let stripe: any;

    function arrange(opts: {
      from: string;
      fromKey: string;
      status?: string;
      stripeStatus?: string;
      stripeItems?: any[];
      sub?: Record<string, unknown>;
      addons?: any[];
    }) {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: opts.from,
        status: opts.status ?? "ACTIVE",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", name: "Starter", monthlyPrice: 99 },
          { planKey: "GROWTH", name: "Growth", monthlyPrice: 249 },
          { planKey: "SCALE", name: "Scale", monthlyPrice: 499 },
          { planKey: "ENTERPRISE", name: "Enterprise", monthlyPrice: null, isCustom: true },
        ],
        addonSkus: [
          { sku: "FORECASTING", name: "Forecasting", monthlyPrice: 25, includedAtPlan: "SCALE" },
        ],
      });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: opts.fromKey,
        basePriceSnapshot: 249,
        priceOverrideMonthly: null,
        priceOverrideAnnual: null,
        stripeSubId: "sub_1",
        externalPayment: false,
        discount: null,
        cycle: "MONTHLY",
        periodStart,
        periodEnd,
        cancelAtPeriodEnd: false,
        ...(opts.sub ?? {}),
      });
      (prisma as any).tenantAddon.findMany.mockResolvedValue(opts.addons ?? []);
      // emitAddonDelta's paying-set read, under the tenant lock, after the plan write.
      (prisma.tenant as any).findUniqueOrThrow = jest.fn().mockResolvedValue({
        status: opts.status ?? "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { planKey: "SCALE" },
      });
      stripe = fakeStripeSubscription(
        opts.stripeItems ?? [ITEM("si_base", 24900, "prod_growth"), ITEM("si_fc", 2500, "prod_fc")],
        opts.stripeStatus ?? "active",
      );
      (service as any).stripe = stripe;
    }
    const forecasting = {
      id: "ta_fc",
      addonKey: "FORECASTING",
      sku: "FORECASTING",
      quantity: 1,
      priceSnapshot: 25,
      stripeItemId: "si_fc",
      isComp: false,
      active: true,
    };

    // W-1523 (SA-1332 follow-up): while a checkout's link is pending, its subscription's terms belong to that checkout,
    // so the admin plan change refuses with the coded 409 before any Stripe call, as the self-serve gate does.
    describe("W-1523: a link-pending subscription", () => {
      const pendingLink = () =>
        (prisma as any).auditLog.findFirst.mockImplementation(async ({ where }: any) =>
          where?.action === STRIPE_CHECKOUT_LINKED_ACTION
            ? { meta: { sessionId: "cs_pending" }, createdAt: new Date("2026-09-10T00:00:00Z") }
            : null,
        );
      const refusal = (err: unknown) => {
        expect(err).toBeInstanceOf(ConflictException);
        expect((err as ConflictException).getResponse()).toMatchObject({
          code: API_ERROR_CODES.CHECKOUT_PAYMENT_PROCESSING,
        });
      };

      it.each([
        ["an instant move up", "PROFESSIONAL"],
        ["a scheduled move down", "STARTER"],
      ])(
        "W-1523: %s is refused CHECKOUT_PAYMENT_PROCESSING, with no Stripe call and no plan write [the base item rewritten]",
        async (_n, plan) => {
          arrange({ from: "GROWTH", fromKey: "GROWTH" });
          pendingLink();
          const err = await service
            .updatePlan(TENANT_ID, { plan } as any, ADMIN_ID)
            .catch((e: unknown) => e);
          refusal(err);
          expect(stripe.updateSubscription).not.toHaveBeenCalled();
          expect(stripe.getSubscription).not.toHaveBeenCalled();
          expect(prisma.tenant.update).not.toHaveBeenCalled();
        },
      );

      it("W-1523: with no pending link the same move still goes through Stripe (unchanged)", async () => {
        arrange({ from: "GROWTH", fromKey: "GROWTH" });
        await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
        expect(stripe.updateSubscription).toHaveBeenCalled();
      });
    });

    it("runs under the tenant-price advisory lock (the family the price override takes), keyed on the tenant", async () => {
      const { withAdvisoryLock } = jest.requireMock("../common/db-locks");
      withAdvisoryLock.mockClear();
      arrange({ from: "GROWTH", fromKey: "GROWTH" });
      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
      expect(withAdvisoryLock).toHaveBeenCalledWith(
        { family: "tenant-price", key: TENANT_ID, mode: "wait", waitMs: 20_000 },
        expect.any(Function),
      );
    });

    describe("W-1338 L14: the open payment link (E5)", () => {
      const now = Math.floor(Date.now() / 1000);
      const open = () => {
        const expire = jest.fn().mockResolvedValue({});
        stripe.client = {
          ...stripe.client,
          checkout: {
            sessions: {
              list: jest.fn().mockResolvedValue({
                data: [
                  {
                    id: "cs_open",
                    status: "open",
                    url: "https://pay.test/1",
                    created: now,
                    expires_at: now + 3600,
                    metadata: { tenantId: TENANT_ID },
                    subscription: null,
                  },
                ],
                has_more: false,
              }),
              expire,
            },
          },
        };
        return expire;
      };

      it("E5: a plan move expires the open session before the first Stripe write", async () => {
        arrange({ from: "GROWTH", fromKey: "GROWTH", sub: { stripeCustomerId: "cus_1" } });
        const expire = open();
        await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
        expect(expire).toHaveBeenCalledWith("cs_open");
        expect(expire.mock.invocationCallOrder[0]).toBeLessThan(
          stripe.updateSubscription.mock.invocationCallOrder[0],
        );
      });

      describe("W-3027: a scheduled change (made, altered or cleared) closes the page, best effort", () => {
        const armed = { stripeCustomerId: "cus_1", downgradeToPlanKey: "GROWTH" };
        const doors: [string, string, Record<string, unknown>][] = [
          ["made", "STARTER", { stripeCustomerId: "cus_1" }],
          ["altered", "STARTER", armed],
          ["cleared by the same plan again", "PROFESSIONAL", armed],
        ];
        const saved = () =>
          [
            ...(prisma as any).tenantSubscription.update.mock.calls,
            ...(prisma as any).tenantSubscription.updateMany.mock.calls,
          ].filter((c: any[]) => "downgradeToPlanKey" in c[0].data);
        beforeEach(() => {
          (prisma as any).tenantSubscription.update.mockClear();
          (prisma as any).tenantSubscription.updateMany.mockClear();
        });

        it.each(doors)("%s: the open session is expired", async (_n, plan, sub) => {
          arrange({ from: "PROFESSIONAL", fromKey: "SCALE", sub });
          const expire = open();
          await service.updatePlan(TENANT_ID, { plan } as any, ADMIN_ID);
          expect(expire).toHaveBeenCalledWith("cs_open");
          expect(saved()).toHaveLength(1);
        });

        it.each(doors)("%s: closing fails and the change still saves", async (_n, plan, sub) => {
          arrange({ from: "PROFESSIONAL", fromKey: "SCALE", sub });
          const expire = open();
          expire.mockRejectedValue(new Error("stripe down"));
          await service.updatePlan(TENANT_ID, { plan } as any, ADMIN_ID);
          expect(expire).toHaveBeenCalled();
          expect(saved()).toHaveLength(1);
        });
      });

      it("E5: re-saving the same plan keeps the open session", async () => {
        arrange({ from: "SCALE", fromKey: "SCALE", sub: { stripeCustomerId: "cus_1" } });
        const expire = open();
        await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
        expect(expire).not.toHaveBeenCalled();
      });
    });

    it("an UPGRADE on a Stripe tenant pushes the new plan price with create_prorations, once, before the local write", async () => {
      arrange({ from: "GROWTH", fromKey: "GROWTH" });
      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);

      expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
      const [subId, params, opts] = stripe.updateSubscription.mock.calls[0];
      expect(subId).toBe("sub_1");
      expect(params.proration_behavior).toBe("create_prorations");
      expect(params.items[0]).toMatchObject({
        id: "si_base",
        price_data: { unit_amount: 49900, product: "rf_plan_scale" },
      });
      expect(opts.idempotencyKey).toMatch(/^tenant-1:plan-change:v-9:/);
    });

    it("the tenant's price override WINS over the plan price", async () => {
      arrange({ from: "GROWTH", fromKey: "GROWTH", sub: { priceOverrideMonthly: 300 } });
      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
      expect(stripe.updateSubscription.mock.calls[0][1].items[0].price_data.unit_amount).toBe(
        30000,
      );
    });

    it("the included add-on's Stripe item is deleted in the same update; the row stays ACTIVE at $0 and its MRR books -price once (R3)", async () => {
      arrange({ from: "GROWTH", fromKey: "GROWTH", addons: [forecasting] });
      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);

      expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
      expect(stripe.updateSubscription.mock.calls[0][1].items).toContainEqual({
        id: "si_fc",
        deleted: true,
      });
      expect((prisma as any).tenantAddon.update).toHaveBeenCalledWith({
        where: { id: "ta_fc" },
        data: { priceSnapshot: 0, stripeItemId: null },
      });
      const addonDeltas = billingEventService.emit.mock.calls.filter(
        (c: any[]) => c[1] === "addon.disabled",
      );
      expect(addonDeltas.map((c: any[]) => c[3].amountDelta)).toEqual([-25]);
    });

    it("the local compare-and-set losing after Stripe applied puts Stripe back (revert, same key + :revert) and the 409 stands", async () => {
      arrange({ from: "GROWTH", fromKey: "GROWTH" });
      (prisma as any).tenantSubscription.updateMany.mockResolvedValue({ count: 0 });

      await expect(
        service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID),
      ).rejects.toBeInstanceOf(ConflictException);

      expect(stripe.updateSubscription).toHaveBeenCalledTimes(2);
      const [, , fwd] = stripe.updateSubscription.mock.calls[0];
      const [, revert, rev] = stripe.updateSubscription.mock.calls[1];
      expect(rev.idempotencyKey).toBe(`${fwd.idempotencyKey}:revert`);
      expect(revert.items[0]).toMatchObject({ id: "si_base", price_data: { unit_amount: 24900 } });
    });

    it("review M2: GROWTH -> ENTERPRISE (a custom plan) still stops billing the add-on the higher plan includes (R3)", async () => {
      arrange({
        from: "GROWTH",
        fromKey: "GROWTH",
        sub: { priceOverrideMonthly: 300 },
        addons: [forecasting],
      });
      await service.updatePlan(TENANT_ID, { plan: "ENTERPRISE" } as any, ADMIN_ID);

      expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
      const params = stripe.updateSubscription.mock.calls[0][1];
      expect(params.items).toContainEqual({ id: "si_fc", deleted: true });
      expect(params.proration_behavior).toBe("none"); // a custom plan is not a ranked-and-priced upgrade
      expect((prisma as any).tenantAddon.update).toHaveBeenCalledWith({
        where: { id: "ta_fc" },
        data: { priceSnapshot: 0, stripeItemId: null },
      });
    });

    it("review L2: an upgrade on a past_due Stripe subscription claims no prorated charge in the result", async () => {
      arrange({ from: "GROWTH", fromKey: "GROWTH", stripeStatus: "past_due" });
      prorationService.proratedDiff.mockReturnValue(200);
      const res: any = await service.updatePlan(
        TENANT_ID,
        { plan: "PROFESSIONAL" } as any,
        ADMIN_ID,
      );
      expect(stripe.updateSubscription.mock.calls[0][1].proration_behavior).toBe("none");
      expect(res.proratedNow).toBe(0);
    });

    it("review L2 control: the same upgrade on an ACTIVE subscription still reports the proration", async () => {
      arrange({ from: "GROWTH", fromKey: "GROWTH" });
      prorationService.proratedDiff.mockReturnValue(200);
      const res: any = await service.updatePlan(
        TENANT_ID,
        { plan: "PROFESSIONAL" } as any,
        ADMIN_ID,
      );
      expect(res.proratedNow).toBe(200);
    });

    it("R1 Option B: an early pre-renewal downgrade push is undone FIRST - Stripe is restored to the current price before the plan edit prorates", async () => {
      arrange({
        from: "GROWTH",
        fromKey: "GROWTH",
        sub: { downgradeToPlanKey: "STARTER" },
        stripeItems: [ITEM("si_base", 9900, "prod_low")],
      });
      (service as any).scheduledPrice = new ScheduledPriceChangeService(prisma as any, stripe, {
        getVersionForTenant: jest.fn(async () => await planCatalogService.getPublishedVersion()),
        getPublishedVersion: jest.fn().mockResolvedValue(null),
      } as any);

      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);

      expect(stripe.updateSubscription).toHaveBeenCalledTimes(2);
      expect(stripe.updateSubscription.mock.calls[0][1].items[0].price_data.unit_amount).toBe(
        24900,
      );
      expect(stripe.updateSubscription.mock.calls[0][1].proration_behavior).toBe("none");
      expect(stripe.updateSubscription.mock.calls[1][1].items[0].price_data.unit_amount).toBe(
        49900,
      );
      expect(stripe.updateSubscription.mock.calls[1][1].proration_behavior).toBe(
        "create_prorations",
      );
    });

    describe("W-3027: altering or clearing a scheduled change undoes the price it put on the card", () => {
      // On SCALE ($499) with a change to GROWTH ($249) already on the card.
      const pushed = (cents = 24900) => {
        arrange({
          from: "PROFESSIONAL",
          fromKey: "SCALE",
          sub: { downgradeToPlanKey: "GROWTH", downgradeEffectiveAt: periodEnd },
          stripeItems: [ITEM("si_base", cents, "prod_growth")],
        });
        (service as any).scheduledPrice = new ScheduledPriceChangeService(prisma as any, stripe, {
          getVersionForTenant: jest.fn(async () => await planCatalogService.getPublishedVersion()),
          getPublishedVersion: jest.fn().mockResolvedValue(null),
        } as any);
      };
      const save = (plan: string) => service.updatePlan(TENANT_ID, { plan } as any, ADMIN_ID);

      it("altered to another plan: the kept plan's price is back before the row gets the new target [24900]", async () => {
        pushed();
        const write = (prisma as any).tenantSubscription.update as jest.Mock;
        write.mockClear();
        expect(await save("STARTER")).toMatchObject({ downgradeToPlanKey: "STARTER" });
        expect(stripe.amountOf("si_base")).toBe(49900);
        expect(stripe.updateSubscription.mock.calls[0][1].proration_behavior).toBe("none");
        expect(stripe.updateSubscription.mock.invocationCallOrder[0]).toBeLessThan(
          write.mock.invocationCallOrder[0],
        );
      });

      it("cleared by saving the plan it is on: the kept plan's price is back [24900]", async () => {
        pushed();
        await save("PROFESSIONAL");
        expect(stripe.amountOf("si_base")).toBe(49900);
      });

      describe("a renewal within the hourly check's 48 hours", () => {
        const due = () => {
          const soon = new Date(Date.now() + 60 * 60 * 1000);
          pushed(49900);
          Object.assign(stripe.state.items[0], {
            current_period_start: soon.getTime() / 1000 - 86400,
            current_period_end: soon.getTime() / 1000,
          });
          const row = { planKey: "SCALE", stripeSubId: "sub_1", periodEnd: soon };
          (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
            ...row,
            downgradeToPlanKey: "GROWTH",
            downgradeEffectiveAt: soon,
            tenant: { status: "ACTIVE", deletedAt: null },
          });
          (prisma as any).tenantSubscription.findMany.mockResolvedValue([{ tenantId: TENANT_ID }]);
        };

        it("the saved change's price is pushed at once, after the row is written [no push]", async () => {
          due();
          const write = (prisma as any).tenantSubscription.update as jest.Mock;
          write.mockClear();
          await save("GROWTH");
          expect(stripe.amountOf("si_base")).toBe(24900);
          expect(write.mock.invocationCallOrder[0]).toBeLessThan(
            stripe.updateSubscription.mock.invocationCallOrder[0],
          );
        });

        it.each(["the push", "the read of what is due"])(
          "%s fails: the change still saves",
          async (which) => {
            due();
            const failing =
              which === "the push"
                ? stripe.updateSubscription
                : (prisma as any).tenantSubscription.findMany;
            failing.mockRejectedValue(new Error("down"));
            await expect(save("GROWTH")).resolves.toMatchObject({ downgradeToPlanKey: "GROWTH" });
            expect(failing).toHaveBeenCalled();
          },
        );
      });

      it("the same change saved again leaves the card as it is", async () => {
        pushed();
        await save("GROWTH");
        expect(stripe.updateSubscription).not.toHaveBeenCalled();
      });

      it.each(["STARTER", "PROFESSIONAL"])(
        "an amount that isn't ours is never overwritten (%s)",
        async (plan) => {
          pushed(12345);
          await save(plan);
          expect(stripe.amountOf("si_base")).toBe(12345);
        },
      );

      it.each(["STARTER", "PROFESSIONAL"])(
        "Stripe can't be reached: the save answers as it does today (%s), and the card is flagged",
        async (plan) => {
          pushed();
          stripe.getSubscription.mockRejectedValue(new Error("stripe down"));
          const error = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
          await expect(save(plan)).resolves.toMatchObject({ id: TENANT_ID });
          expect(error.mock.calls.map((c) => String(c[0])).join("\n")).toContain("needs_reconcile");
          error.mockRestore();
        },
      );
    });

    it("S4: a lost commit acknowledgement is a SUCCESS - the audit row and the cache invalidation still happen, Stripe is not reverted", async () => {
      arrange({ from: "GROWTH", fromKey: "GROWTH" });
      const target = { planKey: "SCALE", planVersionId: "v-9" };
      prisma.$transaction.mockImplementationOnce(async (fn: any) => {
        await fn({ ...prisma, tenantSubscription: (prisma as any).tenantSubscription });
        // the write committed; the client is told it failed
        (prisma as any).tenantSubscription.findUnique.mockResolvedValue(target);
        throw new Error("connection lost after commit");
      });
      (prisma.tenant as any).findUniqueOrThrow.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
      });

      const res: any = await service.updatePlan(
        TENANT_ID,
        { plan: "PROFESSIONAL" } as any,
        ADMIN_ID,
      );

      expect(res).toMatchObject({ id: TENANT_ID, plan: "PROFESSIONAL" });
      expect(stripe.updateSubscription).toHaveBeenCalledTimes(1); // the push only
      expect(entitlementsService.invalidate).toHaveBeenCalledWith(TENANT_ID);
      expect(auditLog).toHaveBeenCalledWith(
        expect.objectContaining({ action: "TENANT_PLAN_CHANGED", userId: ADMIN_ID }),
      );
    });

    it("S4: a failed revert is a distinct 502 PLAN_CHANGE_STRIPE_AHEAD (not the ordinary 409), with an audit row naming both prices", async () => {
      arrange({ from: "GROWTH", fromKey: "GROWTH" });
      (prisma as any).tenantSubscription.updateMany.mockResolvedValue({ count: 0 });
      const applyPush = stripe.updateSubscription.getMockImplementation()!;
      stripe.updateSubscription
        .mockImplementationOnce(applyPush)
        .mockRejectedValueOnce(new Error("stripe down"));

      const err: any = await service
        .updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID)
        .catch((e: unknown) => e);

      expect(err.getStatus()).toBe(502);
      expect(err.getResponse().code).toBe("PLAN_CHANGE_STRIPE_AHEAD");
      expect(err.getResponse().message).toContain("Stripe now bills $499");
      const created = (prisma as any).auditLog.create.mock.calls.map((c: any[]) => c[0].data);
      expect(created).toContainEqual(
        expect.objectContaining({
          tenantId: TENANT_ID,
          userId: ADMIN_ID,
          meta: expect.objectContaining({ kind: "plan_change_stripe_ahead" }),
        }),
      );
    });

    it("re-saving the plan the tenant is already on pushes nothing", async () => {
      arrange({ from: "PROFESSIONAL", fromKey: "SCALE" });
      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
    });

    it("an instant (non-ACTIVE) downgrade pushes with proration none, never retiring an add-on", async () => {
      arrange({
        from: "PROFESSIONAL",
        fromKey: "SCALE",
        status: "READ_ONLY",
        addons: [forecasting],
      });
      await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);

      expect(stripe.updateSubscription).toHaveBeenCalledTimes(1);
      const params = stripe.updateSubscription.mock.calls[0][1];
      expect(params.proration_behavior).toBe("none");
      expect(params.items.some((i: any) => i.deleted)).toBe(false);
      expect((prisma as any).tenantAddon.update).not.toHaveBeenCalled();
    });

    it("a SCHEDULED downgrade pushes nothing now (the cron pushes at the period end, none)", async () => {
      arrange({ from: "PROFESSIONAL", fromKey: "SCALE" });
      await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
      expect(stripe.getSubscription).not.toHaveBeenCalled();
    });

    it("a tenant without a Stripe subscription pushes nothing and still stops billing the included add-on, which stays ACTIVE at $0 (R3)", async () => {
      arrange({
        from: "GROWTH",
        fromKey: "GROWTH",
        sub: { stripeSubId: null },
        addons: [{ ...forecasting, stripeItemId: null }],
      });
      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);
      expect(stripe.updateSubscription).not.toHaveBeenCalled();
      expect((prisma as any).tenantAddon.update).toHaveBeenCalledWith({
        where: { id: "ta_fc" },
        data: { priceSnapshot: 0, stripeItemId: null },
      });
    });

    // SA-786 S2 / R10: the instant DOWN arm (a non-ACTIVE tenant, or a custom plan moving to a ranked one).
    // A $0 add-on the old plan included starts to bill at the target version's catalog price, per billing mode.
    describe("instant down-move re-prices an add-on the old plan included (R10)", () => {
      const included = {
        ...forecasting,
        priceSnapshot: 0,
        stripeItemId: null,
      };
      const customToStarter = (sub: Record<string, unknown>, addons: any[] = [included]) =>
        arrange({ from: "ENTERPRISE", fromKey: "ENTERPRISE", status: "ACTIVE", sub, addons });

      it("MANUAL tenant: priced at the catalog price in the plan-write transaction, +25 booked once, a DUE notice", async () => {
        customToStarter({ stripeSubId: null, externalPayment: true });
        (prisma as any).tenantAddon.updateMany.mockResolvedValue({ count: 1 });
        await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);

        expect((prisma as any).tenantAddon.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({
            // limited to the locked rows by the writer: AND: [guard, { id: { in } }]
            where: {
              AND: expect.arrayContaining([
                expect.objectContaining({ id: "ta_fc", stripeItemId: null, isComp: false }),
              ]),
            },
            data: { priceSnapshot: 25 },
          }),
        );
        const enabled = billingEventService.emit.mock.calls.filter(
          (c: any[]) => c[1] === "addon.enabled",
        );
        expect(enabled.map((c: any[]) => c[3].amountDelta)).toEqual([25]);
        const notices = (prisma as any).auditLog.create.mock.calls.map((c: any[]) => c[0].data);
        expect(notices.filter((n: any) => n.action === "ADDON_MANUAL_INVOICE_DUE")).toHaveLength(1);
      });

      it("STRIPE tenant: the row is billed AFTER the plan write through the mutation service (plan_change, always_invoice)", async () => {
        customToStarter({ stripeSubId: "sub_1" });
        const billAddonsLeavingInclusion = jest.fn().mockResolvedValue({});
        (service as any).mutations = { billAddonsLeavingInclusion };
        await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);

        expect(billAddonsLeavingInclusion).toHaveBeenCalledTimes(1);
        const [tenantId, rows, , source, opts] = billAddonsLeavingInclusion.mock.calls[0];
        expect(tenantId).toBe(TENANT_ID);
        expect(rows.map((r: any) => r.id)).toEqual(["ta_fc"]);
        expect(source).toBe("plan_change");
        expect(opts).toEqual({ prorationBehavior: "always_invoice" });
        expect((prisma as any).tenantAddon.updateMany).not.toHaveBeenCalled(); // no local re-price for Stripe
      });

      it("UNBILLED tenant: nothing is written (the row stays at $0 and books nothing)", async () => {
        customToStarter({ stripeSubId: null, externalPayment: false });
        await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);
        expect((prisma as any).tenantAddon.updateMany).not.toHaveBeenCalled();
        expect(
          billingEventService.emit.mock.calls.filter((c: any[]) => c[1] === "addon.enabled"),
        ).toHaveLength(0);
      });
    });
  });

  it("activateManualSubscription disarms every pending transition when it rolls the period (round 3, findings 2/9)", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      class: "PRODUCTION",
    } as any);
    prisma.tenant.update.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      status: "ACTIVE",
      plan: "PROFESSIONAL",
    } as any);
    // "PROFESSIONAL" normalizes to "SCALE" via planKeyFromEnum — finding 2's fix now validates
    // the target against the published catalog before activating, so it needs a SCALE row here.
    planCatalogService.getPublishedVersion.mockResolvedValue({
      id: "v-1",
      definitions: [{ planKey: "SCALE", monthlyPrice: 349, isCustom: false }],
    } as any);

    await service.activateManualSubscription(
      TENANT_ID,
      { plan: "PROFESSIONAL", billingPeriodDays: 30, paymentMethod: "BANK_TRANSFER" } as any,
      ADMIN_ID,
    );

    // A downgrade left armed now points at the OLD (already past) period end, so the very next
    // 02:00 sweep fires it against the subscription this admin just activated — re-pricing the
    // row and deactivating every operator/driver over the target plan's seat cap.
    expect((prisma as any).tenantSubscription.upsert.mock.calls[0][0].update).toMatchObject({
      cancelAtPeriodEnd: false,
      downgradeToPlanKey: null,
      downgradeEffectiveAt: null,
      retainedUserIds: [],
    });
  });

  // B1400 round 1 (R-528 MEDIUM 2): staff activation writes the interval beside the cycle, through the one mapping.
  // The yearly-row refusal trusts the interval first, so a cycle written alone leaves a stale interval in charge.
  describe("B1400: staff activation writes billingInterval with cycle", () => {
    const activate = async (billingPeriodDays: number) => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "PROFESSIONAL",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "SCALE", monthlyPrice: 349, isCustom: false }],
      } as any);
      await service.activateManualSubscription(
        TENANT_ID,
        { plan: "PROFESSIONAL", billingPeriodDays, paymentMethod: "BANK_TRANSFER" } as any,
        ADMIN_ID,
      );
      return (prisma as any).tenantSubscription.upsert.mock.calls[0][0];
    };

    it("a 365-day activation over a past monthly checkout writes ANNUAL + year, and the row is refused as yearly [interval not written: still month, passes]", async () => {
      const args = await activate(365);
      expect(args.create).toMatchObject({ cycle: "ANNUAL", billingInterval: "year" });
      expect(args.update).toMatchObject({ cycle: "ANNUAL", billingInterval: "year" });
      const row = { billingInterval: "month", cycle: "MONTHLY", ...args.update };
      let code: unknown = "not refused";
      try {
        assertSubscribeNotYearlyRow(row);
      } catch (e: any) {
        code = e.getResponse?.().code;
      }
      expect(code).toBe(API_ERROR_CODES.SUBSCRIBE_YEARLY_PLAN);
    });

    it("a 30-day activation over a past yearly checkout writes MONTHLY + month, and the row passes [interval not written: still year, refused]", async () => {
      const args = await activate(30);
      expect(args.create).toMatchObject({ cycle: "MONTHLY", billingInterval: "month" });
      expect(args.update).toMatchObject({ cycle: "MONTHLY", billingInterval: "month" });
      const row = { billingInterval: "year", cycle: "ANNUAL", ...args.update };
      expect(() => assertSubscribeNotYearlyRow(row)).not.toThrow();
    });
  });

  // SA-788 (c) C-R1: the activation result lists the tenant's add-ons before and after (read under the tenant lock at
  // the start of the transaction and again just before commit), and what changed - including a row this activation
  // priced. On master the result has no `addons` at all.
  it("C-R1: activateManualSubscription returns addons { before, after, changed } with the row it priced", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      class: "PRODUCTION",
    } as any);
    prisma.tenant.update.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      status: "ACTIVE",
      plan: "PROFESSIONAL",
    } as any);
    planCatalogService.getPublishedVersion.mockResolvedValue({
      id: "v-1",
      definitions: [{ planKey: "SCALE", monthlyPrice: 349, isCustom: false }],
      addonSkus: [{ sku: "FORECASTING", name: "Forecasting", monthlyPrice: 25 }],
    } as any);
    const row = (priceSnapshot: number) => ({
      addonKey: "FORECASTING",
      sku: "FORECASTING",
      active: true,
      priceSnapshot,
      isComp: false,
    });
    let reads = 0;
    (prisma as any).tenantAddon.findMany.mockImplementation(async (a: any) =>
      a?.orderBy && a?.where && Object.keys(a.where).length === 1
        ? [row(++reads === 1 ? 0 : 25)]
        : [],
    );

    const res: any = await service.activateManualSubscription(
      TENANT_ID,
      { plan: "PROFESSIONAL", billingPeriodDays: 30, paymentMethod: "BANK_TRANSFER" } as any,
      ADMIN_ID,
    );

    expect(res.addons).toEqual({
      before: [
        {
          addonKey: "FORECASTING",
          sku: "FORECASTING",
          name: "Forecasting",
          active: true,
          priceSnapshot: 0,
          isComp: false,
        },
      ],
      after: [
        {
          addonKey: "FORECASTING",
          sku: "FORECASTING",
          name: "Forecasting",
          active: true,
          priceSnapshot: 25,
          isComp: false,
        },
      ],
      changed: [{ addonKey: "FORECASTING", field: "priceSnapshot", before: 0, after: 25 }],
    });
  });

  describe("Opus item 7: activateManualSubscription vs a held catch-up claim", () => {
    const activate = () =>
      service.activateManualSubscription(
        TENANT_ID,
        { plan: "PROFESSIONAL", billingPeriodDays: 30, paymentMethod: "BANK_TRANSFER" } as any,
        ADMIN_ID,
      );
    const arrange = (catchupState: string | null) => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "PROFESSIONAL",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "SCALE", monthlyPrice: 349, isCustom: false }],
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        name: "Acme",
        slug: "acme",
        status: "ACTIVE",
        readOnlyReason: null,
        class: "PRODUCTION",
        deletedAt: null,
        subscription: {
          planKey: "SCALE",
          basePriceSnapshot: 349,
          discount: 0,
          priceOverrideMonthly: null,
          couponFull: false,
          catchupState,
        },
      } as any);
    };

    it.each(["AWAITING_FIRST_PAYMENT", "RELEASING"])(
      "%s: 409 CATCHUP_PENDING under the Tenant lock, nothing written",
      async (state) => {
        arrange(state);
        const err = await activate().catch((e) => e);
        expect(err).toBeInstanceOf(ConflictException);
        expect((err as ConflictException).getResponse()).toMatchObject({ code: "CATCHUP_PENDING" });
        expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      },
    );

    // SA-733r5 MF3 (Lead review): this used to ALLOW an activation while the session was open ("the stale-checkout
    // guard covers it"). It does not: the customer can still pay the open session AFTER staff recorded the same
    // October by activating, which charges them twice. Flipped deliberately: a SESSION_OPEN claim refuses too.
    it("SESSION_OPEN: 409 ACTIVATION_CATCHUP_SESSION_OPEN under the Tenant lock, nothing written", async () => {
      arrange("SESSION_OPEN");
      const err = await activate().catch((e) => e);
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: "ACTIVATION_CATCHUP_SESSION_OPEN",
      });
      expect(JSON.stringify((err as ConflictException).getResponse())).not.toMatch(
        /SESSION_OPEN[^"]*SESSION_OPEN/,
      );
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
    });

    it("no claim is not refused", async () => {
      arrange(null);
      await expect(activate()).resolves.toBeTruthy();
    });
  });

  // B864 / SA-277: updateTenantPriceOverride()'s back-fill branch books the run-rate delta
  // unconditionally — it never checks whether the tenant is actually in MrrService's paying
  // set (isPayingRow), so entering the negotiated fee on a still-TRIAL ENTERPRISE tenant books
  // a delta for a tenant that isn't paying yet. The snapshot itself must still be written (the
  // fee is real, priced-in data), but nothing should be booked until the tenant crosses into
  // the paying set (e.g. via activateManualSubscription — see REG-B864-TRIAL-OVERRIDE below).
  it("REG-B864-TRIAL-OVERRIDE books nothing on a TRIAL tenant (flips REG-OVERRIDE-BACKFILL-TRIAL + :1144, SA-277)", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      class: "PRODUCTION",
    } as any);
    prisma.tenant.findUniqueOrThrow.mockResolvedValue({
      status: "TRIAL",
      class: "PRODUCTION",
      deletedAt: null,
      subscription: { planKey: "ENTERPRISE" },
    } as any);
    (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
      priceOverrideMonthly: null,
      planKey: "ENTERPRISE",
      basePriceSnapshot: null,
    });

    await service.updateTenantPriceOverride(TENANT_ID, { monthly: 1200 } as any, ADMIN_ID);

    const upsertArg = (prisma as any).tenantSubscription.upsert.mock.calls.at(-1)[0];
    // The snapshot is still real, priced-in data — the back-fill write itself is unaffected.
    expect(upsertArg.update.basePriceSnapshot).toBe(1200);
    // RED today: the bug books the delta regardless of the tenant's paying-set status.
    expect(billingEventService.emit.mock.calls.map((c: any) => c[3]?.amountDelta)).toEqual([]);
  });

  it("REG-B864-TRIAL-OVERRIDE override then activation books exactly +1200 once", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      class: "PRODUCTION",
    } as any);
    prisma.tenant.findUniqueOrThrow.mockResolvedValue({
      status: "TRIAL",
      class: "PRODUCTION",
      deletedAt: null,
      subscription: { planKey: "ENTERPRISE" },
    } as any);
    (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
      priceOverrideMonthly: null,
      planKey: "ENTERPRISE",
      basePriceSnapshot: null,
    });

    await service.updateTenantPriceOverride(TENANT_ID, { monthly: 1200 } as any, ADMIN_ID);

    // The negotiated fee is now on the row — activation is the moment this TRIAL tenant
    // actually crosses into the paying set, and that crossing is what should book the delta.
    prisma.tenant.findUniqueOrThrow.mockResolvedValue({
      status: "TRIAL",
      class: "PRODUCTION",
      deletedAt: null,
      // #2460: the real row carries the override the call above just set — activation (SA-464)
      // snapshots priceOverrideMonthly ?? catalog on the crossing, so the fixture must too.
      subscription: {
        planKey: "ENTERPRISE",
        basePriceSnapshot: 1200,
        discount: 0,
        priceOverrideMonthly: 1200,
      },
    } as any);
    (prisma as any).tenantAddon.findMany.mockResolvedValue([]);
    planCatalogService.getPublishedVersion.mockResolvedValue({
      id: "v-9",
      definitions: [{ planKey: "SCALE", monthlyPrice: 499, isCustom: false }],
    } as any);
    prisma.tenant.update.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      status: "ACTIVE",
      plan: "PROFESSIONAL",
    } as any);

    await service.activateManualSubscription(
      TENANT_ID,
      { plan: "PROFESSIONAL", billingPeriodDays: 365, paymentMethod: "BANK_TRANSFER" } as any,
      ADMIN_ID,
    );

    // RED today: the override above ALSO books +1200 it shouldn't, so the total is 2400 —
    // the tenant's negotiated fee gets counted twice for one real crossing into paying.
    const totalDelta = billingEventService.emit.mock.calls.reduce(
      (sum: number, c: any) => sum + (c[3]?.amountDelta ?? 0),
      0,
    );
    expect(totalDelta).toBe(1200);
    expect(billingEventService.emit).toHaveBeenCalledWith(
      TENANT_ID,
      "plan.changed",
      expect.anything(),
      expect.objectContaining({ actorId: ADMIN_ID }),
    );
  });

  // P3 (pin, SA-277): a tenant that's already ACTIVE/PRODUCTION with a resolved planKey is
  // already in the paying set — the back-fill delta must still book for it, unchanged from
  // before this bug's fix.
  it("price-override on an ACTIVE/PRODUCTION tenant still books the run-rate delta with actorId (P3)", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      class: "PRODUCTION",
    } as any);
    prisma.tenant.findUniqueOrThrow.mockResolvedValue({
      status: "ACTIVE",
      class: "PRODUCTION",
      deletedAt: null,
      subscription: { planKey: "ENTERPRISE" },
    } as any);
    (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
      priceOverrideMonthly: null,
      planKey: "ENTERPRISE",
      basePriceSnapshot: null,
    });

    await service.updateTenantPriceOverride(TENANT_ID, { monthly: 1200 } as any, ADMIN_ID);

    expect((prisma as any).tenantSubscription.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        update: expect.objectContaining({ basePriceSnapshot: 1200 }),
      }),
    );
    expect(billingEventService.emit).toHaveBeenCalledWith(
      TENANT_ID,
      "plan.changed",
      expect.objectContaining({ toPlan: "ENTERPRISE", priceOverrideBackfill: true }),
      expect.objectContaining({ amountDelta: 1200, actorId: ADMIN_ID }),
    );
    // P3: the tenant row lock (:1451) runs inside the tx, before the paying-set read
    // (findUniqueOrThrow) it gates — a racing activateManualSubscription() must serialize
    // on the lock before this decides backfillBase's emit.
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    const lockOrder = (prisma.$queryRaw as jest.Mock).mock.invocationCallOrder[0];
    const readOrder = (prisma.tenant.findUniqueOrThrow as jest.Mock).mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(readOrder);
  });

  it("price-override leaves a grandfathered basePriceSnapshot alone and emits nothing", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      class: "PRODUCTION",
    } as any);
    prisma.tenant.findUniqueOrThrow.mockResolvedValue({
      status: "ACTIVE",
      class: "PRODUCTION",
      deletedAt: null,
      subscription: { planKey: "ENTERPRISE", basePriceSnapshot: 900, priceOverrideMonthly: 800 },
    } as any);
    (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
      priceOverrideMonthly: 800,
      planKey: "ENTERPRISE",
      basePriceSnapshot: 900,
    });

    await service.updateTenantPriceOverride(TENANT_ID, { monthly: 1200 } as any, ADMIN_ID);

    const upsertArg = (prisma as any).tenantSubscription.upsert.mock.calls.at(-1)[0];
    expect(upsertArg.update.basePriceSnapshot).toBeUndefined();
    expect(billingEventService.emit).not.toHaveBeenCalled();
  });

  // SA-733 D8: the override is STRIPE-FIRST, takes an explicit effective mode, runs under a per-tenant
  // advisory lock, re-syncs Stripe from the COMMITTED row when the local write fails, and its audit row
  // records the old price, the new price and the mode.
  describe("updateTenantPriceOverride — SA-733 D8 Stripe-first, lock, effective mode, audit", () => {
    const VERSION = new Date("2026-10-01T09:00:00.000Z");
    const livePush = {
      synced: true,
      oldAmount: 100,
      newAmount: 80,
      proration: "create_prorations" as const,
    };
    const lockMock = () => (require("../common/db-locks") as any).withAdvisoryLock as jest.Mock;
    const txRow = (override: { monthly: number; annual?: number | null }) =>
      ({
        status: "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: {
          planKey: "ENTERPRISE",
          basePriceSnapshot: 100,
          priceOverrideMonthly: override.monthly,
          priceOverrideAnnual: override.annual ?? null,
        },
      }) as any;
    const preRow = {
      priceOverrideMonthly: 100,
      priceOverrideAnnual: null,
      planKey: "ENTERPRISE",
      basePriceSnapshot: 100,
      updatedAt: VERSION,
    };
    const committedRow = (monthly: number | null) => ({
      priceOverrideMonthly: monthly,
      priceOverrideAnnual: null,
      updatedAt: new Date("2026-10-01T09:30:00.000Z"),
    });

    beforeEach(() => {
      lockMock().mockClear();
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        priceOverrideMonthly: 100,
        priceOverrideAnnual: null,
        planKey: "ENTERPRISE",
        basePriceSnapshot: 100,
        updatedAt: VERSION,
      });
      prisma.tenant.findUniqueOrThrow.mockResolvedValue(txRow({ monthly: 100 }));
      platformPricingService.resolveTenantPricing
        .mockResolvedValueOnce({
          planKey: "ENTERPRISE",
          planName: "Enterprise",
          monthly: 100,
          annual: 1000,
          source: "override",
          currency: "usd",
        })
        .mockResolvedValue({
          planKey: "ENTERPRISE",
          planName: "Enterprise",
          monthly: 80,
          annual: 800,
          source: "override",
          currency: "usd",
        });
      billingServiceMock.pushResolvedPriceToStripe.mockResolvedValue(livePush);
      billingServiceMock.syncStripeSubscriptionPrice.mockResolvedValue(livePush);
    });

    it("review: an override committed after an EARLY downgrade push restores the current price FIRST, then the override push goes out", async () => {
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        ...preRow,
        stripeSubId: "sub_1",
        downgradeToPlanKey: "STARTER",
      });
      const restore = jest.fn().mockResolvedValue(undefined);
      (service as any).scheduledPrice = {
        restoreIfPushedLocked: restore,
        applyDueLocked: jest.fn(),
      };

      await service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID);

      expect(restore).toHaveBeenCalledWith(TENANT_ID, "STARTER", {
        mustBeCleared: false,
        audience: "admin",
      });
      expect(restore.mock.invocationCallOrder[0]).toBeLessThan(
        billingServiceMock.pushResolvedPriceToStripe.mock.invocationCallOrder[0],
      );
    });

    // R-88 F6 / W-1338 L14: the fee save closes the open payment link BEFORE anything is sent or written.
    describe("open payment link", () => {
      const now = Math.floor(Date.now() / 1000);
      const arrangeSessions = (data: unknown[]) => {
        const expire = jest.fn().mockResolvedValue({});
        (stripeMock as any).client = {
          checkout: {
            sessions: { list: jest.fn().mockResolvedValue({ data, has_more: false }), expire },
          },
        };
        (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
          ...preRow,
          stripeCustomerId: "cus_1",
        });
        return expire;
      };
      const session = (over: Record<string, unknown>) => ({
        id: "cs_open",
        status: "open",
        url: "https://pay.test/1",
        created: now,
        expires_at: now + 3600,
        metadata: { tenantId: TENANT_ID },
        subscription: null,
        ...over,
      });

      it("expires the open session before the price is pushed to Stripe", async () => {
        const expire = arrangeSessions([session({})]);
        await service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID);
        expect(expire).toHaveBeenCalledWith("cs_open");
        expect(expire.mock.invocationCallOrder[0]).toBeLessThan(
          billingServiceMock.pushResolvedPriceToStripe.mock.invocationCallOrder[0],
        );
      });

      it("refuses while a paid session is not applied, and sends and saves nothing", async () => {
        const expire = arrangeSessions([
          session({ id: "cs_paid", status: "complete", subscription: "sub_new" }),
        ]);
        await expect(
          service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID),
        ).rejects.toMatchObject({
          response: { code: API_ERROR_CODES.CHECKOUT_PAYMENT_IN_PROGRESS },
        });
        expect(expire).not.toHaveBeenCalled();
        expect(billingServiceMock.pushResolvedPriceToStripe).not.toHaveBeenCalled();
        expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      });

      it("E1: clearing the fee on a plan the catalog cannot price is refused and expires nothing", async () => {
        const expire = arrangeSessions([session({})]);
        platformPricingService.resolveCatalogPricing = jest
          .fn()
          .mockRejectedValue(new Error("no catalog price")) as any;
        await expect(
          service.updateTenantPriceOverride(TENANT_ID, { monthly: null } as any, ADMIN_ID),
        ).rejects.toThrow("no catalog price");
        expect(expire).not.toHaveBeenCalled();
        expect(billingServiceMock.pushResolvedPriceToStripe).not.toHaveBeenCalled();
      });
    });

    it("review: ... and a restore that FAILS stops the override before anything else is sent or saved", async () => {
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        ...preRow,
        stripeSubId: "sub_1",
        downgradeToPlanKey: "STARTER",
      });
      (service as any).scheduledPrice = {
        restoreIfPushedLocked: jest.fn().mockRejectedValue(new Error("stripe down")),
        applyDueLocked: jest.fn(),
      };

      await expect(
        service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID),
      ).rejects.toThrow("stripe down");
      expect(billingServiceMock.pushResolvedPriceToStripe).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
    });

    it("review: no schedule (or no Stripe subscription) -> no restore", async () => {
      const restore = jest.fn();
      (service as any).scheduledPrice = {
        restoreIfPushedLocked: restore,
        applyDueLocked: jest.fn(),
      };
      await service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID);
      expect(restore).not.toHaveBeenCalled();
    });

    it("now_prorated is pushed with the proposed override and the pre-change row version", async () => {
      await service.updateTenantPriceOverride(
        TENANT_ID,
        { monthly: 80, effective: "now_prorated" } as any,
        ADMIN_ID,
      );
      expect(billingServiceMock.pushResolvedPriceToStripe).toHaveBeenCalledWith(TENANT_ID, {
        effective: "now_prorated",
        proposed: { monthly: 80, annual: null, planKey: null },
        version: VERSION,
      });
    });

    it("omitting effective means next_cycle", async () => {
      await service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID);
      expect(billingServiceMock.pushResolvedPriceToStripe).toHaveBeenCalledWith(
        TENANT_ID,
        expect.objectContaining({ effective: "next_cycle" }),
      );
    });

    it("a clear (null) is proposed as a clear and keeps the other column", async () => {
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        priceOverrideMonthly: 100,
        priceOverrideAnnual: 900,
        planKey: "ENTERPRISE",
        basePriceSnapshot: 100,
        updatedAt: VERSION,
      });
      prisma.tenant.findUniqueOrThrow.mockResolvedValue(txRow({ monthly: 100, annual: 900 }));
      platformPricingService.resolveCatalogPricing = jest
        .fn()
        .mockResolvedValue({ monthly: 249 }) as any;
      await service.updateTenantPriceOverride(TENANT_ID, { annual: null } as any, ADMIN_ID);
      expect(billingServiceMock.pushResolvedPriceToStripe).toHaveBeenCalledWith(
        TENANT_ID,
        expect.objectContaining({ proposed: { monthly: 100, annual: null, planKey: null } }),
      );
    });

    it("Stripe goes FIRST: the push happens before the override row is written", async () => {
      await service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID);
      const pushOrder = billingServiceMock.pushResolvedPriceToStripe.mock.invocationCallOrder[0];
      const writeOrder = (prisma as any).tenantSubscription.upsert.mock.invocationCallOrder[0];
      expect(pushOrder).toBeLessThan(writeOrder);
    });

    it("the whole read-push-write sequence runs INSIDE the per-tenant price advisory lock", async () => {
      let inLock = false;
      const seen: boolean[] = [];
      lockMock().mockImplementationOnce(async (_o: unknown, fn: () => Promise<unknown>) => {
        inLock = true;
        try {
          return { acquired: true, value: await fn() };
        } finally {
          inLock = false;
        }
      });
      billingServiceMock.pushResolvedPriceToStripe.mockImplementation(async () => {
        seen.push(inLock);
        return livePush;
      });
      (prisma as any).tenantSubscription.upsert.mockImplementation(async () => {
        seen.push(inLock);
        return {};
      });
      await service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID);
      expect(lockMock()).toHaveBeenCalledWith(
        expect.objectContaining({ family: "tenant-price", key: TENANT_ID, mode: "wait" }),
        expect.any(Function),
      );
      expect(seen).toEqual([true, true]);
    });

    it("a price-lock timeout is a 409 CONCURRENT_UPDATE and nothing reaches Stripe or the row", async () => {
      const { LockTimeoutError } = jest.requireActual("../common/db-locks");
      lockMock().mockRejectedValueOnce(new LockTimeoutError("billing", "k", 20_000));
      await expect(
        service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID),
      ).rejects.toMatchObject({ response: { code: "CONCURRENT_UPDATE" } });
      expect(billingServiceMock.pushResolvedPriceToStripe).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
    });

    it("a Stripe failure refuses the change: 503, no row written, no audit, no ledger sync", async () => {
      billingServiceMock.pushResolvedPriceToStripe.mockResolvedValue({
        synced: false,
        reason: "stripe_update_failed",
      });
      const err: any = await service
        .updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID)
        .catch((e) => e);
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      // Item 7: no blind "retry shortly" — Stripe may have cached the failure.
      expect(err.message).toContain("Check the subscription in Stripe");
      expect(err.message).not.toContain("Retry shortly");
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect(billingServiceMock.syncStripeSubscriptionPrice).not.toHaveBeenCalled();
      expect(auditLog).not.toHaveBeenCalled();
    });

    it.each(["no_subscription_item", "no_base_item", "stripe_not_configured"])(
      "item 8: a live subscription Stripe cannot reprice (%s) REFUSES the change, nothing written",
      async (reason) => {
        billingServiceMock.pushResolvedPriceToStripe.mockResolvedValue({ synced: false, reason });
        await expect(
          service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID),
        ).rejects.toThrow(ServiceUnavailableException);
        expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      },
    );

    it.each(["no_active_stripe_subscription", "subscription_not_active_canceled"])(
      "a non-live subscription (%s) is not a failure: the row is still written",
      async (reason) => {
        billingServiceMock.pushResolvedPriceToStripe.mockResolvedValue({ synced: false, reason });
        await service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID);
        expect((prisma as any).tenantSubscription.upsert).toHaveBeenCalledTimes(1);
      },
    );

    it("a local write failure AFTER Stripe moved re-syncs Stripe from the COMMITTED row (no remembered amount) and rethrows", async () => {
      (prisma as any).tenantSubscription.upsert.mockRejectedValueOnce(new Error("db down"));
      (prisma as any).tenantSubscription.findUnique
        .mockResolvedValueOnce(preRow)
        .mockResolvedValueOnce(committedRow(100));
      await expect(
        service.updateTenantPriceOverride(
          TENANT_ID,
          { monthly: 80, effective: "now_prorated" } as any,
          ADMIN_ID,
        ),
      ).rejects.toThrow("db down");
      expect(billingServiceMock.pushResolvedPriceToStripe).toHaveBeenCalledTimes(2);
      // The second call prices from the committed row: no `proposed`, the same proration mode.
      expect(billingServiceMock.pushResolvedPriceToStripe.mock.calls[1]).toEqual([
        TENANT_ID,
        { effective: "now_prorated", version: new Date("2026-10-01T09:30:00.000Z") },
      ]);
      expect(billingServiceMock.syncStripeSubscriptionPrice).not.toHaveBeenCalled();
      expect(auditLog).not.toHaveBeenCalled();
    });

    it("item 6: the re-sync needs no revert handle - a synced push with nothing else to hold still re-syncs", async () => {
      billingServiceMock.pushResolvedPriceToStripe.mockResolvedValue({ synced: true });
      (prisma as any).tenantSubscription.upsert.mockRejectedValueOnce(new Error("db down"));
      (prisma as any).tenantSubscription.findUnique
        .mockResolvedValueOnce(preRow)
        .mockResolvedValueOnce(committedRow(100));
      await expect(
        service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID),
      ).rejects.toThrow("db down");
      expect(billingServiceMock.pushResolvedPriceToStripe).toHaveBeenCalledTimes(2);
    });

    it("a fee committed by another writer while this request was in flight: 409, and Stripe follows THAT row (never a stale revert)", async () => {
      prisma.tenant.findUniqueOrThrow.mockResolvedValue(txRow({ monthly: 150 })); // moved from 100
      (prisma as any).tenantSubscription.findUnique
        .mockResolvedValueOnce(preRow)
        .mockResolvedValueOnce(committedRow(150));
      await expect(
        service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID),
      ).rejects.toThrow(ConflictException);
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect(billingServiceMock.pushResolvedPriceToStripe).toHaveBeenCalledTimes(2);
      expect(billingServiceMock.pushResolvedPriceToStripe.mock.calls[1][1]).not.toHaveProperty(
        "proposed",
      );
    });

    it("when the committed row already holds the proposed fee the request succeeds with NO re-sync", async () => {
      (prisma as any).tenantSubscription.upsert.mockRejectedValueOnce(new Error("commit ack lost"));
      (prisma as any).tenantSubscription.findUnique
        .mockResolvedValueOnce(preRow)
        .mockResolvedValueOnce(committedRow(80));
      await expect(
        service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID),
      ).resolves.toBeDefined();
      expect(billingServiceMock.pushResolvedPriceToStripe).toHaveBeenCalledTimes(1);
      expect(auditLog).toHaveBeenCalledTimes(1);
    });

    it("an UNCHANGED push (Stripe never moved) that then fails locally is rethrown without any re-sync", async () => {
      billingServiceMock.pushResolvedPriceToStripe.mockResolvedValue({
        synced: true,
        unchanged: true,
      });
      (prisma as any).tenantSubscription.upsert.mockRejectedValueOnce(new Error("db down"));
      (prisma as any).tenantSubscription.findUnique
        .mockResolvedValueOnce(preRow)
        .mockResolvedValueOnce(committedRow(100));
      await expect(
        service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID),
      ).rejects.toThrow("db down");
      expect(billingServiceMock.pushResolvedPriceToStripe).toHaveBeenCalledTimes(1);
    });

    it("item 2: when Stripe cannot be re-synced the HTTP error says Stripe is ahead, with both amounts - not the original error", async () => {
      (prisma as any).tenantSubscription.upsert.mockRejectedValueOnce(new Error("db down"));
      (prisma as any).tenantSubscription.findUnique
        .mockResolvedValueOnce(preRow)
        .mockResolvedValueOnce(committedRow(100));
      billingServiceMock.pushResolvedPriceToStripe
        .mockResolvedValueOnce(livePush)
        .mockResolvedValueOnce({ synced: false, reason: "stripe_update_failed" });
      const err: any = await service
        .updateTenantPriceOverride(
          TENANT_ID,
          { monthly: 80, effective: "now_prorated" } as any,
          ADMIN_ID,
        )
        .catch((e) => e);
      expect(err).toBeInstanceOf(BadGatewayException);
      expect(err.getResponse().code).toBe("PRICE_OVERRIDE_STRIPE_AHEAD");
      expect(err.message).toBe(
        "Stripe now bills $80, the database still says $100 - reconcile the subscription price before changing it again.",
      );
      const entry = auditLog.mock.calls.at(-1)![0];
      expect(entry.userId).toBe(ADMIN_ID);
      expect(entry.meta).toMatchObject({
        platformAdmin: true,
        kind: "price_override_stripe_ahead",
        effective: "now_prorated",
        synced: true,
      });
    });

    it("item 2: an unreachable database (cannot read the committed row) is also reported as Stripe-ahead", async () => {
      (prisma as any).tenantSubscription.upsert.mockRejectedValueOnce(new Error("db down"));
      (prisma as any).tenantSubscription.findUnique
        .mockResolvedValueOnce(preRow)
        .mockRejectedValueOnce(new Error("db down"));
      await expect(
        service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID),
      ).rejects.toBeInstanceOf(BadGatewayException);
    });

    it("the audit row records actor, OLD price, NEW price and the effective mode", async () => {
      const res = await service.updateTenantPriceOverride(
        TENANT_ID,
        { monthly: 80, effective: "now_prorated" } as any,
        ADMIN_ID,
      );
      expect(auditLog).toHaveBeenCalledTimes(1);
      const entry = auditLog.mock.calls[0][0];
      expect(entry.userId).toBe(ADMIN_ID);
      expect(entry.tenantId).toBe(TENANT_ID);
      expect(entry.meta).toEqual({
        platformAdmin: true,
        kind: "price_override",
        monthly: 80,
        annual: null,
        forPlan: null,
        effective: "now_prorated",
        oldPrice: { monthly: 100, annual: 1000, source: "override" },
        newPrice: { monthly: 80, annual: 800, source: "override" },
        sync: { synced: true, oldAmount: 100, newAmount: 80, proration: "create_prorations" },
      });
      expect((res as any).sync).toMatchObject({ synced: true, proration: "create_prorations" });
    });

    it("item 4: the audit row is written BEFORE the ledger half, and a ledger failure is not a 500", async () => {
      billingServiceMock.syncStripeSubscriptionPrice.mockRejectedValue(new Error("ledger tx lost"));
      await expect(
        service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID),
      ).resolves.toBeDefined();
      expect(auditLog).toHaveBeenCalledTimes(1);
      const auditOrder = auditLog.mock.invocationCallOrder[0];
      const syncOrder = billingServiceMock.syncStripeSubscriptionPrice.mock.invocationCallOrder[0];
      expect(auditOrder).toBeLessThan(syncOrder);
    });

    it("the ledger half reuses the Stripe-first push - Stripe is not called a second time", async () => {
      await service.updateTenantPriceOverride(TENANT_ID, { monthly: 80 } as any, ADMIN_ID);
      expect(billingServiceMock.syncStripeSubscriptionPrice).toHaveBeenCalledWith(TENANT_ID, {
        pushed: livePush,
      });
      expect(billingServiceMock.pushResolvedPriceToStripe).toHaveBeenCalledTimes(1);
    });

    // AUTOPAY-1 PR-A4: a card payer's admins get one email per fee change, AFTER the audit row; the figures are Stripe's.
    describe("AUTOPAY-1 PR-A4: the fee-change email to a card payer's admins", () => {
      const PERIOD_END = new Date("2026-12-15T06:00:00.000Z");
      const cardPayer = {
        ...preRow,
        stripeSubId: "sub_1",
        periodEnd: PERIOD_END,
        billingInterval: "month",
      };
      const nextCycle = { synced: true, oldAmount: 99, newAmount: 129, proration: "none" as const };
      let notifyFeeChanged: jest.Mock;
      let savedAt: Date;
      beforeEach(() => {
        notifyFeeChanged = jest.fn().mockResolvedValue({ status: "sent", recipients: 2 });
        const claimFeeChange = jest.fn().mockResolvedValue(true);
        (service as any).billingNotifications = { notifyFeeChanged, claimFeeChange };
        // W-3090: what a save wrote on its event is what its mail is decided from
        savedAt = new Date("2026-12-01T06:00:00.000Z");
        (prisma as any).billingNotificationLog = { findFirst: jest.fn().mockResolvedValue(null) };
        (prisma as any).billingEvent.findMany = jest.fn(async () =>
          billingEventService.emit.mock.calls.map(([, type, payload]) => ({
            type,
            payload,
            createdAt: savedAt,
          })),
        );
        (prisma as any).tenantSubscription.findUnique.mockResolvedValue(cardPayer);
        billingServiceMock.pushResolvedPriceToStripe.mockResolvedValue(nextCycle);
      });

      it("A4.1 a next-cycle change on a card payer, 99 -> 129: one notice with Stripe's figures and the period end", async () => {
        const res = await service.updateTenantPriceOverride(
          TENANT_ID,
          { monthly: 129 } as any,
          ADMIN_ID,
        );
        expect(notifyFeeChanged).toHaveBeenCalledTimes(1);
        expect(notifyFeeChanged).toHaveBeenCalledWith(TENANT_ID, {
          version: savedAt,
          now: null,
          due: 129,
          interval: "month",
          partMonth: false,
          charged: true,
          onDay: PERIOD_END,
          claimed: true,
        });
        expect((res as any).notice).toBe("sent");
        // the email goes after the audit row
        expect(auditLog.mock.invocationCallOrder[0]).toBeLessThan(
          notifyFeeChanged.mock.invocationCallOrder[0],
        );
      });

      it("A4.2 now_prorated that Stripe sent as create_prorations is prorated; asked but sent none is next cycle", async () => {
        billingServiceMock.pushResolvedPriceToStripe.mockResolvedValue({
          ...nextCycle,
          proration: "create_prorations",
        });
        await service.updateTenantPriceOverride(
          TENANT_ID,
          { monthly: 129, effective: "now_prorated" } as any,
          ADMIN_ID,
        );
        expect(notifyFeeChanged.mock.calls[0][1]).toMatchObject({ partMonth: true, now: 129 });

        notifyFeeChanged.mockClear();
        billingEventService.emit.mockClear();
        billingServiceMock.pushResolvedPriceToStripe.mockResolvedValue(nextCycle);
        await service.updateTenantPriceOverride(
          TENANT_ID,
          { monthly: 129, effective: "now_prorated" } as any,
          ADMIN_ID,
        );
        expect(notifyFeeChanged.mock.calls[0][1]).toMatchObject({
          partMonth: false,
          now: null,
          onDay: PERIOD_END,
        });
      });

      // #4828 MINOR 1: the interval is the row's billing interval, else its cycle (billingIntervalOf), never the raw column
      it.each([
        ["a yearly row with no stamped interval says year", "ANNUAL", "year"],
        ["a monthly row with no stamped interval says month", "MONTHLY", "month"],
      ])("A4.10 %s", async (_n, cycle, interval) => {
        (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
          ...cardPayer,
          billingInterval: null,
          cycle,
        });
        await service.updateTenantPriceOverride(TENANT_ID, { monthly: 129 } as any, ADMIN_ID);
        expect(notifyFeeChanged.mock.calls[0][1]).toMatchObject({ interval });
      });

      // #4828 MINOR 2: the email goes AFTER the tenant price lock is released (a business's own checkout click waits on it)
      it("A4.11 the lock is released before the fee-change email is sent", async () => {
        const withLock = (require("../common/db-locks") as any).withAdvisoryLock as jest.Mock;
        const order: string[] = [];
        withLock.mockImplementationOnce(async (_opts: unknown, fn: () => Promise<unknown>) => {
          order.push("lock:held");
          const value = await fn();
          order.push("lock:released");
          return { acquired: true, value };
        });
        notifyFeeChanged.mockImplementation(async () => {
          order.push("notify");
          return { status: "sent", recipients: 2 };
        });
        const res = await service.updateTenantPriceOverride(
          TENANT_ID,
          { monthly: 129 } as any,
          ADMIN_ID,
        );
        expect(order).toEqual(["lock:held", "lock:released", "notify"]);
        expect((res as any).notice).toBe("sent");
      });

      it("A4.3 no card subscription: no email, notice none", async () => {
        (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
          ...cardPayer,
          stripeSubId: null,
        });
        const res = await service.updateTenantPriceOverride(
          TENANT_ID,
          { monthly: 129 } as any,
          ADMIN_ID,
        );
        expect(notifyFeeChanged).not.toHaveBeenCalled();
        expect((res as any).notice).toBe("none");
      });

      it("A4.4 notify false: no email, notice none", async () => {
        const res = await service.updateTenantPriceOverride(
          TENANT_ID,
          { monthly: 129, notify: false } as any,
          ADMIN_ID,
        );
        expect(notifyFeeChanged).not.toHaveBeenCalled();
        expect((res as any).notice).toBe("none");
      });

      it("A4.5 the email's figure equals the audit row's sync.newAmount", async () => {
        await service.updateTenantPriceOverride(TENANT_ID, { monthly: 129 } as any, ADMIN_ID);
        const sync = auditLog.mock.calls[0][0].meta.sync;
        const sent = notifyFeeChanged.mock.calls[0][1];
        expect(sent.due).toBe(sync.newAmount);
      });

      it.each([
        ["throws", () => Promise.reject(new Error("smtp down"))],
        ["returns failed", () => Promise.resolve({ status: "failed", recipients: 0 })],
      ])(
        "A4.7 the notice %s: the override still returns its pricing, notice failed, audit written",
        async (_label, impl) => {
          notifyFeeChanged.mockImplementation(impl);
          const res = await service.updateTenantPriceOverride(
            TENANT_ID,
            { monthly: 129 } as any,
            ADMIN_ID,
          );
          expect(res).toMatchObject({ monthly: 80, sync: nextCycle, notice: "failed" });
          expect(auditLog).toHaveBeenCalledTimes(1);
        },
      );

      it.each([
        ["unchanged", { ...nextCycle, oldAmount: 129, unchanged: true }],
        ["the same amount", { ...nextCycle, newAmount: 99 }],
        [
          "not synced (no active Stripe subscription)",
          { synced: false, reason: "no_active_stripe_subscription" },
        ],
      ])("A4.8 a push that is %s: no email, notice none", async (_label, push) => {
        billingServiceMock.pushResolvedPriceToStripe.mockResolvedValue(push);
        const res = await service.updateTenantPriceOverride(
          TENANT_ID,
          { monthly: 129 } as any,
          ADMIN_ID,
        );
        expect(notifyFeeChanged).not.toHaveBeenCalled();
        expect((res as any).notice).toBe("none");
      });
    });
  });

  describe("updatePlanPrices — SA-733 D8 takes the same per-tenant price lock", () => {
    it("each fan-out sync runs inside the tenant's price lock, so it cannot overwrite an uncommitted override", async () => {
      const withLock = (require("../common/db-locks") as any).withAdvisoryLock as jest.Mock;
      withLock.mockClear();
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [{ id: "def-1", planKey: "GROWTH", monthlyPrice: 150, isCustom: false }],
      } as any);
      (prisma as any).planDefinition = {
        update: jest.fn().mockResolvedValue({ monthlyPrice: 150, annualPrice: 1500 }),
      };
      (prisma as any).tenantSubscription.findMany.mockResolvedValue([
        { tenantId: "tenant-a", planKey: "GROWTH", tenant: { plan: "GROWTH" } },
        { tenantId: "tenant-b", planKey: "GROWTH", tenant: { plan: "GROWTH" } },
      ]);
      let inLock = false;
      withLock.mockImplementation(async (_o: unknown, fn: () => Promise<unknown>) => {
        inLock = true;
        try {
          return { acquired: true, value: await fn() };
        } finally {
          inLock = false;
        }
      });
      const seen: boolean[] = [];
      billingServiceMock.syncStripeSubscriptionPrice.mockImplementation(async () => {
        seen.push(inLock);
        return { synced: true };
      });

      await service.updatePlanPrices(
        "GROWTH",
        { monthly: 150, expectedAffected: 2 } as any,
        ADMIN_ID,
      );

      expect(withLock.mock.calls.map((c) => c[0].key)).toEqual(["tenant-a", "tenant-b"]);
      expect(seen).toEqual([true, true]);
    });
  });

  describe("updatePlanPrices - N3: a pushed downgrade price is never reverted by the fan-out", () => {
    const setup = () => {
      const withLock = (require("../common/db-locks") as any).withAdvisoryLock as jest.Mock;
      withLock.mockClear();
      withLock.mockImplementation(async (_o: unknown, fn: () => Promise<unknown>) => ({
        acquired: true,
        value: await fn(),
      }));
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [{ id: "def-1", planKey: "GROWTH", monthlyPrice: 150, isCustom: false }],
      } as any);
      (prisma as any).planDefinition = {
        update: jest.fn().mockResolvedValue({ monthlyPrice: 150, annualPrice: 1500 }),
      };
      billingServiceMock.syncStripeSubscriptionPrice.mockReset();
      billingServiceMock.syncStripeSubscriptionPrice.mockResolvedValue({ synced: true });
    };

    it("skips (and logs) a tenant whose downgrade is scheduled: the pre-renewal push already moved Stripe to the target price", async () => {
      setup();
      const warn = jest.spyOn((service as any).logger, "log").mockImplementation(() => undefined);
      (prisma as any).tenantSubscription.findMany.mockResolvedValue([
        {
          tenantId: "tenant-a",
          planKey: "GROWTH",
          downgradeToPlanKey: null,
          tenant: { plan: "GROWTH" },
        },
        {
          tenantId: "tenant-b",
          planKey: "GROWTH",
          downgradeToPlanKey: "STARTER",
          tenant: { plan: "GROWTH" },
        },
      ]);

      // The decision is made under each tenant's lock, from a FRESH read of the row.
      (prisma as any).tenantSubscription.findUnique.mockImplementation(async ({ where }: any) => ({
        downgradeToPlanKey: where.tenantId === "tenant-b" ? "STARTER" : null,
      }));

      const out = await service.updatePlanPrices(
        "GROWTH",
        { monthly: 150, expectedAffected: 1 } as any,
        ADMIN_ID,
      );

      expect(billingServiceMock.syncStripeSubscriptionPrice.mock.calls.map((c) => c[0])).toEqual([
        "tenant-a",
      ]);
      expect(out).toMatchObject({ updated: 1, synced: 1, failed: 0, skippedDowngrade: 1 });
      expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).toContain("tenant-b");
      warn.mockRestore();
    });

    it("a downgrade armed AFTER the scan but before the tenant's lock is caught by the re-read under the lock", async () => {
      setup();
      (prisma as any).tenantSubscription.findMany.mockResolvedValue([
        {
          tenantId: "tenant-a",
          planKey: "GROWTH",
          downgradeToPlanKey: null,
          tenant: { plan: "GROWTH" },
        },
      ]);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        downgradeToPlanKey: "STARTER",
      });

      const out = await service.updatePlanPrices(
        "GROWTH",
        { monthly: 150, expectedAffected: 1 } as any,
        ADMIN_ID,
      );

      expect(billingServiceMock.syncStripeSubscriptionPrice).not.toHaveBeenCalled();
      // A tenant skipped under its lock is not "updated" (review nit 2).
      expect(out).toMatchObject({ updated: 0, synced: 0, failed: 0, skippedDowngrade: 1 });
      (prisma as any).tenantSubscription.findUnique.mockReset();
    });

    // Review: a tenant with a downgrade scheduled but NOT yet pushed must still get the catalog edit, or a
    // downgrade cancelled later leaves Stripe on the pre-update price.
    describe("a scheduled downgrade that is not yet pushed", () => {
      const NEW_CENTS = 29900;
      const scheduledRow = {
        planKey: "GROWTH",
        planVersionId: "v-9",
        stripeSubId: "sub_1",
        priceOverrideMonthly: null,
        priceOverrideAnnual: null,
        downgradeToPlanKey: "STARTER" as string | null,
      };
      const arrange = (stripeCents: number) => {
        setup();
        const stripe = fakeStripeSubscription([
          {
            id: "si_base",
            quantity: 1,
            price: {
              unit_amount: stripeCents,
              currency: "usd",
              recurring: { interval: "month" },
              product: "prod_growth",
            },
          },
        ]);
        const row = { ...scheduledRow };
        (prisma as any).tenantSubscription.findMany.mockResolvedValue([
          {
            tenantId: "tenant-b",
            planKey: "GROWTH",
            downgradeToPlanKey: "STARTER",
            tenant: { plan: "GROWTH" },
          },
        ]);
        (prisma as any).tenantSubscription.findUnique.mockImplementation(async () => ({ ...row }));
        (prisma as any).tenantAddon.findMany.mockResolvedValue([]);
        const scheduled = new ScheduledPriceChangeService(
          prisma as any,
          stripe as any,
          {
            // the catalog edit has landed: GROWTH is now 299 (it was 249); STARTER is 59
            getVersionForTenant: jest.fn().mockResolvedValue({
              id: "v-9",
              definitions: [
                { planKey: "GROWTH", name: "Growth", monthlyPrice: 299, annualPrice: null },
                { planKey: "STARTER", name: "Starter", monthlyPrice: 59, annualPrice: null },
              ],
              addonSkus: [],
            }),
            getPublishedVersion: jest.fn().mockResolvedValue(null),
          } as any,
        );
        (service as any).scheduledPrice = scheduled;
        // The real sync pushes the resolved catalog price onto the Stripe item; model exactly that.
        billingServiceMock.syncStripeSubscriptionPrice.mockImplementation(async () => {
          await stripe.updateSubscription(
            "sub_1",
            {
              items: [
                {
                  id: "si_base",
                  price_data: {
                    currency: "usd",
                    unit_amount: NEW_CENTS,
                    recurring: { interval: "month" },
                    product: "prod_growth",
                  },
                },
              ],
              proration_behavior: "none",
            },
            { idempotencyKey: `fanout-${stripe.updateSubscription.mock.calls.length}` },
          );
          return { synced: true };
        });
        return { stripe, row, scheduled };
      };

      it("is synced (Stripe moves to the NEW price), and when the downgrade is then CANCELLED Stripe stays on the new price", async () => {
        const { stripe, row, scheduled } = arrange(24900); // the OLD price: the early push has not happened

        const out = await service.updatePlanPrices(
          "GROWTH",
          { monthly: 299, expectedAffected: 1 } as any,
          ADMIN_ID,
        );

        expect(billingServiceMock.syncStripeSubscriptionPrice).toHaveBeenCalledWith("tenant-b");
        expect(out).toMatchObject({ updated: 1, synced: 1, skippedDowngrade: 0 });
        expect(stripe.amountOf("si_base")).toBe(NEW_CENTS);

        // The tenant now keeps its plan: the cancel path's restore finds nothing of ours to undo.
        row.downgradeToPlanKey = null;
        await scheduled.restoreAfterScheduleCleared("tenant-b", "STARTER");
        expect(stripe.amountOf("si_base")).toBe(NEW_CENTS); // ends on the NEW price, not the pre-update one
      });

      it("whose lower price is ALREADY pushed to Stripe is still skipped (the fan-out must not revert it)", async () => {
        const { stripe } = arrange(5900); // the pre-renewal push put the downgrade target's price here

        const out = await service.updatePlanPrices(
          "GROWTH",
          { monthly: 299, expectedAffected: 0 } as any,
          ADMIN_ID,
        );

        expect(billingServiceMock.syncStripeSubscriptionPrice).not.toHaveBeenCalled();
        expect(out).toMatchObject({ updated: 0, synced: 0, skippedDowngrade: 1 });
        expect(stripe.amountOf("si_base")).toBe(5900);
      });

      it("an unreadable Stripe leaves it alone (never revert blind)", async () => {
        const { stripe } = arrange(24900);
        stripe.getSubscription.mockRejectedValue(new Error("stripe down"));
        const out = await service.updatePlanPrices(
          "GROWTH",
          { monthly: 299, expectedAffected: 0 } as any,
          ADMIN_ID,
        );
        expect(billingServiceMock.syncStripeSubscriptionPrice).not.toHaveBeenCalled();
        expect(out.skippedDowngrade).toBe(1);
      });
    });
  });

  it("logs IMPERSONATION_STARTED — the controller's audit-logged claim is now true", async () => {
    prisma.tenant.findUnique.mockResolvedValue({
      id: TENANT_ID,
      slug: "acme",
      class: "PRODUCTION",
    } as any);
    prisma.user.findFirst.mockResolvedValue({
      id: "admin-9",
      username: "acmeadmin",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      isAdmin: true,
      canActAsDriver: true,
    } as any);

    const res = await service.impersonate(TENANT_ID, ADMIN_ID);

    expect(res.accessToken).toBe("signed.jwt");
    expect(auditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        userId: ADMIN_ID,
        action: "IMPERSONATION_STARTED",
        entityType: "tenant",
        entityId: TENANT_ID,
        meta: expect.objectContaining({ impersonatedUserId: "admin-9" }),
      }),
    );
  });

  it("enriches audit rows with actionLabel + resolved actor/tenant, and leaves legacy rows raw", async () => {
    (prisma as any).auditLog.findMany.mockResolvedValue([
      {
        id: "log-1",
        tenantId: TENANT_ID,
        userId: "super-1",
        action: "TENANT_SUSPENDED",
        entityType: "tenant",
        entityId: TENANT_ID,
        ip: null,
        meta: {},
        createdAt: new Date(),
      },
      {
        id: "log-2",
        tenantId: null,
        userId: null,
        action: "PATCH /platform-admin/tenants/x/status",
        entityType: "platform-admin",
        entityId: "tenants",
        ip: null,
        meta: null,
        createdAt: new Date(),
      },
    ]);
    (prisma as any).auditLog.count.mockResolvedValue(2);
    prisma.user.findMany.mockResolvedValue([
      { id: "super-1", username: "aaron", email: "aaron@rf.co", role: "SUPER_ADMIN" },
    ] as any);
    prisma.tenant.findMany.mockResolvedValue([
      { id: TENANT_ID, slug: "acme", name: "Acme Corp" },
    ] as any);

    const res = await service.getAuditLogs({}, 1, 50);

    expect(res.data[0]).toEqual(
      expect.objectContaining({
        actionLabel: "Tenant suspended",
        actor: { id: "super-1", username: "aaron", email: "aaron@rf.co", isPlatform: true },
        tenant: { id: TENANT_ID, slug: "acme", name: "Acme Corp" },
      }),
    );
    // Legacy interceptor row: unknown action → no friendly label, no resolvable actor/tenant.
    expect(res.data[1].actionLabel).toBeNull();
    expect(res.data[1].actor).toBeNull();
    expect(res.data[1].tenant).toBeNull();
  });

  it("R-636 follow-up: a row with no userId names its actor from impersonatedBy (a platform admin acting directly)", async () => {
    (prisma as any).auditLog.findMany.mockResolvedValue([
      {
        id: "log-3",
        tenantId: TENANT_ID,
        userId: null,
        impersonatedBy: "super-1",
        action: "user.status-changed",
        entityType: "User",
        entityId: "u-9",
        ip: null,
        meta: {},
        createdAt: new Date(),
      },
      {
        id: "log-4",
        tenantId: null,
        userId: "super-1",
        impersonatedBy: null,
        action: "PATCH /platform-admin/tenants/x/status",
        entityType: "platform-admin",
        entityId: "tenants",
        ip: null,
        meta: null,
        createdAt: new Date(),
      },
    ]);
    (prisma as any).auditLog.count.mockResolvedValue(2);
    prisma.user.findMany.mockResolvedValue([
      { id: "super-1", username: "aaron", email: "aaron@rf.co", role: "SUPER_ADMIN" },
    ] as any);
    prisma.tenant.findMany.mockResolvedValue([
      { id: TENANT_ID, slug: "acme", name: "Acme Corp" },
    ] as any);

    const res = await service.getAuditLogs({}, 1, 50);

    const platformActor = {
      id: "super-1",
      username: "aaron",
      email: "aaron@rf.co",
      isPlatform: true,
    };
    expect(res.data[0].actor).toEqual(platformActor);
    // the backoffice row (no tenant) written by the interceptor still names the admin by userId
    expect(res.data[1].actor).toEqual(platformActor);
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["super-1"] } } }),
    );
  });

  it("R-640: on an impersonation row (both ids set) the actor is userId, never impersonatedBy", async () => {
    (prisma as any).auditLog.findMany.mockResolvedValue([
      {
        id: "log-5",
        tenantId: TENANT_ID,
        userId: "user-1",
        impersonatedBy: "super-1",
        action: "order.updated",
        entityType: "Order",
        entityId: "o-1",
        ip: null,
        meta: {},
        createdAt: new Date(),
      },
    ]);
    (prisma as any).auditLog.count.mockResolvedValue(1);
    prisma.user.findMany.mockResolvedValue([
      { id: "user-1", username: "maria", email: "maria@acme.test", role: "ADMIN" },
      { id: "super-1", username: "aaron", email: "aaron@rf.co", role: "SUPER_ADMIN" },
    ] as any);
    prisma.tenant.findMany.mockResolvedValue([
      { id: TENANT_ID, slug: "acme", name: "Acme Corp" },
    ] as any);

    const res = await service.getAuditLogs({}, 1, 50);

    // wrong value (impersonatedBy ?? userId): the platform admin, aaron
    expect(res.data[0].actor).toEqual({
      id: "user-1",
      username: "maria",
      email: "maria@acme.test",
      isPlatform: false,
    });
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ["user-1"] } } }),
    );
  });

  it("R-636 follow-up: the userId filter also matches a row whose userId is null and whose impersonatedBy is that user", async () => {
    (prisma as any).auditLog.findMany.mockResolvedValue([]);
    (prisma as any).auditLog.count.mockResolvedValue(0);
    prisma.user.findMany.mockResolvedValue([] as any);
    prisma.tenant.findMany.mockResolvedValue([] as any);

    await service.getAuditLogs({ userId: "super-1" }, 1, 50);

    const where = {
      NOT: { action: PICKUP_CLAIM_ACTION },
      OR: [{ userId: "super-1" }, { userId: null, impersonatedBy: "super-1" }],
    };
    expect((prisma as any).auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where }),
    );
    expect((prisma as any).auditLog.count).toHaveBeenCalledWith({ where });
  });

  it("exposes known action facets for the filter dropdown", () => {
    const facets = service.getAuditLogFacets();
    expect(facets.actions.find((a) => a.code === "IMPERSONATION_STARTED")?.label).toBe(
      "Impersonation started",
    );
    expect(facets.actions.find((a) => a.code === "TENANT_PLAN_CHANGED")?.label).toBe(
      "Plan changed",
    );
  });

  // WP3b (lite-L2, R8.2): moving a tenant OFF LITE must invalidate its cached entitlements —
  // otherwise a stale LITE-scoped resolve() would keep gating (or under-gating) the tenant after
  // the plan write commits. LITE (rank 0) → STARTER (rank 1) is a ranked UPGRADE, so it takes
  // updatePlan()'s existing instant-apply branch — same branch already covered by the
  // ADMIN-UPDATEPLAN-1 suite above, which already calls entitlementsService.invalidate(id)
  // unconditionally on every instant apply; this confirms that holds starting from LITE too.
  describe("updatePlan — R8.2 leaving LITE invalidates entitlements", () => {
    const periodStart = new Date("2026-09-01T00:00:00Z");
    const periodEnd = new Date("2026-10-01T00:00:00Z");

    it("REG-R8.2 updatePlan(liteTenant, {plan: STARTER}) calls entitlementsService.invalidate(id)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme-lite",
        plan: "LITE",
        status: "ACTIVE",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme-lite",
        plan: "STARTER",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "LITE", monthlyPrice: 0 },
          { planKey: "STARTER", monthlyPrice: 99 },
        ],
      });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        planKey: "LITE",
        basePriceSnapshot: 0,
        priceOverrideMonthly: null,
        discount: null,
        cycle: "MONTHLY",
        periodStart,
        periodEnd,
      });

      await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);

      expect(entitlementsService.invalidate).toHaveBeenCalledWith(TENANT_ID);
    });
  });

  describe("getStats enrichment", () => {
    // Phase 0 T9: getStats() no longer re-derives MRR from the catalog price — it reads
    // MrrService.computeOverview() as the one MRR engine (already class-scoped to
    // PRODUCTION, see mrr.service.spec.ts). `estMrrUsd` stays as an alias of `mrr` until
    // Phase 0 T12 updates the dashboard to read the new fields directly.
    it("sources MRR from MrrService, not the legacy estimator", async () => {
      prisma.tenant.findMany.mockImplementation((args: any) => {
        if (args?.where?.status?.not === "CANCELLED") {
          return Promise.resolve([
            { status: "ACTIVE", plan: "STARTER", subscription: { planKey: "STARTER" } },
            { status: "ACTIVE", plan: "TEAM", subscription: null },
            // TRIAL: counted in planBreakdown, excluded from MRR.
            { status: "TRIAL", plan: "STARTER", subscription: null },
          ]);
        }
        return Promise.resolve([]);
      });
      mrrService.computeOverview.mockResolvedValue({
        mrr: 748,
        baseMrr: 748,
        addonMrr: 0,
        discountTotal: 0,
        payingTenants: 2,
        trialTenants: 1,
        readOnlyTenants: 0,
        byPlan: [],
        ledgerMrr: 748,
        momDelta: 0,
      });

      const stats = await service.getStats();

      expect(stats.mrr).toBe(748);
      expect(stats.ledgerMrr).toBe(748);
      // R28: getStats() no longer returns estMrrUsd at all — the dashboard reads mrr/ledgerMrr.
      expect(stats).not.toHaveProperty("estMrrUsd");
      expect(mrrService.computeOverview).toHaveBeenCalled();
      expect(stats.planBreakdown).toEqual({ STARTER: 2, GROWTH: 1 });
    });

    // UX guide B11: the dashboard's tenant lists named a plan from the legacy `plan` enum (BUSINESS) while the
    // donut and tenants list name the resolved planKey (SCALE) for the same business.
    it("recentTenants, trialsExpiringSoon and atRiskTenants carry the resolved planKey beside the legacy plan", async () => {
      const legacy = { plan: "BUSINESS", subscription: { planKey: "SCALE" } };
      prisma.tenant.findMany.mockImplementation((args: any) => {
        if (args?.take === 5)
          return Promise.resolve([{ id: "t1", slug: "a", name: "A", status: "ACTIVE", ...legacy }]);
        if (args?.where?.trialEndsAt?.lte)
          return Promise.resolve([
            {
              id: "t2",
              slug: "b",
              name: "B",
              trialEndsAt: new Date(),
              _count: { users: 1 },
              ...legacy,
            },
          ]);
        if (args?.where?.OR)
          return Promise.resolve([
            { id: "t3", slug: "c", name: "C", status: "SUSPENDED", trialEndsAt: null, ...legacy },
          ]);
        return Promise.resolve([]);
      });

      const stats: any = await service.getStats();

      expect(stats.recentTenants[0].planKey).toBe("SCALE");
      expect(stats.recentTenants[0].plan).toBe("BUSINESS");
      expect(stats.trialsExpiringSoon[0].planKey).toBe("SCALE");
      expect(stats.atRiskTenants[0].planKey).toBe("SCALE");
      // the nested subscription row is an internal join, not part of the response
      expect(stats.recentTenants[0]).not.toHaveProperty("subscription");
    });

    it("a tenant with no subscription row resolves its planKey from the legacy enum", async () => {
      prisma.tenant.findMany.mockImplementation((args: any) =>
        Promise.resolve(
          args?.take === 5
            ? [
                {
                  id: "t1",
                  slug: "a",
                  name: "A",
                  status: "ACTIVE",
                  plan: "STARTER",
                  subscription: null,
                },
              ]
            : [],
        ),
      );
      const stats: any = await service.getStats();
      expect(stats.recentTenants[0].planKey).toBe("STARTER");
    });

    it("scopes every tenant-count query in getStats() by class: PRODUCTION and deletedAt: null", async () => {
      prisma.tenant.findMany.mockResolvedValue([]);

      await service.getStats();

      // tenant.count is called for total/active/trial/suspended/newThisMonth — every call
      // except the (tenantless) SUPER_ADMIN user count must carry class: "PRODUCTION" AND
      // deletedAt: null (B543 — a soft-deleted PRODUCTION tenant was
      // still counted into these five totals; every sibling tenant query in this file
      // already excludes deletedAt, these five didn't).
      for (const call of (prisma.tenant.count as jest.Mock).mock.calls) {
        expect(call[0].where.class).toBe("PRODUCTION");
        expect(call[0].where.deletedAt).toBeNull();
      }
      const planScanCall = (prisma.tenant.findMany as jest.Mock).mock.calls.find(
        (c: any[]) => c[0]?.where?.status?.not === "CANCELLED",
      );
      expect(planScanCall[0].where.class).toBe("PRODUCTION");
    });

    // B536: the dashboard's "Total Users" KPI counted every User row — staff AND every
    // buyer-portal CUSTOMER login, including soft-deleted ones — which produced an
    // implausible total (2138 across 26 tenants) with no stated definition. The card
    // must count staff only, mirroring users.service.ts findAll()'s
    // `role: { not: UserRole.CUSTOMER }` predicate so the KPI agrees with the admin
    // Users list, plus `deletedAt: null` (every sibling query in this file already
    // excludes soft-deleted rows). The tenant-scoped user.count call is distinguished
    // from the tenantless SUPER_ADMIN count by its `tenant` relation filter.
    it("B536: totalUsers excludes CUSTOMER role and soft-deleted users", async () => {
      prisma.tenant.findMany.mockResolvedValue([]);

      await service.getStats();

      const totalUsersCall = (prisma.user.count as jest.Mock).mock.calls.find(
        (c: any[]) => c[0]?.where?.tenant?.class === "PRODUCTION",
      );
      expect(totalUsersCall).toBeDefined();
      expect(totalUsersCall[0].where.role).toEqual({ not: UserRole.CUSTOMER });
      expect(totalUsersCall[0].where.deletedAt).toBeNull();
      // Existing predicate (tenant-scoped, PRODUCTION-class only) must survive the fix.
      expect(totalUsersCall[0].where.tenantId).toEqual({ not: null });
      expect(totalUsersCall[0].where.tenant).toEqual({ class: "PRODUCTION" });
    });

    it("attaches userCount to trials and a human riskReason to at-risk tenants", async () => {
      prisma.tenant.findMany.mockImplementation((args: any) => {
        if (args?.where?.status === "TRIAL") {
          return Promise.resolve([
            {
              id: "t-trial",
              slug: "trial",
              name: "Trial Co",
              plan: "STARTER",
              trialEndsAt: new Date(),
              createdAt: new Date(),
              _count: { users: 4 },
            },
          ]);
        }
        if (args?.where?.OR) {
          return Promise.resolve([
            {
              id: "t-susp",
              slug: "susp",
              name: "Susp Co",
              status: "SUSPENDED",
              plan: "STARTER",
              trialEndsAt: null,
            },
          ]);
        }
        return Promise.resolve([]);
      });

      const stats = await service.getStats();
      expect(stats.trialsExpiringSoon[0].userCount).toBe(4);
      expect(stats.atRiskTenants[0].riskReason).toBe("Suspended");
    });
  });

  // W3 / M1: the weekly funnel on the admin dashboard. The prisma mock below APPLIES each query's
  // `where` to a small data set that holds test, demo and deleted tenants next to real ones, so a
  // count that forgot to leave them out would show the wrong number, not just a wrong call.
  describe("getStats weekly funnel (W3 M1)", () => {
    const iso = (d: string) => new Date(`${d}T10:00:00.000Z`);
    // Wed 2026-10-28. The current week starts Mon 2026-10-26; eight weeks start Mon 2026-09-07.
    const NOW = iso("2026-10-28");

    const tenants = [
      { id: "p1", class: "PRODUCTION", deletedAt: null, createdAt: iso("2026-10-27") },
      { id: "p2", class: "PRODUCTION", deletedAt: null, createdAt: iso("2026-10-28") },
      { id: "p3", class: "PRODUCTION", deletedAt: null, createdAt: iso("2026-10-14") },
      { id: "old", class: "PRODUCTION", deletedAt: null, createdAt: iso("2026-08-01") },
      // signed up before the window and places its FIRST order inside it: not part of the sign-up cohort
      { id: "late", class: "PRODUCTION", deletedAt: null, createdAt: iso("2026-08-15") },
      { id: "qa", class: "TEST", deletedAt: null, createdAt: iso("2026-10-27") },
      { id: "demo", class: "DEMO", deletedAt: null, createdAt: iso("2026-10-27") },
      { id: "internal", class: "INTERNAL", deletedAt: null, createdAt: iso("2026-10-27") },
      {
        id: "gone",
        class: "PRODUCTION",
        deletedAt: iso("2026-10-29"),
        createdAt: iso("2026-10-27"),
      },
    ];
    const activations = [
      {
        action: "user.activate",
        tenantId: "p1",
        createdAt: iso("2026-10-27"),
        meta: { reason: "email_verify" },
      },
      {
        action: "user.activate",
        tenantId: "p3",
        createdAt: iso("2026-10-15"),
        meta: { reason: "email_verify" },
      },
      // an admin re-activating a user is not a verified sign-up
      {
        action: "user.activate",
        tenantId: "p2",
        createdAt: iso("2026-10-27"),
        meta: { reason: "admin_reactivate" },
      },
      {
        action: "user.activate",
        tenantId: "qa",
        createdAt: iso("2026-10-27"),
        meta: { reason: "email_verify" },
      },
      {
        action: "user.activate",
        tenantId: "demo",
        createdAt: iso("2026-10-27"),
        meta: { reason: "email_verify" },
      },
      // some other audit row that happens to carry the same reason is not an activation
      {
        action: "user.login",
        tenantId: "p2",
        createdAt: iso("2026-10-27"),
        meta: { reason: "email_verify" },
      },
      {
        action: "user.activate",
        tenantId: "gone",
        createdAt: iso("2026-10-27"),
        meta: { reason: "email_verify" },
      },
    ];
    // Every order and route row; the first per tenant is what counts, and only inside the eight weeks.
    const orders = [
      { tenantId: "p1", createdAt: iso("2026-10-28") },
      { tenantId: "p1", createdAt: iso("2026-10-27") }, // p1's FIRST order is this one
      { tenantId: "p3", createdAt: iso("2026-10-20") },
      { tenantId: "p3", createdAt: iso("2026-10-28") }, // a later order is not a first order
      { tenantId: "old", createdAt: iso("2026-08-02") }, // first order before the window
      { tenantId: "old", createdAt: iso("2026-10-27") }, // ...so this later one must not count
      { tenantId: "late", createdAt: iso("2026-10-27") }, // first order in the window, but not a window sign-up
      { tenantId: "qa", createdAt: iso("2026-10-27") },
      { tenantId: "demo", createdAt: iso("2026-10-27") },
      { tenantId: "internal", createdAt: iso("2026-10-27") },
      { tenantId: "gone", createdAt: iso("2026-10-27") },
    ];
    const routes = [
      { tenantId: "p3", createdAt: iso("2026-10-21") },
      { tenantId: "late", createdAt: iso("2026-10-22") },
      { tenantId: "qa", createdAt: iso("2026-10-21") },
      { tenantId: "gone", createdAt: iso("2026-10-21") },
    ];
    const invoices = [
      { tenantId: "p1", sentAt: iso("2026-10-28"), legacyDocumentId: null },
      { tenantId: "p1", sentAt: iso("2026-10-27"), legacyDocumentId: null }, // p1's FIRST send is this one
      { tenantId: "p2", sentAt: null, legacyDocumentId: null }, // a draft is not sent
      { tenantId: "p3", sentAt: iso("2026-10-21"), legacyDocumentId: null },
      { tenantId: "late", sentAt: iso("2026-10-27"), legacyDocumentId: null }, // not a window sign-up
      { tenantId: "qa", sentAt: iso("2026-10-27"), legacyDocumentId: null },
      { tenantId: "gone", sentAt: iso("2026-10-27"), legacyDocumentId: null },
      { tenantId: "p2", sentAt: iso("2026-10-28"), legacyDocumentId: "CSV:acme-open-1" }, // IF-3c: imported history is not activity
    ];
    const sent = { sentAt: iso("2026-10-21"), orderId: null };
    const fromOrder = { sentAt: null, orderId: "o1" };
    const imported = { sentAt: null, orderId: null };
    const paid = { status: "PAID", method: "CASH" };
    const payments = [
      { tenantId: "p1", ...paid, invoice: sent, createdAt: iso("2026-10-29") },
      { tenantId: "p1", ...paid, invoice: sent, createdAt: iso("2026-10-28") }, // p1's FIRST
      { tenantId: "p1", ...paid, invoice: imported, createdAt: iso("2026-10-14") }, // history
      { tenantId: "p3", ...paid, invoice: fromOrder, createdAt: iso("2026-10-22") }, // at the counter
      {
        tenantId: "p3",
        status: "VOID",
        method: "CASH",
        invoice: sent,
        createdAt: iso("2026-10-14"),
      },
      {
        tenantId: "p3",
        status: "PENDING",
        method: "CHECK",
        invoice: sent,
        createdAt: iso("2026-10-14"),
      },
      {
        tenantId: "p2",
        status: "PAID",
        method: "CREDIT_NOTE",
        invoice: sent,
        createdAt: iso("2026-10-27"),
      },
      { tenantId: "late", ...paid, invoice: sent, createdAt: iso("2026-10-27") },
      { tenantId: "qa", ...paid, invoice: sent, createdAt: iso("2026-10-27") },
    ];
    const bookings = [
      { createdAt: iso("2026-10-27") },
      { createdAt: iso("2026-10-27") },
      { createdAt: iso("2026-10-14") },
      { createdAt: iso("2026-08-01") },
    ];

    const tenantOf = (id: string | null) => tenants.find((t) => t.id === id);

    function matches(row: any, where: any = {}): boolean {
      return Object.entries(where).every(([key, cond]: [string, any]) => {
        if (key === "tenant") return matches(tenantOf(row.tenantId) ?? {}, cond);
        if (key === "invoice") return cond.OR.some((c: any) => matches(row.invoice, c));
        const value = key === "meta" ? row.meta : row[key];
        if (cond === null) return value === null;
        if (cond instanceof Date) return +value === +cond;
        if (typeof cond === "object" && cond !== null) {
          if ("path" in cond)
            return cond.path.reduce((v: any, k: string) => v?.[k], value) === cond.equals;
          if ("in" in cond) return cond.in.includes(value);
          if ("not" in cond) return cond.not === null ? value !== null : value !== cond.not;
          if ("gte" in cond && !(value >= cond.gte)) return false;
          if ("lt" in cond && !(value < cond.lt)) return false;
          return true;
        }
        return value === cond;
      });
    }

    function groupFirst(rows: any[]) {
      return jest.fn(async (args: any) => {
        const field = Object.keys(args._min)[0];
        const firsts = new Map<string, Date>();
        for (const row of rows.filter((r) => matches(r, args.where))) {
          const seen = firsts.get(row.tenantId);
          if (!seen || row[field] < seen) firsts.set(row.tenantId, row[field]);
        }
        const gte = args.having?.createdAt?._min?.gte as Date | undefined;
        return [...firsts]
          .filter(([, first]) => !gte || first >= gte)
          .map(([tenantId, first]) => ({ tenantId, _min: { [field]: first } }));
      });
    }

    beforeEach(() => {
      jest.useFakeTimers({
        now: NOW,
        doNotFake: [
          "hrtime",
          "nextTick",
          "performance",
          "queueMicrotask",
          "requestAnimationFrame",
          "cancelAnimationFrame",
          "requestIdleCallback",
          "cancelIdleCallback",
          "setImmediate",
          "clearImmediate",
          "setInterval",
          "clearInterval",
          "setTimeout",
          "clearTimeout",
        ],
      });
      prisma.tenant.findMany.mockImplementation(async (args: any) =>
        tenants.filter((t) => matches(t, args?.where)),
      );
      (prisma.auditLog.findMany as jest.Mock).mockImplementation(async (args: any) =>
        activations.filter((a) => matches(a, args?.where)),
      );
      (prisma as any).order.groupBy = groupFirst(orders);
      (prisma as any).route.groupBy = groupFirst(routes);
      (prisma as any).invoice.groupBy = groupFirst(invoices);
      (prisma as any).invoicePayment.groupBy = groupFirst(payments);
      (prisma as any).demoBooking = {
        findMany: jest.fn(async (args: any) => bookings.filter((b) => matches(b, args?.where))),
      };
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it("M1: seven numbers by week, test, demo, internal and deleted tenants left out of every one", async () => {
      const stats: any = await service.getStats();

      expect(stats.weeklyFunnel?.weeks).toEqual([
        {
          weekStart: "2026-09-07",
          signups: 0,
          verified: 0,
          firstOrder: 0,
          firstRoute: 0,
          firstInvoiceSent: 0,
          firstPayment: 0,
          demoBookings: 0,
        },
        {
          weekStart: "2026-09-14",
          signups: 0,
          verified: 0,
          firstOrder: 0,
          firstRoute: 0,
          firstInvoiceSent: 0,
          firstPayment: 0,
          demoBookings: 0,
        },
        {
          weekStart: "2026-09-21",
          signups: 0,
          verified: 0,
          firstOrder: 0,
          firstRoute: 0,
          firstInvoiceSent: 0,
          firstPayment: 0,
          demoBookings: 0,
        },
        {
          weekStart: "2026-09-28",
          signups: 0,
          verified: 0,
          firstOrder: 0,
          firstRoute: 0,
          firstInvoiceSent: 0,
          firstPayment: 0,
          demoBookings: 0,
        },
        {
          weekStart: "2026-10-05",
          signups: 0,
          verified: 0,
          firstOrder: 0,
          firstRoute: 0,
          firstInvoiceSent: 0,
          firstPayment: 0,
          demoBookings: 0,
        },
        {
          weekStart: "2026-10-12",
          signups: 1,
          verified: 1,
          firstOrder: 0,
          firstRoute: 0,
          firstInvoiceSent: 0,
          firstPayment: 0,
          demoBookings: 1,
        },
        {
          weekStart: "2026-10-19",
          signups: 0,
          verified: 0,
          firstOrder: 1,
          firstRoute: 1,
          firstInvoiceSent: 1,
          firstPayment: 1,
          demoBookings: 0,
        },
        {
          weekStart: "2026-10-26",
          signups: 2,
          verified: 1,
          firstOrder: 1,
          firstRoute: 0,
          firstInvoiceSent: 1,
          firstPayment: 1,
          demoBookings: 2,
        },
      ]);
    });

    it("M1: the first-order, first-route, first-send and first-payment reads are bounded to the sign-up cohort, on every query", async () => {
      await service.getStats();
      const windowStart = new Date("2026-09-07T00:00:00.000Z"); // Monday of the first of eight weeks
      for (const groupBy of [
        (prisma as any).order.groupBy,
        (prisma as any).route.groupBy,
        (prisma as any).invoice.groupBy,
        (prisma as any).invoicePayment.groupBy,
      ]) {
        expect(groupBy).toHaveBeenCalledTimes(1);
        const args = groupBy.mock.calls[0][0];
        expect(args.where.tenant).toEqual({
          class: "PRODUCTION",
          deletedAt: null,
          createdAt: { gte: windowStart },
        });
      }
    });

    it("M1: a tenant that signed up before the window and orders for the first time inside it is not a first order", async () => {
      const stats: any = await service.getStats();
      const total = (key: string) =>
        stats.weeklyFunnel.weeks.reduce((n: number, w: any) => n + w[key], 0);
      // p1 and p3 only: "late" ordered and routed inside the window but signed up before it.
      expect(total("firstOrder")).toBe(2);
      expect(total("firstRoute")).toBe(1);
    });

    it("M1: each business counts once for its first send and first payment; a void, a held check, a credit note and imported history don't count", async () => {
      const stats: any = await service.getStats();
      const at = (key: string) =>
        Object.fromEntries(
          stats.weeklyFunnel.weeks
            .filter((w: any) => w[key] > 0)
            .map((w: any) => [w.weekStart, w[key]]),
        );
      expect(at("firstInvoiceSent")).toEqual({ "2026-10-19": 1, "2026-10-26": 1 });
      expect(at("firstPayment")).toEqual({ "2026-10-19": 1, "2026-10-26": 1 });
    });

    it("M1: the send and payment reads ask for a business id and one date, and nothing about a customer", async () => {
      const stats: any = await service.getStats();
      const reads: Array<[any, string]> = [
        [(prisma as any).invoice.groupBy, "sentAt"],
        [(prisma as any).invoicePayment.groupBy, "createdAt"],
      ];
      for (const [groupBy, field] of reads) {
        const args = groupBy.mock.calls[0][0];
        expect(args.by).toEqual(["tenantId"]);
        expect(args._min).toEqual({ [field]: true });
        expect(args).not.toHaveProperty("select");
        expect(args).not.toHaveProperty("include");
      }
      for (const { weekStart, ...numbers } of stats.weeklyFunnel.weeks) {
        expect(typeof weekStart).toBe("string");
        for (const n of Object.values(numbers)) expect(typeof n).toBe("number");
      }
    });

    it.each(["invoice", "invoicePayment"])("M1: the funnel writes nothing to %s", async (model) => {
      await service.getStats();
      for (const write of [
        "create",
        "createMany",
        "update",
        "updateMany",
        "upsert",
        "delete",
        "deleteMany",
      ]) {
        expect((prisma as any)[model][write]).not.toHaveBeenCalled();
      }
    });

    it("M1: the sixth number, answered, is not invented before W1 lands", async () => {
      const stats: any = await service.getStats();
      expect(stats.weeklyFunnel).toBeDefined();
      for (const week of stats.weeklyFunnel.weeks) {
        expect(week).not.toHaveProperty("answered");
      }
    });

    describe("when a funnel read fails", () => {
      const fail = () => jest.fn().mockRejectedValue(new Error("funnel read failed"));
      const reads: Array<[string, () => void]> = [
        ["orders", () => ((prisma as any).order.groupBy = fail())],
        ["routes", () => ((prisma as any).route.groupBy = fail())],
        ["invoice sends", () => ((prisma as any).invoice.groupBy = fail())],
        ["payments", () => ((prisma as any).invoicePayment.groupBy = fail())],
        ["demo bookings", () => ((prisma as any).demoBooking.findMany = fail())],
        [
          "activations",
          () => {
            (prisma.auditLog.findMany as jest.Mock).mockImplementation(async (args: any) => {
              if (args?.where?.action === "user.activate") throw new Error("funnel read failed");
              return [];
            });
          },
        ],
      ];

      it.each(reads)(
        "%s: the dashboard still loads and says the funnel is out",
        async (_n, breakIt) => {
          breakIt();
          const logged = jest.spyOn((service as any).logger, "error").mockImplementation(() => {});

          const stats: any = await service.getStats();

          expect(stats.weeklyFunnel).toEqual({ unavailable: true });
          expect(stats.tenants).toBeDefined();
          expect(stats.mrr).toBeDefined();
          expect(logged).toHaveBeenCalledTimes(1);
          expect(String(logged.mock.calls[0][0])).toContain("funnel read failed");
        },
      );
    });
  });

  describe("getTenant — estMrrUsd card (REG-743-N1)", () => {
    // N1/L-119: the card must price through MrrService.priceTenant() — the SAME function
    // computeOverview() sums — never the retired catalog-fallback estimator
    // (_monthlyPriceUsd/_catalogPriceByPlanKey, deleted). A DEMO tenant or a snapshot-less
    // ACTIVE tenant must show $0 here, matching what they contribute to the dashboard total,
    // never a nonzero catalog-price guess.
    it("REG-743-N1 prices the card through MrrService.priceTenant, never the catalog", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "GROWTH",
        subscription: { planKey: "GROWTH", basePriceSnapshot: null },
      } as any);
      mrrService.priceTenant.mockResolvedValue(249);

      const tenant = await service.getTenant(TENANT_ID);

      expect(mrrService.priceTenant).toHaveBeenCalledWith(TENANT_ID);
      expect(tenant.estMrrUsd).toBe(249);
      // The catalog-fallback path must be completely gone — nothing here should ever
      // consult the published catalog for a single tenant's card again.
      expect(planCatalogService.getPublishedVersion).not.toHaveBeenCalled();
    });

    // Review finding: this proves getTenant() RELAYS priceTenant()'s answer faithfully
    // (no re-derivation, no override) — it does NOT itself exercise the DEMO/class gate,
    // which lives entirely inside priceTenant() and is proven non-vacuously in
    // mrr.service.spec.ts's own REG-743-N1 case (real DEMO/deleted/missing fixtures).
    // getTenant() no longer reads tenant.class or tenant.subscription.basePriceSnapshot
    // at all, so a fixture "shaped like" a DEMO tenant here would prove nothing beyond
    // what the first REG-743-N1 case above already does.
    it("REG-743-N1 relays whatever priceTenant() returns, without re-deriving or overriding it (e.g. a DEMO tenant priced $0)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme-demo",
        status: "ACTIVE",
        plan: "GROWTH",
        subscription: { planKey: "GROWTH", basePriceSnapshot: null },
      } as any);
      mrrService.priceTenant.mockResolvedValue(0);

      const tenant = await service.getTenant(TENANT_ID);

      expect(tenant.estMrrUsd).toBe(0);
    });

    it("REG-743-N1 never falls back to the catalog even when priceTenant() answers $0", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme-pilot",
        status: "ACTIVE",
        plan: "SCALE",
        subscription: { planKey: "SCALE", basePriceSnapshot: null },
      } as any);
      mrrService.priceTenant.mockResolvedValue(0);
      // Even if the catalog WOULD price SCALE at something nonzero, the card must never
      // fall back to it — this spy having zero calls is itself part of the proof.
      planCatalogService.getPublishedVersion.mockResolvedValue({
        definitions: [{ planKey: "SCALE", monthlyPrice: 499 }],
      });

      const tenant = await service.getTenant(TENANT_ID);

      expect(tenant.estMrrUsd).toBe(0);
      expect(planCatalogService.getPublishedVersion).not.toHaveBeenCalled();
    });
  });

  describe("getTenant — readiness product count (SA-3)", () => {
    it("SA-3 T9 reads the product count for THIS tenant only, via the existing _count select", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "GROWTH",
        subscription: { planKey: "GROWTH" },
        _count: { users: 1, products: 7 },
      } as any);
      mrrService.priceTenant.mockResolvedValue(0);

      const tenant = await service.getTenant(TENANT_ID);

      const args = (prisma.tenant.findUnique as jest.Mock).mock.calls[0][0];
      expect(args.where).toEqual({ id: TENANT_ID });
      expect(args.include._count.select.products).toEqual({ where: { isActive: true } });
      expect(tenant.counts?.products).toBe(7);
    });

    it("SA-3 a tenant whose only products are inactive reports 0 products (not Ready)", async () => {
      // The filtered relation count is what the DB returns for a tenant with only inactive products.
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "GROWTH",
        subscription: { planKey: "GROWTH" },
        _count: { users: 1, products: 0 },
      } as any);
      mrrService.priceTenant.mockResolvedValue(0);

      const tenant = await service.getTenant(TENANT_ID);

      const args = (prisma.tenant.findUnique as jest.Mock).mock.calls[0][0];
      expect(args.include._count.select.products.where).toEqual({ isActive: true });
      expect(tenant.counts?.products).toBe(0);
    });
  });

  // N4: neither figure had ANY class filter on head — a qa-*/e2e-*/routeflow-demo tenant's
  // subscription/trial/creation-month could move the conversion rate or growth chart the
  // admin dashboard renders next to MrrService's PRODUCTION-only revenue numbers.
  describe("getBillingOverview / getGrowthStats — PRODUCTION scope (REG-743-N4)", () => {
    it("REG-743-N4 getBillingOverview scopes every tenant query by class PRODUCTION", async () => {
      (prisma as any).tenantSubscription.findMany.mockResolvedValue([]);
      prisma.tenant.count.mockResolvedValue(0);

      await service.getBillingOverview();

      const subsArgs = (prisma as any).tenantSubscription.findMany.mock.calls[0][0];
      expect(subsArgs.where.tenant.class).toBe("PRODUCTION");
      for (const call of (prisma.tenant.count as jest.Mock).mock.calls) {
        expect(call[0].where.class).toBe("PRODUCTION");
      }
    });

    it("REG-743-N4 getGrowthStats scopes every monthly count by class PRODUCTION", async () => {
      prisma.tenant.count.mockResolvedValue(0);

      await service.getGrowthStats(2);

      expect((prisma.tenant.count as jest.Mock).mock.calls.length).toBeGreaterThan(0);
      for (const call of (prisma.tenant.count as jest.Mock).mock.calls) {
        expect(call[0].where.class).toBe("PRODUCTION");
      }
    });
  });

  describe("listTenants filters", () => {
    it("scans the search + plan scope, sorts with an id tiebreak, hides deleted by default, returns deletedCount", async () => {
      // SA-1535: one slim scan (search + plan only), classified in JS; status/deleted/bucket are applied over it.
      prisma.tenant.findMany.mockResolvedValue([
        { id: "t-live", slug: "acme-live", status: "ACTIVE", deletedAt: null },
        { id: "t-gone", slug: "acme-gone", status: "ACTIVE", deletedAt: new Date() },
      ] as any);
      // count() is now only the global soft-deleted count.
      prisma.tenant.count.mockResolvedValue(3);

      const result = await service.listTenants(1, 20, {
        search: "acme",
        status: "ACTIVE",
        plan: "STARTER",
        sortKey: "slug",
        sortDir: "asc",
      });

      const args = (prisma.tenant.findMany as jest.Mock).mock.calls[0][0];
      expect(args.where.deletedAt).toBeUndefined();
      expect(args.where.status).toBeUndefined();
      // SA-1: the plan filter is the REAL billing plan (subscription.planKey), not the legacy enum.
      expect(args.where.plan).toBeUndefined();
      expect(JSON.stringify(args.where)).toContain('"planKey":{"in":["STARTER"]}');
      expect(args.where.OR).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ slug: { contains: "acme", mode: "insensitive" } }),
        ]),
      );
      expect(args.orderBy).toEqual([{ slug: "asc" }, { id: "asc" }]);
      expect(result.meta.total).toBe(1);
      expect(result.data.map((r: any) => r.id)).toEqual(["t-live"]);
      expect(result.meta.deletedCount).toBe(3);
    });

    it("SA-1: plan=GROWTH matches a tenant by subscription.planKey, not the legacy Tenant.plan enum", async () => {
      prisma.tenant.findMany.mockResolvedValue([]);
      prisma.tenant.count.mockResolvedValue(0);
      await service.listTenants(1, 20, { plan: "GROWTH", search: "acme" });
      const args = (prisma.tenant.findMany as jest.Mock).mock.calls[0][0];
      expect(args.where.plan).toBeUndefined();
      expect(args.where.AND).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            OR: expect.arrayContaining([{ subscription: { planKey: { in: ["GROWTH", "TEAM"] } } }]),
          }),
        ]),
      );
      // The search OR is untouched (the plan clause must not overwrite it).
      expect(args.where.OR).toHaveLength(3);
    });

    it("SA-1: a drifted tenant (no subscription.planKey) is still found under the plan its row displays", async () => {
      prisma.tenant.findMany.mockResolvedValue([]);
      prisma.tenant.count.mockResolvedValue(0);
      await service.listTenants(1, 20, { plan: "SCALE" });
      const args = (prisma.tenant.findMany as jest.Mock).mock.calls[0][0];
      // PROFESSIONAL displays as SCALE through planKeyFromEnum when subscription.planKey is null.
      expect(JSON.stringify(args.where)).toContain('"plan":{"in":');
      expect(JSON.stringify(args.where)).toContain("PROFESSIONAL");
    });

    it("review nit: the filter matches every stored key the row normalizes to the chosen plan", async () => {
      prisma.tenant.findMany.mockResolvedValue([]);
      prisma.tenant.count.mockResolvedValue(0);
      await service.listTenants(1, 20, { plan: "SCALE" });
      const args = (prisma.tenant.findMany as jest.Mock).mock.calls[0][0];
      const first = args.where.AND[0].OR[0];
      // a subscription still pinned to a legacy key (BUSINESS / PROFESSIONAL) displays as SCALE
      expect([...first.subscription.planKey.in].sort()).toEqual(
        ["BUSINESS", "PROFESSIONAL", "SCALE"].sort(),
      );
    });

    it("includes deleted (no deletedAt filter) when requested", async () => {
      prisma.tenant.findMany.mockResolvedValue([]);
      prisma.tenant.count.mockResolvedValue(0);
      prisma.tenant.findMany.mockResolvedValue([
        {
          id: "t-gone",
          slug: "acme-gone",
          class: "PRODUCTION",
          status: "ACTIVE",
          deletedAt: new Date(),
        },
      ] as any);
      const shown = await service.listTenants(1, 20, { includeDeleted: true });
      const hidden = await service.listTenants(1, 20, {});
      expect(shown.data).toHaveLength(1);
      // a deleted real-customer business is under Closed, never lost, but All hides it without the toggle
      expect(hidden.data).toHaveLength(0);
    });

    it("SA-140/B556: a drifted tenant (real Tenant.plan, no resolved subscription.planKey) keeps `plan` as the raw legacy enum but resolves `planKey` through the fallback — never silently shown as fully explained by the legacy field alone", async () => {
      // The exact B556 evidence shape: Tenant.plan=PROFESSIONAL, subscription.planKey=null.
      prisma.tenant.findMany.mockResolvedValue([
        { id: TENANT_ID, slug: "acme", plan: "PROFESSIONAL", subscription: { planKey: null } },
      ] as any);
      prisma.tenant.count.mockResolvedValue(1);

      const result = await service.listTenants(1, 20, {});

      expect(result.data[0].plan).toBe("PROFESSIONAL"); // shape unchanged (SA precision 4)
      expect(result.data[0].planKey).toBe("SCALE"); // planKeyFromEnum(PROFESSIONAL) fallback
    });

    it("SA-140/B556: a resolved subscription.planKey wins over the legacy plan enum for `planKey`", async () => {
      prisma.tenant.findMany.mockResolvedValue([
        { id: TENANT_ID, slug: "acme", plan: "PROFESSIONAL", subscription: { planKey: "SCALE" } },
      ] as any);
      prisma.tenant.count.mockResolvedValue(1);

      const result = await service.listTenants(1, 20, {});

      expect(result.data[0].plan).toBe("PROFESSIONAL");
      expect(result.data[0].planKey).toBe("SCALE");
    });

    it("SA-140/L-169: the subscription select gains planKey (a caller's select must actually fetch what the shared predicate reads)", async () => {
      prisma.tenant.findMany.mockResolvedValue([{ id: TENANT_ID, slug: "acme" }] as any);
      prisma.tenant.count.mockResolvedValue(0);
      await service.listTenants(1, 20, {});
      // call 0 is the scan, call 1 the page fetch by id: both must carry what the shared predicate reads
      const scanArgs = (prisma.tenant.findMany as jest.Mock).mock.calls[0][0];
      const pageArgs = (prisma.tenant.findMany as jest.Mock).mock.calls[1][0];
      expect(scanArgs.select.subscription.select.planKey).toBe(true);
      expect(pageArgs.include.subscription.select.planKey).toBe(true);
      // the wire select is UNCHANGED (SA-1535 A5): exactly today's four keys; the classifier reads only the scan
      expect(Object.keys(pageArgs.include.subscription.select).sort()).toEqual(
        ["cancelAtPeriodEnd", "currentPlan", "periodEnd", "planKey"].sort(),
      );
      for (const k of [
        "couponFull",
        "pastDueSince",
        "needsReconcile",
        "stripeSubId",
        "stripeCustomerId",
        "catchupState",
        "basePriceSnapshot",
        "discount",
      ]) {
        expect(scanArgs.select.subscription.select[k]).toBe(true);
      }
    });
  });

  describe("getTenantEntitlements", () => {
    it("returns flags, addons, caps, and the resolved planKey from EntitlementsService plus meter usage from MeterService", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      entitlementsService.resolve.mockResolvedValue({
        tenantId: TENANT_ID,
        planKey: "GROWTH",
        flags: ["flag.returns", "flag.reports"],
        addons: ["BUYER_PORTAL"],
        caps: { seats: 10, routes: 3, scans: 100, msgs: 200 },
      });
      meterService.readAll.mockResolvedValue([
        { meter: "SEATS", used: 4, included: 10, remaining: 6, resetsAt: null },
      ]);

      const result = await service.getTenantEntitlements(TENANT_ID);

      expect(result).toEqual({
        planKey: "GROWTH",
        flags: ["flag.returns", "flag.reports"],
        addons: ["BUYER_PORTAL"],
        caps: { seats: 10, routes: 3, scans: 100, msgs: 200 },
        usage: [{ meter: "SEATS", used: 4, included: 10, remaining: 6, resetsAt: null }],
      });
      expect(entitlementsService.resolve).toHaveBeenCalledWith(TENANT_ID);
      expect(meterService.readAll).toHaveBeenCalledWith(TENANT_ID);
    });

    // Opus review of 8130b204, item 4: this admin-facing view must agree with the tenant's own
    // Overrides table.
    it("a GRANT override on a RequirePlanFlag key adds it to flags", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      entitlementsService.resolve.mockResolvedValue({
        tenantId: TENANT_ID,
        planKey: "STARTER",
        flags: [],
        addons: [],
        caps: { seats: 1, routes: 1, scans: 20, msgs: 200 },
      });
      meterService.readAll.mockResolvedValue([]);
      featureOverrides.allActive.mockResolvedValue(new Map([["flag.msrp", "GRANT"]]));

      const result = await service.getTenantEntitlements(TENANT_ID);
      expect(result.flags).toContain("flag.msrp");
    });

    it("a DENY override on a RequirePlanFlag key removes it from flags", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      entitlementsService.resolve.mockResolvedValue({
        tenantId: TENANT_ID,
        planKey: "ENTERPRISE",
        flags: ["flag.msrp"],
        addons: [],
        caps: { seats: null, routes: null, scans: null, msgs: 200 },
      });
      meterService.readAll.mockResolvedValue([]);
      featureOverrides.allActive.mockResolvedValue(new Map([["flag.msrp", "DENY"]]));

      const result = await service.getTenantEntitlements(TENANT_ID);
      expect(result.flags).not.toContain("flag.msrp");
    });

    it("an addon-keyed override never touches the SKU-shaped addons array", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      entitlementsService.resolve.mockResolvedValue({
        tenantId: TENANT_ID,
        planKey: "GROWTH",
        flags: [],
        addons: ["BUYER_PORTAL"],
        caps: { seats: 10, routes: 3, scans: 100, msgs: 200 },
      });
      meterService.readAll.mockResolvedValue([]);
      // "tobacco_dealer" is a registry addon KEY, not a SKU code — must not leak in here.
      featureOverrides.allActive.mockResolvedValue(new Map([["tobacco_dealer", "GRANT"]]));

      const result = await service.getTenantEntitlements(TENANT_ID);
      expect(result.addons).toEqual(["BUYER_PORTAL"]);
    });

    it("404s for a tenant that doesn't exist, without calling the entitlements/meter services", async () => {
      prisma.tenant.findUnique.mockResolvedValue(null);

      await expect(service.getTenantEntitlements("nope")).rejects.toThrow("Tenant nope not found");
      expect(entitlementsService.resolve).not.toHaveBeenCalled();
      expect(meterService.readAll).not.toHaveBeenCalled();
    });
  });

  // B125 — createTenantAdmin used to auto-create a Driver row for the new admin
  // (canActAsDriver: true + an unconditional tx.driver.create), so deleting that
  // driver profile hit User's restrict-FKs and silently rolled back the whole
  // transaction ("deleted admin drivers kept coming back"). Fixed in #491
  // (28cb0a25): canActAsDriver starts false and no Driver row is created — the
  // capability stays an explicit opt-in via Settings -> Act as driver.
  describe("createTenantAdmin — no auto-created driver profile (B125)", () => {
    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        name: "Acme",
      } as any);
      prisma.user.findFirst.mockResolvedValue(null); // no existing admin, no username/email collision
      prisma.user.create.mockResolvedValue({
        id: "admin-new",
        username: "newadmin",
        email: "newadmin@example.com",
        status: "ACTIVE",
        createdAt: new Date(),
      } as any);
    });

    it("REG-B125 creates the admin with canActAsDriver: false and never creates a Driver row", async () => {
      await service.createTenantAdmin(
        TENANT_ID,
        { username: "newadmin", email: "newadmin@example.com", password: "S3cret!!" },
        ADMIN_ID,
      );

      // RED against the pre-fix handler, which passed canActAsDriver: true and then
      // unconditionally called tx.driver.create for the new admin.
      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ role: "TENANT_ADMIN", canActAsDriver: false }),
        }),
      );
      expect((prisma as any).driver.create).not.toHaveBeenCalled();

      // B421 pinning: the admin-account mail goes through the platform sender (sendSetPasswordEmail is platform-only)
      // and names the target business so the mail wall can hold it (W-1464).
      expect(emailServiceMock.sendSetPasswordEmail).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: TENANT_ID, kind: "invite" }),
      );
    });
  });

  describe("createTenantAdmin — emailSent reports the real send result (row 551)", () => {
    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        name: "Acme",
      } as any);
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.user.create.mockResolvedValue({
        id: "admin-new",
        username: "newadmin",
        email: "newadmin@example.com",
        status: "ACTIVE",
        createdAt: new Date(),
      } as any);
    });
    const create = () =>
      service.createTenantAdmin(
        TENANT_ID,
        { username: "newadmin", email: "newadmin@example.com" },
        ADMIN_ID,
      );

    it("true only when the transport says it delivered", async () => {
      emailServiceMock.sendSetPasswordEmail.mockResolvedValue({
        delivered: true,
        transport: "resend",
      });
      expect(await create()).toMatchObject({ emailSent: true, tempPassword: expect.any(String) });
    });

    it("false when the send is not delivered, and when it throws; the account is still created", async () => {
      emailServiceMock.sendSetPasswordEmail.mockResolvedValue({
        delivered: false,
        transport: "none",
      });
      expect(await create()).toMatchObject({ emailSent: false });
      emailServiceMock.sendSetPasswordEmail.mockRejectedValue(new Error("smtp down"));
      expect(await create()).toMatchObject({ emailSent: false, tempPassword: expect.any(String) });
      expect(prisma.user.create).toHaveBeenCalledTimes(2);
    });
  });

  describe("createTenantAdmin — the mail carries a set-password link, never a password (B855)", () => {
    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        name: "Acme",
      } as any);
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.user.create.mockResolvedValue({
        id: "admin-new",
        username: "newadmin",
        email: "newadmin@example.com",
        status: "ACTIVE",
        createdAt: new Date(),
      } as any);
    });

    it("sends the invite link through the shared sender, and no password appears in any mail", async () => {
      const out = await service.createTenantAdmin(
        TENANT_ID,
        { username: "newadmin", email: "newadmin@example.com", password: "Typed-Pass-9!" },
        ADMIN_ID,
      );
      expect(emailServiceMock.send).not.toHaveBeenCalled();
      expect(emailServiceMock.sendSetPasswordEmail).toHaveBeenCalledTimes(1);
      const mail = emailServiceMock.sendSetPasswordEmail.mock.calls[0][0];
      expect(mail).toMatchObject({
        tenantId: TENANT_ID,
        to: "newadmin@example.com",
        username: "newadmin",
        kind: "invite",
      });
      expect(mail).not.toHaveProperty("businessName");
      expect(mail.setPasswordUrl).toMatch(/\/reset-password\?token=[0-9a-f]{64}$/);
      expect(JSON.stringify(mail)).not.toContain("Typed-Pass-9!");
      expect(out).toMatchObject({ emailSent: true });
      expect(out).not.toHaveProperty("tempPassword");
    });

    it("an auto-generated password is returned on screen only, never in the mail", async () => {
      const out = (await service.createTenantAdmin(
        TENANT_ID,
        { username: "newadmin", email: "newadmin@example.com" },
        ADMIN_ID,
      )) as { tempPassword: string };
      expect(out.tempPassword).toEqual(expect.any(String));
      const mail = emailServiceMock.sendSetPasswordEmail.mock.calls[0][0];
      expect(JSON.stringify(mail)).not.toContain(out.tempPassword);
      expect(prisma.user.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ forcePasswordChange: true }),
        }),
      );
    });
  });

  // SA-738 R16-4: the super admin sets the tenant's IANA zone at creation.
  describe("createTenant — time zone (SA-738)", () => {
    const dto = {
      slug: "acme-wholesale",
      businessName: "Acme Wholesale",
      adminEmail: "owner@acme.example.com",
      adminUsername: "acme_owner",
      timezone: "America/Chicago",
    } as any;

    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.tenant.create.mockImplementation((args: any) =>
        Promise.resolve({ id: TENANT_ID, ...args.data }),
      );
      prisma.user.create.mockResolvedValue({ id: "admin-1" } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "STARTER" }],
      } as any);
    });

    it("writes the supplied zone into the new TenantConfig row", async () => {
      await service.createTenant(dto);
      expect(prisma.tenantConfig.create).toHaveBeenCalledWith({
        data: {
          tenantId: TENANT_ID,
          businessName: "Acme Wholesale",
          timezone: "America/Chicago",
          creditAutoApplyOnSend: true,
        },
      });
    });

    it("T8 (R-1617): a super-admin created tenant starts with Automatically apply credits ON", async () => {
      await service.createTenant(dto);
      expect(prisma.tenantConfig.create.mock.calls[0][0].data.creditAutoApplyOnSend).toBe(true);
    });

    it("stores the case-corrected name of a valid zone", async () => {
      await service.createTenant({ ...dto, timezone: "america/chicago" });
      expect(prisma.tenantConfig.create.mock.calls[0][0].data.timezone).toBe("America/Chicago");
    });

    it("records the zone in the TENANT_CREATED audit meta", async () => {
      await service.createTenant(dto);
      expect(auditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: AdminAuditAction.TENANT_CREATED,
          meta: expect.objectContaining({ timezone: "America/Chicago" }),
        }),
      );
    });

    // R16-4 + the SA ruling: no silent New York default. A missing zone, a non-zone, an offset and a
    // fixed-offset alias are all a 400 INVALID_TIME_ZONE before any write.
    it.each([undefined, null, "", "Mars/Phobos", "+01:00", "EST", "Etc/GMT+5"])(
      "refuses %p with a 400 INVALID_TIME_ZONE before any write",
      async (bad) => {
        const err = await service.createTenant({ ...dto, timezone: bad }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(BadRequestException);
        expect((err as BadRequestException).getResponse()).toMatchObject({
          code: "INVALID_TIME_ZONE",
        });
        expect(prisma.tenant.create).not.toHaveBeenCalled();
        expect(prisma.tenantConfig.create).not.toHaveBeenCalled();
      },
    );
  });

  // Phase 0 Task 10: the admin Create Tenant path used to hardcode a 7-day trial
  // independent of TRIAL_LENGTH_DAYS (public self-signup's constant); it now defaults to
  // that shared constant and accepts an explicit override.
  describe("createTenant — trial length", () => {
    const validCreateDto = {
      slug: "acme-wholesale",
      businessName: "Acme Wholesale",
      adminEmail: "owner@acme.example.com",
      adminUsername: "acme_owner",
      timezone: "America/Chicago",
    } as any;

    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue(null); // slug not taken
      prisma.user.findFirst.mockResolvedValue(null); // no existing admin collision
      prisma.tenant.create.mockImplementation((args: any) =>
        Promise.resolve({ id: TENANT_ID, ...args.data }),
      );
      prisma.user.create.mockResolvedValue({ id: "admin-1" } as any);
      // WP3b/R1.8: createTenant() now refuses to create a tenant on a plan absent from the
      // published catalog — these pre-existing cases create on the (implicit) STARTER plan, so
      // the published version must carry a STARTER definition for them to keep passing.
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "STARTER" }],
      } as any);
    });

    it("B956: refuses a formula-led businessName before any write (it is mirrored into a Customer)", async () => {
      await expect(
        service.createTenant({ ...validCreateDto, businessName: "+SUM(A1)" }),
      ).rejects.toThrow(/businessName must not start with/);
      expect(prisma.tenant.create).not.toHaveBeenCalled();
    });

    it("an email or username already in use is a 400 with the ACCOUNT_IDENTIFIER_IN_USE code (message kept)", async () => {
      prisma.user.findFirst.mockResolvedValue({ id: "someone" } as any);
      const err: any = await service.createTenant(validCreateDto).catch((e) => e);
      expect(err.getStatus()).toBe(400);
      expect(err.getResponse()).toMatchObject({
        code: "ACCOUNT_IDENTIFIER_IN_USE",
        message: "Email or username already in use",
      });
    });

    it("defaults trial length to TRIAL_LENGTH_DAYS when no override is given", async () => {
      const result = await service.createTenant(validCreateDto);

      const expectedMs = 14 * 24 * 60 * 60 * 1000; // TRIAL_LENGTH_DAYS
      const actualMs = (result.trialEndsAt as Date).getTime() - Date.now();
      expect(Math.abs(actualMs - expectedMs)).toBeLessThan(5000);
    });

    it("honors an explicit trialLengthDays override", async () => {
      const result = await service.createTenant({ ...validCreateDto, trialLengthDays: 30 });

      const expectedMs = 30 * 24 * 60 * 60 * 1000;
      const actualMs = (result.trialEndsAt as Date).getTime() - Date.now();
      expect(Math.abs(actualMs - expectedMs)).toBeLessThan(5000);
    });

    // #3334: "Start active" creates then activates, so the TRIAL welcome email (trial line + Pay
    // now) must not go out: a manually-paid tenant could pay again by card.
    it("#3334 startMode active: the welcome email carries no pay link and no trial line", async () => {
      await service.createTenant({ ...validCreateDto, startMode: "active" });
      const arg = emailServiceMock.sendTenantWelcomeEmail.mock.calls.at(-1)![0];
      expect(arg.payUrl).toBeNull();
    });

    it("#3334 startMode trial without trialLengthDays: coded 400, nothing written", async () => {
      const err: any = await service
        .createTenant({ ...validCreateDto, startMode: "trial" })
        .catch((e) => e);
      expect(err.getStatus()).toBe(400);
      expect(err.getResponse()).toMatchObject({ code: "TENANT_TRIAL_DAYS_REQUIRED" });
      expect(prisma.tenant.create).not.toHaveBeenCalled();
    });

    it("#3334 no startMode: legacy trial behaviour (pay link, default days) is unchanged", async () => {
      await service.createTenant(validCreateDto);
      const arg = emailServiceMock.sendTenantWelcomeEmail.mock.calls.at(-1)![0];
      expect(arg.payUrl).toEqual(expect.stringContaining("/login?redirect="));
      expect(arg.trialDays).toBe(14);
    });

    it("#3334 startMode trial with days: sends the trial email with those days", async () => {
      await service.createTenant({ ...validCreateDto, startMode: "trial", trialLengthDays: 21 });
      const arg = emailServiceMock.sendTenantWelcomeEmail.mock.calls.at(-1)![0];
      expect(arg.trialDays).toBe(21);
      expect(arg.payUrl).not.toBeNull();
    });

    // B556: createTenant() used to write ONLY the Tenant row — MrrService gates MRR on
    // TenantSubscription.planKey, not Tenant.plan, so a tenant created here and later
    // activated without ever passing through "Change Plan" would show a real plan badge
    // while contributing $0 to MRR forever. Repro-first: fails against the pre-fix
    // createTenant(), which never touches tx.tenantSubscription.
    it("B556 creates a TenantSubscription row with planKey resolved from the requested plan, alongside the tenant", async () => {
      await service.createTenant(validCreateDto);

      expect((prisma as any).tenantSubscription.create).toHaveBeenCalledWith({
        data: { tenantId: TENANT_ID, currentPlan: "STARTER", planKey: "STARTER" },
      });
    });
  });

  // F7 (Phase 0 fix round, REG-743-F7): `Tenant.class` defaults to PRODUCTION at the schema
  // level (tenancy.prisma:87) and createTenant() never set it explicitly, so every new tenant
  // fail-opened onto PRODUCTION regardless of its slug. createTenant must now resolve a class
  // from `dto.class ?? classifyTenantSlug(slug)`, write it explicitly on tx.tenant.create, and
  // reject a caller-supplied class of PRODUCTION when the slug's own classifier disagrees
  // (fail closed on contradiction) rather than silently trusting the caller.
  describe("createTenant — explicit tenant class (F7)", () => {
    const baseDto = {
      businessName: "Acme Wholesale",
      adminEmail: "owner@acme.example.com",
      adminUsername: "acme_owner",
      timezone: "America/Chicago",
    } as any;

    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue(null); // slug not taken
      prisma.user.findFirst.mockResolvedValue(null); // no existing admin collision
      prisma.tenant.create.mockImplementation((args: any) =>
        Promise.resolve({ id: TENANT_ID, ...args.data }),
      );
      prisma.user.create.mockResolvedValue({ id: "admin-1" } as any);
      // WP3b/R1.8: see the "createTenant — trial length" describe block above — these cases
      // create on the (implicit) STARTER plan and now require a published catalog row for it.
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "STARTER" }],
      } as any);
    });

    it("REG-743-F7 createTenant writes class TEST for a qa-* slug", async () => {
      await service.createTenant({ ...baseDto, slug: "qa-smoke-1" });

      expect(prisma.tenant.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ class: "TEST" }) }),
      );
    });

    // Row 195 (lead ruling): platform-admin create KEEPS allowing the test patterns (super-admin
    // intent) but flags them, so the console can say "this will be a TEST tenant".
    it("row 195 createTenant flags a test-pattern slug with a TEST-tenant notice", async () => {
      const r = await service.createTenant({ ...baseDto, slug: "qa-smoke-2" });
      expect(r.notice).toMatch(/TEST tenant/);
    });

    it("row 195 createTenant adds no notice for an ordinary slug", async () => {
      const r = await service.createTenant({ ...baseDto, slug: "acme-wholesale" });
      expect(r).not.toHaveProperty("notice");
    });

    it("REG-743-F7 createTenant writes class PRODUCTION for an ordinary slug", async () => {
      await service.createTenant({ ...baseDto, slug: "acme-wholesale" });

      expect(prisma.tenant.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ class: "PRODUCTION" }) }),
      );
    });

    it("REG-743-F7 rejects class PRODUCTION on an e2e-* slug", async () => {
      await expect(
        service.createTenant({ ...baseDto, slug: "e2e-smoke-1", class: "PRODUCTION" } as any),
      ).rejects.toThrow(/production/i);

      expect(prisma.tenant.create).not.toHaveBeenCalled();
    });
  });

  // WP3b (lite-L2, R1.8/R2.4/R2.5/R2.7): platform-admin createTenant() gains an invite-only
  // LITE path — refuse creating a tenant on a plan absent from the published catalog (never the
  // silent STARTER fallback other call sites use), give a LITE tenant its 0-day
  // INVITE_ONLY_PLAN_TRIAL_DAYS trial (vs. the ordinary TRIAL_LENGTH_DAYS default), swap the
  // welcome email's trial copy for a "complete payment to activate" variant when that trial is
  // 0 days, and still offer a self-serve checkout link (INVITE_ONLY_PLAN_SELF_SERVE_CHECKOUT
  // defaults true) with settings/billing success/cancel URLs.
  describe("createTenant — LITE plan (WP3b)", () => {
    const baseDto = {
      slug: "acme-lite",
      businessName: "Acme Lite Co",
      adminEmail: "owner@acme-lite.example.com",
      adminUsername: "acme_lite_owner",
      timezone: "America/Chicago",
    } as any;

    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue(null); // slug not taken
      prisma.user.findFirst.mockResolvedValue(null); // no existing admin collision
      prisma.tenant.create.mockImplementation((args: any) =>
        Promise.resolve({ id: TENANT_ID, ...args.data }),
      );
      prisma.user.create.mockResolvedValue({ id: "admin-1" } as any);
    });

    it("REG-R1.8 refuses to create a LITE tenant when LITE is not in the published catalog", async () => {
      // Published catalog exists but carries no LITE row — e.g. only pre-Lite plans.
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "STARTER" }],
      } as any);

      await expect(service.createTenant({ ...baseDto, plan: "LITE" } as any)).rejects.toThrow(
        /published plan catalog/i,
      );

      expect(prisma.tenant.create).not.toHaveBeenCalled();
    });

    it("REG-R1.8 refuses to create a LITE tenant when no catalog is published at all", async () => {
      planCatalogService.getPublishedVersion.mockResolvedValue(null);

      await expect(service.createTenant({ ...baseDto, plan: "LITE" } as any)).rejects.toThrow(
        /published plan catalog/i,
      );

      expect(prisma.tenant.create).not.toHaveBeenCalled();
    });

    it("REG-R2.4/R2.5/R2.7 + #2439 a published LITE tenant gets the 0-day trial and a STABLE Pay-now link (no checkout session minted at creation)", async () => {
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "LITE" }, { planKey: "STARTER" }],
      } as any);

      const result = await service.createTenant({ ...baseDto, plan: "LITE" } as any);

      // R2.4: 0-day trial (INVITE_ONLY_PLAN_TRIAL_DAYS), not the ordinary 14-day default.
      const actualMs = (result.trialEndsAt as Date).getTime() - Date.now();
      expect(Math.abs(actualMs)).toBeLessThan(5000);

      // #2439: no 24h Stripe URL is minted at creation — the Pay-now link is stable and the
      // checkout is minted when the owner clicks it on /settings/billing (R2.7 lever still gates it).
      expect(billingServiceMock.createCheckoutSession).not.toHaveBeenCalled();
      expect(result.payUrl).toBe("http://localhost:3001/login?redirect=%2Fsettings%2Fbilling");
      expect(result).not.toHaveProperty("checkoutUrl");

      // R2.5: the email gets trialDays 0 → the "complete payment to activate" copy.
      const call = emailServiceMock.sendTenantWelcomeEmail.mock.calls[0][0];
      expect(call).toMatchObject({ trialDays: 0, payUrl: result.payUrl, workspace: "acme-lite" });
    });
  });

  // #2439 (P1, tier 1): the welcome email carries a single-use set-password link, never a
  // password; the login URL; a stable Pay-now link; and its delivery status is recorded + returned.
  describe("createTenant — welcome email (#2439)", () => {
    const baseDto = {
      slug: "acme-welcome",
      businessName: "Acme Welcome Co",
      adminEmail: "owner@acme-welcome.example.com",
      adminUsername: "acme_owner",
      timezone: "America/Chicago",
    } as any;

    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.tenant.create.mockImplementation((args: any) =>
        Promise.resolve({ id: TENANT_ID, ...args.data }),
      );
      prisma.user.create.mockResolvedValue({ id: "admin-1", username: "acme_owner" } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "STARTER" }],
      } as any);
    });

    it("creates NO password when none is supplied, and never returns or emails one", async () => {
      const result = await service.createTenant(baseDto);
      const userData = (prisma.user.create as jest.Mock).mock.calls[0][0].data;
      expect(userData.password).toBeNull();
      expect(userData.forcePasswordChange).toBe(false);
      expect(result).not.toHaveProperty("tempPassword");
      const call = emailServiceMock.sendTenantWelcomeEmail.mock.calls[0][0];
      expect(JSON.stringify(call)).not.toMatch(/password"\s*:/i);
      expect(emailServiceMock.send).not.toHaveBeenCalled();
    });

    it("issues a single-use 72h set-password token (hash stored, prior live tokens cleared) and links it", async () => {
      await service.createTenant(baseDto);
      const del = (prisma.passwordResetToken.deleteMany as jest.Mock).mock.calls[0][0];
      expect(del.where).toMatchObject({ userId: "admin-1", usedAt: null });
      const created = (prisma.passwordResetToken.create as jest.Mock).mock.calls[0][0].data;
      expect(created.userId).toBe("admin-1");
      expect(created.tokenHash).toMatch(/^[0-9a-f]{64}$/);
      expect(created.expiresAt.getTime() - Date.now()).toBeGreaterThan(71.9 * 3600_000);
      const call = emailServiceMock.sendTenantWelcomeEmail.mock.calls[0][0];
      const rawToken = String(call.setPasswordUrl).split("token=")[1];
      expect(call.setPasswordUrl).toBe(`http://localhost:3001/reset-password?token=${rawToken}`);
      expect(rawToken).toMatch(/^[0-9a-f]{64}$/);
      expect(created.tokenHash).not.toBe(rawToken);
      expect(call).toMatchObject({
        to: "owner@acme-welcome.example.com",
        username: "acme_owner",
        workspace: "acme-welcome",
        expiryHours: 72,
        loginUrl: "http://localhost:3001/login",
      });
    });

    it("keeps an admin-supplied password (hashed) but still never emails it", async () => {
      await service.createTenant({ ...baseDto, adminPassword: "Chosen-Pass-123" });
      const userData = (prisma.user.create as jest.Mock).mock.calls[0][0].data;
      expect(userData.password).toMatch(/^\$2[aby]\$/);
      const call = emailServiceMock.sendTenantWelcomeEmail.mock.calls[0][0];
      expect(JSON.stringify(call)).not.toContain("Chosen-Pass-123");
    });

    it("records AND returns the delivery status", async () => {
      const ok = await service.createTenant(baseDto);
      expect(ok.welcomeEmail).toEqual({
        to: "owner@acme-welcome.example.com",
        delivered: true,
        transport: "smtp",
      });
      expect(auditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          action: "TENANT_CREATED",
          meta: expect.objectContaining({ welcomeEmail: ok.welcomeEmail }),
        }),
      );
    });

    it("an undelivered or throwing email never fails tenant creation, and says so", async () => {
      emailServiceMock.sendTenantWelcomeEmail.mockResolvedValueOnce({
        delivered: false,
        transport: "none",
        error: "no transport",
      });
      const a = await service.createTenant(baseDto);
      expect(a.welcomeEmail).toMatchObject({
        delivered: false,
        transport: "none",
        error: "no transport",
      });

      emailServiceMock.sendTenantWelcomeEmail.mockRejectedValueOnce(new Error("smtp down"));
      const b = await service.createTenant(baseDto);
      expect(b.welcomeEmail).toMatchObject({
        delivered: false,
        transport: "none",
        error: "smtp down",
      });
      expect(b.id).toBe(TENANT_ID);
    });
  });

  describe("createTenant — welcome email needs a public WEB_URL in production (#2439 fold)", () => {
    const dto = {
      slug: "acme-weburl",
      businessName: "Acme WebUrl Co",
      adminEmail: "owner@acme-weburl.example.com",
      adminUsername: "acme_weburl",
      timezone: "America/Chicago",
    } as any;
    const prevEnv = process.env.NODE_ENV;
    let configGet: jest.Mock;

    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.tenant.create.mockImplementation((args: any) =>
        Promise.resolve({ id: TENANT_ID, ...args.data }),
      );
      prisma.user.create.mockResolvedValue({ id: "admin-1", username: "acme_weburl" } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "STARTER" }],
      } as any);
      configGet = configMock.get;
    });
    afterEach(() => {
      process.env.NODE_ENV = prevEnv;
      configGet.mockReturnValue({ secret: "s", expiresIn: "15m" });
    });

    function withWeb(web: string | undefined) {
      configGet.mockImplementation((key: string) =>
        key === "urls" ? { web } : { secret: "s", expiresIn: "15m" },
      );
    }

    it.each([
      ["unset (localhost fallback)", undefined],
      ["localhost", "http://localhost:3001"],
      ["127.0.0.1", "http://127.0.0.1:3001/"],
    ])(
      "production + WEB_URL %s: no email, no token, delivered:false 'WEB_URL unset'",
      async (_l, web) => {
        process.env.NODE_ENV = "production";
        withWeb(web);
        const result = await service.createTenant(dto);
        expect(emailServiceMock.sendTenantWelcomeEmail).not.toHaveBeenCalled();
        expect(prisma.passwordResetToken.create).not.toHaveBeenCalled();
        expect(result.welcomeEmail).toEqual({
          to: "owner@acme-weburl.example.com",
          delivered: false,
          transport: "none",
          error: "WEB_URL unset",
        });
        expect(result.id).toBe(TENANT_ID);
      },
    );

    it("production + a public WEB_URL: sends, with links on that host", async () => {
      process.env.NODE_ENV = "production";
      withWeb("https://app.example.com/");
      const result = await service.createTenant(dto);
      expect(result.welcomeEmail).toMatchObject({ delivered: true });
      const call = emailServiceMock.sendTenantWelcomeEmail.mock.calls[0][0];
      expect(call.loginUrl).toBe("https://app.example.com/login");
      expect(call.setPasswordUrl).toMatch(/^https:\/\/app\.example\.com\/reset-password\?token=/);
    });

    it("outside production the localhost fallback still sends (local dev)", async () => {
      process.env.NODE_ENV = "development";
      withWeb(undefined);
      const result = await service.createTenant(dto);
      expect(result.welcomeEmail).toMatchObject({ delivered: true });
    });

    it("isPublicWebBase", () => {
      expect(isPublicWebBase("https://app.example.com")).toBe(true);
      expect(isPublicWebBase("http://localhost:3001")).toBe(false);
      expect(isPublicWebBase("http://app.localhost")).toBe(false);
      expect(isPublicWebBase("http://127.0.0.1")).toBe(false);
      expect(isPublicWebBase("http://[::1]:3001")).toBe(false);
      expect(isPublicWebBase("http://0.0.0.0")).toBe(false);
      expect(isPublicWebBase("not a url")).toBe(false);
    });
  });

  describe("activateManualSubscription — published catalog validation (finding 2)", () => {
    const activateDto = {
      plan: "LITE",
      billingPeriodDays: 30,
      paymentMethod: "BANK_TRANSFER",
    } as any;

    it("REG-2 refuses to activate LITE when LITE is not in the published catalog", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "STARTER" }],
      } as any);

      await expect(
        service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID),
      ).rejects.toThrow(/published plan catalog/i);

      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
    });

    it("REG-2 activating LITE on a catalog that has it writes planKey into the upsert and the version through the pin writer", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "LITE",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-12",
        definitions: [{ planKey: "LITE", monthlyPrice: 99, isCustom: false }],
      } as any);

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      const upsertArg = (prisma as any).tenantSubscription.upsert.mock.calls[0][0];
      expect(upsertArg.create).toMatchObject({ planKey: "LITE" });
      expect(upsertArg.update).toMatchObject({ planKey: "LITE" });
      // SA-815a: the version rides in the one pin writer (both pins), not in the upsert
      expect(upsertArg.create).not.toHaveProperty("planVersionId");
      expect((prisma as any).tenantSubscription.updateMany).toHaveBeenCalledWith({
        where: { tenantId: TENANT_ID },
        data: { planVersionId: "v-12" },
      });
      expect(prisma.tenant.updateMany).toHaveBeenCalledWith({
        where: { id: TENANT_ID },
        data: { planVersionId: "v-12" },
      });
    });
  });

  // Lane B A2b: the plan-transition hook (config snapshot on downgrade / restore on upgrade).
  describe("A2b plan-transition hook", () => {
    const periodStart = new Date("2026-09-01T00:00:00Z");
    const periodEnd = new Date("2026-10-01T00:00:00Z");
    const defs = {
      id: "v-9",
      definitions: [
        { planKey: "STARTER", monthlyPrice: 99 },
        { planKey: "SCALE", monthlyPrice: 499 },
      ],
    };
    const subscription = (planKey: string) => ({
      planKey,
      basePriceSnapshot: 99,
      priceOverrideMonthly: null,
      discount: null,
      cycle: "MONTHLY",
      periodStart,
      periodEnd,
    });

    it("updatePlan instant UPGRADE: prepare() first, then the hook INSIDE the tx, ahead of the plan write", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
        status: "ACTIVE",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue(defs);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue(subscription("STARTER"));
      prorationService.proratedDiff.mockReturnValue(0);
      const order: string[] = [];
      planTransition.prepare.mockImplementation(async () => {
        order.push("prepare");
        return { planAllows: null };
      });
      planTransition.onPlanChange.mockImplementation(async () => {
        order.push("onPlanChange");
        return { action: "none" };
      });
      prisma.tenant.update.mockImplementation((async () => {
        order.push("plan-write");
        return { id: TENANT_ID, slug: "acme", plan: "PROFESSIONAL" };
      }) as any);

      await service.updatePlan(TENANT_ID, { plan: "PROFESSIONAL" } as any, ADMIN_ID);

      expect(order).toEqual(["prepare", "onPlanChange", "plan-write"]);
      // After the tx committed: the restored config is visible immediately, not after the TTL.
      expect(planTransition.invalidateCaches).toHaveBeenCalledWith(TENANT_ID, { planAllows: null });
      expect(planTransition.onPlanChange.mock.calls[0][1]).toMatchObject({
        tenantId: TENANT_ID,
        fromPlanKey: "STARTER",
        toPlanKey: "SCALE",
        toPlanVersionId: "v-9",
        actor: { id: ADMIN_ID },
      });
    });

    it("updatePlan on a NON-ACTIVE tenant downgrades instantly, so the hook sees the downgrade", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
        status: "READ_ONLY",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue(defs);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue(subscription("SCALE"));

      await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);

      expect(planTransition.onPlanChange.mock.calls[0][1]).toMatchObject({
        fromPlanKey: "SCALE",
        toPlanKey: "STARTER",
      });
    });

    it("updatePlan that only SCHEDULES a downgrade (ACTIVE tenant) never calls the hook — the cron applies it later", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
        status: "ACTIVE",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue(defs);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue(subscription("SCALE"));

      await service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID);

      expect(planTransition.prepare).not.toHaveBeenCalled();
      expect(planTransition.onPlanChange).not.toHaveBeenCalled();
    });

    it("a failing hook aborts the instant plan change: no plan write", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        plan: "PROFESSIONAL",
        status: "READ_ONLY",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue(defs);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue(subscription("SCALE"));
      planTransition.onPlanChange.mockRejectedValueOnce(new Error("snapshot failed"));

      await expect(
        service.updatePlan(TENANT_ID, { plan: "STARTER" } as any, ADMIN_ID),
      ).rejects.toThrow("snapshot failed");
      expect(prisma.tenant.update).not.toHaveBeenCalled();
    });

    it("activateManualSubscription with the flag OFF issues NO extra tenant read and never touches the hook", async () => {
      planTransition.isEnabled.mockResolvedValue(false);
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "SUSPENDED",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { planKey: null, basePriceSnapshot: null, discount: 0 },
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [{ planKey: "STARTER", monthlyPrice: 99, isCustom: false }],
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "STARTER",
      } as any);

      await service.activateManualSubscription(
        TENANT_ID,
        { plan: "STARTER", billingPeriodDays: 30, paymentMethod: "BANK_TRANSFER" } as any,
        ADMIN_ID,
      );

      expect(prisma.tenant.findUniqueOrThrow).toHaveBeenCalledTimes(1); // only the in-tx paying-set read
      expect(planTransition.prepare).not.toHaveBeenCalled();
      expect(planTransition.onPlanChange).not.toHaveBeenCalled();
    });

    it("activateManualSubscription: the plan being left falls back to Tenant.plan and the hook runs in the tx", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        plan: "PROFESSIONAL",
        status: "SUSPENDED",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { planKey: null, basePriceSnapshot: null, discount: 0 },
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [{ planKey: "STARTER", monthlyPrice: 99, isCustom: false }],
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "STARTER",
      } as any);

      await service.activateManualSubscription(
        TENANT_ID,
        { plan: "STARTER", billingPeriodDays: 30, paymentMethod: "BANK_TRANSFER" } as any,
        ADMIN_ID,
      );

      expect(planTransition.onPlanChange).toHaveBeenCalledTimes(1);
      expect(planTransition.invalidateCaches).toHaveBeenCalledWith(TENANT_ID, expect.anything());
      expect(planTransition.onPlanChange.mock.calls[0][1]).toMatchObject({
        tenantId: TENANT_ID,
        fromPlanKey: "SCALE", // Tenant.plan PROFESSIONAL -> planKeyFromEnum
        toPlanKey: "STARTER",
        toPlanVersionId: "v-9",
        actor: { id: ADMIN_ID },
      });
    });
  });

  describe("activateManualSubscription - auto-void of covered RouteFlow invoices (PR4a)", () => {
    const activateDto = {
      plan: "PROFESSIONAL",
      billingPeriodDays: 30,
      paymentMethod: "BANK_TRANSFER",
    } as any;

    beforeEach(() => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [{ planKey: "SCALE", monthlyPrice: 499, isCustom: false }],
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
    });

    it("voids the OPEN invoices the new window covers, in the activation transaction, tenant-scoped", async () => {
      const covered = {
        id: "inv-1",
        number: "RF-2026-0001",
        amount: 499,
        periodKey: "2026-10-10T00:00:00.000Z",
        periodStart: new Date(Date.now() + 3 * 86_400_000),
        periodEnd: new Date(Date.now() + 20 * 86_400_000),
      };
      (prisma as any).rfInvoice.findMany.mockResolvedValue([covered]);

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      const where = (prisma as any).rfInvoice.findMany.mock.calls.at(-1)[0].where;
      expect(where).toMatchObject({ tenantId: TENANT_ID, status: "OPEN" });
      // the overlap read: the recorded period [now, now+30d) is the window
      expect(where.periodStart.lt.getTime() - where.periodEnd.gt.getTime()).toBe(30 * 86_400_000);
      expect((prisma as any).rfInvoice.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: "inv-1", tenantId: TENANT_ID, status: "OPEN" },
        data: {
          status: "VOID",
          voidReason: expect.stringMatching(/^Covered by manual activation on \d{4}-\d{2}-\d{2}$/),
        },
      });
      // an activation void KEEPS the periodKey (period consumed; only the admin void renames it)
      expect((prisma as any).rfInvoice.updateMany.mock.calls[0][0].data).not.toHaveProperty(
        "periodKey",
      );
      const actions = (prisma as any).auditLog.create.mock.calls.map((c: any) => c[0].data.action);
      expect(actions).toEqual(expect.arrayContaining(["RF_INVOICE_VOIDED"]));
    });

    it("PIN 1 (service): with an OPEN invoice [P, P+30d) ahead, the period is written from P (not from now) and ends P+30d", async () => {
      const DAY = 86_400_000;
      const P = new Date(Date.now() + 3 * DAY);
      // 1st read = the window anchor (the earliest OPEN invoice); the 2nd = "is a PAID invoice in the way" (none)
      (prisma as any).rfInvoice.findFirst.mockResolvedValueOnce({ periodStart: P });
      (prisma as any).rfInvoice.findMany.mockResolvedValue([
        {
          id: "inv-1",
          number: "RF-2026-0001",
          amount: 499,
          periodKey: P.toISOString(),
          periodStart: P,
          periodEnd: new Date(P.getTime() + 30 * DAY),
        },
      ]);

      const out = await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      const anchor = (prisma as any).rfInvoice.findFirst.mock.calls[0][0];
      expect(anchor.where).toMatchObject({ tenantId: TENANT_ID, status: "OPEN" });
      expect(anchor.orderBy).toEqual({ periodStart: "asc" });
      const upsert = (prisma as any).tenantSubscription.upsert.mock.calls[0][0];
      for (const branch of [upsert.create, upsert.update]) {
        expect(branch.periodStart).toEqual(P);
        expect(branch.periodEnd).toEqual(new Date(P.getTime() + 30 * DAY));
      }
      // the void sees the SAME window, so the invoice is covered and voided
      const where = (prisma as any).rfInvoice.findMany.mock.calls.at(-1)[0].where;
      expect(where.periodStart.lt).toEqual(new Date(P.getTime() + 30 * DAY));
      expect(where.periodEnd.gt).toEqual(P);
      expect((prisma as any).rfInvoice.updateMany.mock.calls[0][0].data.status).toBe("VOID");
      expect(out.periodStart).toEqual(P);
      expect(out.periodEnd).toEqual(new Date(P.getTime() + 30 * DAY));
      const marker = (prisma as any).auditLog.create.mock.calls
        .map((c: any) => c[0].data)
        .find((d: any) => d.action === "TENANT_MANUAL_ACTIVATION_MARKER");
      expect(marker.meta.periodEnd).toBe(new Date(P.getTime() + 30 * DAY).toISOString());
      // M1: the marker's start is the ANCHORED start, never the click time
      expect(marker.meta.periodStart).toBe(P.toISOString());
      // ...and it carries the repeat guard's key plus what this activation settled
      expect(marker.meta).toMatchObject({
        paymentRef: activateDto.paymentRef ?? null,
        billingPeriodDays: 30,
        voidedInvoiceIds: ["inv-1"],
        flaggedInvoiceIds: [],
      });
    });

    it("M1 pin: the activation is clicked 10 days BEFORE the open invoice's period P -> marker.periodStart == P, the subscription row agrees", async () => {
      const DAY = 86_400_000;
      const P = new Date(Date.now() + 10 * DAY);
      (prisma as any).rfInvoice.findFirst.mockResolvedValueOnce({
        number: "RF-2026-0007",
        periodStart: P,
        periodEnd: new Date(P.getTime() + 30 * DAY),
      });

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      const marker = (prisma as any).auditLog.create.mock.calls
        .map((c: any) => c[0].data)
        .find((d: any) => d.action === "TENANT_MANUAL_ACTIVATION_MARKER");
      const upsert = (prisma as any).tenantSubscription.upsert.mock.calls[0][0];
      expect(marker.meta.periodStart).toBe(P.toISOString());
      expect(marker.meta.periodStart).toBe(upsert.update.periodStart.toISOString());
    });

    it("M2 pin (service): OPEN Aug, PAID Sep in the way of a 90-day window -> 409 ACTIVATION_OVERLAPS_PAID_PERIOD, nothing written", async () => {
      const DAY = 86_400_000;
      const aug = new Date(Date.now() - 2 * DAY);
      const sepStart = new Date(aug.getTime() + 31 * DAY);
      (prisma as any).rfInvoice.findFirst
        .mockResolvedValueOnce({
          number: "RF-AUG",
          periodStart: aug,
          periodEnd: new Date(aug.getTime() + 31 * DAY),
        })
        .mockResolvedValueOnce({
          number: "RF-SEP",
          periodStart: sepStart,
          periodEnd: new Date(sepStart.getTime() + 30 * DAY),
        });

      const err = await service
        .activateManualSubscription(TENANT_ID, { ...activateDto, billingPeriodDays: 90 }, ADMIN_ID)
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toMatchObject({
        code: "ACTIVATION_OVERLAPS_PAID_PERIOD",
        invoiceNumber: "RF-SEP",
        maxDays: 31,
      });
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect((prisma as any).rfInvoice.updateMany).not.toHaveBeenCalled();
      expect((prisma as any).auditLog.create).not.toHaveBeenCalled();
    });

    it("train S2 (money): an identical activation after a LAPSE is not a repeat - it books again", async () => {
      const DAY = 86_400_000;
      const start = new Date(Date.now() - 1000);
      (prisma as any).auditLog.findFirst.mockResolvedValueOnce({
        meta: {
          plan: activateDto.plan,
          paymentMethod: activateDto.paymentMethod,
          paymentRef: activateDto.paymentRef ?? null,
          billingPeriodDays: activateDto.billingPeriodDays,
          periodStart: start.toISOString(),
          periodEnd: new Date(start.getTime() + 30 * DAY).toISOString(),
        },
      });
      const baseFind = (prisma as any).tenant.findUniqueOrThrow.getMockImplementation();
      (prisma as any).tenant.findUniqueOrThrow.mockImplementation((args: any) =>
        args?.select?.status ? Promise.resolve({ status: "SUSPENDED" }) : baseFind?.(args),
      );

      const out: any = await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      expect(out?.repeated).not.toBe(true);
      expect((prisma as any).tenantSubscription.upsert).toHaveBeenCalled();
    });

    it("M3 pin (service): the same payment sent twice records ONE period and ONE marker - the repeat writes nothing", async () => {
      const DAY = 86_400_000;
      const start = new Date(Date.now() - 1000);
      (prisma as any).auditLog.findFirst.mockResolvedValueOnce({
        meta: {
          plan: activateDto.plan,
          paymentMethod: activateDto.paymentMethod,
          paymentRef: activateDto.paymentRef ?? null,
          billingPeriodDays: activateDto.billingPeriodDays,
          periodStart: start.toISOString(),
          periodEnd: new Date(start.getTime() + 30 * DAY).toISOString(),
        },
      });
      // the first click activated it: the tenant is ACTIVE under the lock (train S2: a repeat needs that)
      const baseFind = (prisma as any).tenant.findUniqueOrThrow.getMockImplementation();
      (prisma as any).tenant.findUniqueOrThrow.mockImplementation((args: any) =>
        args?.select?.status ? Promise.resolve({ status: "ACTIVE" }) : baseFind?.(args),
      );

      const out: any = await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      expect(out).toMatchObject({ repeated: true, periodStart: start });
      expect(out.periodEnd).toEqual(new Date(start.getTime() + 30 * DAY));
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect((prisma as any).rfInvoice.findMany).toHaveBeenCalledTimes(1); // what is paid, no overlap read
      expect((prisma as any).auditLog.create).not.toHaveBeenCalled();
      expect(auditLog).not.toHaveBeenCalled(); // no second TENANT_SUBSCRIPTION_ACTIVATED trail row
    });

    it("PIN 3 (service): with no OPEN invoice the period starts now and runs the activation length", async () => {
      const before = Date.now();
      const out = await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);
      const after = Date.now();

      expect(out.periodStart.getTime()).toBeGreaterThanOrEqual(before);
      expect(out.periodStart.getTime()).toBeLessThanOrEqual(after);
      expect(out.periodEnd.getTime() - out.periodStart.getTime()).toBe(30 * 86_400_000);
      const upsert = (prisma as any).tenantSubscription.upsert.mock.calls[0][0];
      expect(upsert.update.periodStart).toEqual(out.periodStart);
      expect(upsert.update.periodEnd).toEqual(out.periodEnd);
    });

    it("PIN (ended window): an OPEN invoice whose 30-day window already ended -> 409 ACTIVATION_PERIOD_ALREADY_ENDED, nothing written", async () => {
      const DAY = 86_400_000;
      const ended = new Date(Date.now() - 40 * DAY);
      const endedOn = new Date(ended.getTime() + 30 * DAY).toISOString().slice(0, 10);
      const invoiceEnd = new Date(ended.getTime() + 30 * DAY);
      (prisma as any).rfInvoice.findFirst.mockResolvedValue({
        number: "RF-2026-0042",
        periodStart: ended,
        periodEnd: invoiceEnd,
      });

      const err = await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID).then(
        () => null,
        (e: unknown) => e,
      );

      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getStatus()).toBe(409);
      expect((err as ConflictException).getResponse()).toEqual({
        code: "ACTIVATION_PERIOD_ALREADY_ENDED",
        message: `Invoice RF-2026-0042 (${ended.toISOString().slice(0, 10)} to ${invoiceEnd.toISOString().slice(0, 10)}) is still open and this payment's window ended on ${endedOn}. Mark it paid or void it in RouteFlow invoices, or activate for at least 41 days.`,
        invoiceNumber: "RF-2026-0042",
        endedOn,
        minDays: 41,
      });
      // refused before any write of the transaction
      expect(prisma.tenant.update).not.toHaveBeenCalled();
      expect((prisma as any).tenantSubscription.upsert).not.toHaveBeenCalled();
      expect((prisma as any).rfInvoice.findMany).toHaveBeenCalledTimes(1); // what is paid, no overlap read
      expect((prisma as any).rfInvoice.updateMany).not.toHaveBeenCalled();
      expect((prisma as any).auditLog.create).not.toHaveBeenCalled();
    });

    it("a void failure fails the activation (the transaction rolls back as one)", async () => {
      (prisma as any).rfInvoice.findMany.mockRejectedValue(new Error("void boom"));
      await expect(
        service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID),
      ).rejects.toThrow("void boom");
    });
  });

  // B557 (B551's mirror-image gap): activateManualSubscription() can move a tenant INTO
  // MrrService's paying set (status→ACTIVE + a resolved planKey) with no compensating
  // BillingEvent — the opposite direction of updateStatus()'s suspend-with-no-event gap, so
  // ledgerMrr under-counts relative to live mrr forever unless this books a matching +delta.
  describe("activateManualSubscription — B557 books a compensating delta on activation", () => {
    const activateDto = {
      plan: "PROFESSIONAL",
      billingPeriodDays: 30,
      paymentMethod: "BANK_TRANSFER",
    } as any;

    beforeEach(() => {
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [{ planKey: "SCALE", monthlyPrice: 499, isCustom: false }],
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "PROFESSIONAL",
      } as any);
    });

    it("B557 emits PLAN_CHANGED with a positive amountDelta when this moves a formerly-TRIAL tenant into the paying set", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "TRIAL",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: null,
      } as any);

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      // #2460 / SA-464 (supersedes REG-743-N5's "$0 run-rate" for the crossing): manual activation
      // is a PAID path, so the crossing snapshots the catalog price (no override) and books it.
      expect(billingEventService.emit).toHaveBeenCalledWith(
        TENANT_ID,
        "plan.changed",
        expect.objectContaining({ fromPlan: null, toPlan: "SCALE", externalActivation: true }),
        expect.objectContaining({ amountDelta: 499, actorId: ADMIN_ID }),
      );
    });

    // #2460 / SA-464: on the crossing the snapshot is REWRITTEN to what the tenant now pays
    // (override ?? the activated plan's catalog price) — a stale pre-existing snapshot from an
    // earlier plan is never what gets booked.
    it("B557 / SA-464 books the activated plan's price on the crossing, not a stale pre-existing snapshot", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "SUSPENDED",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { planKey: null, basePriceSnapshot: 349, discount: 0 },
      } as any);

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      expect(billingEventService.emit).toHaveBeenCalledWith(
        TENANT_ID,
        "plan.changed",
        expect.objectContaining({ fromPlan: null, toPlan: "SCALE" }),
        expect.objectContaining({ amountDelta: 499 }),
      );
      const upsertArg = (prisma as any).tenantSubscription.upsert.mock.calls.at(-1)[0];
      expect(upsertArg.update.basePriceSnapshot).toBe(499);
    });

    // P3b (pin, SA-277/B864 D2): same tenant row lock as updateTenantPriceOverride's :1451 —
    // it must run inside the tx, before the tx's own paying-set read (`before`, :952), so a
    // racing updateTenantPriceOverride() serializes on it. `prior` (:924) reads the same model
    // OUTSIDE the tx (for the plan-transition hook) and is expected to run before the lock.
    it("P3b: the tenant row lock runs inside the tx, before the paying-set read it gates", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "TRIAL",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: null,
      } as any);

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      const lockOrder = (prisma.$queryRaw as jest.Mock).mock.invocationCallOrder;
      const readOrder = (prisma.tenant.findUniqueOrThrow as jest.Mock).mock.invocationCallOrder;
      expect(lockOrder).toHaveLength(1);
      // prior (pre-tx, :924) then lock (:943) then before (in-tx, :952).
      expect(readOrder).toHaveLength(2);
      expect(lockOrder[0]).toBeGreaterThan(readOrder[0]);
      expect(lockOrder[0]).toBeLessThan(readOrder[1]);
    });

    // #2522 / SA-464f: this pin used to activate a paying GROWTH row onto SCALE and expect nothing;
    // a plan-switching renewal now rebases + books (the #2522 table). A SAME-plan renewal still
    // emits nothing.
    it("emits nothing when the tenant was already ACTIVE on the same plan (no crossing, no plan switch)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { planKey: "SCALE", basePriceSnapshot: 499, discount: 0 },
      } as any);

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      expect(billingEventService.emit).not.toHaveBeenCalled();
    });

    it("emits nothing for a non-PRODUCTION tenant (class already excludes it from live and ledger)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({ id: TENANT_ID, slug: "qa-1" } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "TRIAL",
        class: "TEST",
        deletedAt: null,
        subscription: null,
      } as any);

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      expect(billingEventService.emit).not.toHaveBeenCalled();
    });

    // B863 / SA-277: activateManualSubscription() never writes `cycle` in either upsert
    // branch, so a rolled-over external subscription has no cycle to roll by (billing-cron's
    // rollCycles() falls through to a 1-month default forever, regardless of the admin's
    // chosen billingPeriodDays). The write must derive MONTHLY/ANNUAL from billingPeriodDays.
    it("REG-B863-CYCLE 30 → MONTHLY", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "TRIAL",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: null,
      } as any);

      await service.activateManualSubscription(
        TENANT_ID,
        { ...activateDto, billingPeriodDays: 30 },
        ADMIN_ID,
      );

      const upsertArg = (prisma as any).tenantSubscription.upsert.mock.calls[0][0];
      expect(upsertArg.create.cycle).toBe("MONTHLY");
      expect(upsertArg.update.cycle).toBe("MONTHLY");
    });

    it("REG-B863-CYCLE 365 → ANNUAL", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "TRIAL",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: null,
      } as any);

      await service.activateManualSubscription(
        TENANT_ID,
        { ...activateDto, billingPeriodDays: 365 },
        ADMIN_ID,
      );

      const upsertArg = (prisma as any).tenantSubscription.upsert.mock.calls[0][0];
      expect(upsertArg.create.cycle).toBe("ANNUAL");
      expect(upsertArg.update.cycle).toBe("ANNUAL");
    });
  });

  // SA-668c residual / M-A: the manual activation hands a trial's unbilled self-serve add-ons to the pricing
  // helper — the wiring (which status/class/cycle it sees, which locks it takes) is what these pin; the helper's
  // own rules are in billing/manual-activation-addons.spec.ts and, on real Postgres, the override-activation DB spec.
  describe("activateManualSubscription — wiring to priceUnbilledAddonsOnActivation (SA-668c / M-A)", () => {
    const activateDto = {
      plan: "PROFESSIONAL",
      billingPeriodDays: 30,
      paymentMethod: "BANK_TRANSFER",
    } as any;
    let priceSpy: jest.SpyInstance;
    let lockSpy: jest.SpyInstance;

    beforeEach(() => {
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [{ planKey: "SCALE", monthlyPrice: 499, isCustom: false }],
        addonSkus: [{ sku: "CUSTOMER_PACK_100", name: "Customer pack (+100)", monthlyPrice: 50 }],
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "PROFESSIONAL",
      } as any);
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      (prisma as any).tenantAddon.findMany.mockResolvedValue([
        {
          sku: "CUSTOMER_PACK_100",
          addonKey: "CUSTOMER_PACK_100",
          quantity: 2,
          active: true,
          priceSnapshot: 0,
          stripeItemId: null,
          isComp: false,
        },
      ]);
      priceSpy = jest.spyOn(manualActivationAddons, "priceUnbilledAddonsOnActivation");
      priceSpy.mockResolvedValue([]);
      lockSpy = jest.spyOn(manualActivationAddons, "withAddonLocks");
      lockSpy.mockImplementation(async (_t: string, _s: readonly string[], fn: () => unknown) =>
        fn(),
      );
    });
    afterEach(() => {
      priceSpy.mockRestore();
      lockSpy.mockRestore();
    });

    const tenantBefore = (over: Record<string, unknown> = {}) =>
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        name: "Acme Foods",
        slug: "acme",
        status: "TRIAL",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: null,
        ...over,
      } as any);

    it("hands the helper the tx, the ledger, the status/class it read under the tenant lock, the cycle, plan, catalog and actor", async () => {
      tenantBefore();

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      expect(priceSpy).toHaveBeenCalledTimes(1);
      const [tx, events, args] = priceSpy.mock.calls[0];
      expect(tx).toBeDefined();
      expect(events).toBe(billingEventService);
      expect(args).toMatchObject({
        tenantId: TENANT_ID,
        tenantLabel: "Acme Foods",
        fromStatus: "TRIAL",
        tenantClass: "PRODUCTION",
        cycle: "MONTHLY",
        planKey: "SCALE",
        actorId: ADMIN_ID,
        catalogAddons: [expect.objectContaining({ sku: "CUSTOMER_PACK_100" })],
      });
    });

    it("MUST-A1: a lapsed trial reaches the helper as READ_ONLY + its readOnlyReason, read in the tx", async () => {
      tenantBefore({ status: "READ_ONLY", readOnlyReason: "trial_expired" });

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      expect(priceSpy.mock.calls[0][2]).toMatchObject({
        fromStatus: "READ_ONLY",
        readOnlyReason: "trial_expired",
      });
      // the in-tx `before` read selects it (it is read under the tenant row lock, with the status)
      const select = prisma.tenant.findUniqueOrThrow.mock.calls
        .map((c: any[]) => c[0]?.select)
        .find((x: any) => x?.status && x?.name);
      expect(select).toMatchObject({ status: true, readOnlyReason: true });
    });

    it("SHOULD: the ACTIVE write clears a stale readOnlyReason (as every other ACTIVE write does)", async () => {
      tenantBefore({ status: "READ_ONLY", readOnlyReason: "trial_expired" });

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      // the first CAS: the row LEAVING a non-ACTIVE state (the second only keeps an already-ACTIVE row's plan current)
      expect(prisma.tenant.updateMany.mock.calls[0]?.[0]).toMatchObject({
        where: { id: TENANT_ID, status: { not: "ACTIVE" } },
        data: { status: "ACTIVE", plan: "PROFESSIONAL", readOnlyReason: null },
      });
    });

    // SA-733r7 PR-B3 (r3 F4): activating a tenant that is paused for non-payment is an exit from payment_overdue:
    // the clock + pause clear in the same tx and Stripe's pause_collection is cleared AFTER the commit.
    it("PR-B3: activating a PAUSED tenant clears the dunning clock + pause in the tx, then pause_collection after commit", async () => {
      tenantBefore({ status: "READ_ONLY", readOnlyReason: "payment_overdue" });
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 }); // the ACTIVE write landed
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        pausedAt: new Date("2026-11-08T09:00:00.000Z"),
        stripeSubId: "sub_1",
      });
      const order: string[] = [];
      (prisma.$transaction as jest.Mock).mockImplementation(async (fn: any) => {
        const r = await fn({ ...prisma, tenantSubscription: (prisma as any).tenantSubscription });
        order.push("commit");
        return r;
      });
      dunning.clearPauseAfterCommit.mockImplementation(async () => {
        order.push("unpause");
      });

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      expect((prisma as any).tenantSubscription.updateMany).toHaveBeenCalledWith({
        where: { tenantId: TENANT_ID },
        data: { pastDueSince: null, pastDueInvoiceId: null, pausedAt: null },
      });
      expect(dunning.clearPauseAfterCommit).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        stripeSubId: "sub_1",
        exitAt: expect.any(Date),
      });
      expect(order).toEqual(["commit", "unpause"]);
    });

    it("PR-B3: activating a tenant that was never paused owes Stripe nothing", async () => {
      tenantBefore({ status: "TRIAL" });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue(null);
      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);
      expect(dunning.clearPauseAfterCommit).toHaveBeenCalledWith(null);
    });

    it("S4: the activation crossing reads only BILLABLE add-ons (a comp with a stale snapshot is never booked)", async () => {
      tenantBefore(); // a TRIAL: the crossing runs
      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);
      const crossingRead = (prisma as any).tenantAddon.findMany.mock.calls.find(
        (c: any[]) => c[0]?.select?.sku === true && c[0]?.select?.priceSnapshot === true,
      );
      expect(crossingRead?.[0].where).toEqual({ tenantId: TENANT_ID, active: true, isComp: false });
    });

    it("S3: the activation writes its billing MARKER row INSIDE the transaction (not only the best-effort post-commit trail)", async () => {
      tenantBefore();
      const order: string[] = [];
      (prisma.$transaction as jest.Mock).mockImplementation(async (fn: any) => {
        order.push("tx-open");
        const r = await fn({ ...prisma, tenantSubscription: (prisma as any).tenantSubscription });
        order.push("tx-commit");
        return r;
      });
      (prisma as any).auditLog.create.mockImplementation(async () => {
        order.push("marker");
        return {};
      });
      auditLog.mockImplementation(async () => {
        order.push("trail");
      });

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      expect(order).toEqual(["tx-open", "marker", "tx-commit", "trail"]);
      const [{ data }] = (prisma as any).auditLog.create.mock.calls[0];
      expect(data).toMatchObject({
        tenantId: TENANT_ID,
        userId: ADMIN_ID,
        action: "TENANT_MANUAL_ACTIVATION_MARKER",
        entityType: "tenant",
        entityId: TENANT_ID,
        meta: expect.objectContaining({
          platformAdmin: true,
          paymentMethod: "BANK_TRANSFER",
          cycle: "MONTHLY",
          // the activation's OWN unsnapped period, for the catch-up's paid-coverage check (SA r-note 10-11)
          periodStart: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
          periodEnd: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        }),
      });
      const m = data.meta as { periodStart: string; periodEnd: string };
      expect(new Date(m.periodEnd).getTime() - new Date(m.periodStart).getTime()).toBe(
        activateDto.billingPeriodDays * 24 * 60 * 60 * 1000,
      );
      // the post-commit trail row is a different action: it is never the marker
      expect(auditLog.mock.calls[0][0]).toMatchObject({ action: "TENANT_SUBSCRIPTION_ACTIVATED" });
    });

    it("S3: a failing marker write rolls the activation back (the marker exists exactly when the activation does)", async () => {
      tenantBefore();
      (prisma as any).auditLog.create.mockRejectedValueOnce(new Error("db down"));
      await expect(
        service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID),
      ).rejects.toThrow("db down");
      expect(auditLog).not.toHaveBeenCalled(); // no post-commit trail for an activation that never committed
    });

    // SA-1332 R1 (5): a manual activation ends a pending bank-debit link in its own transaction. The LINKED row here is
    // the shape the checkout writer leaves (billing.service.spec.ts drives that writer itself).
    describe("SA-1332: a staff activation ends a link-pending checkout", () => {
      const LINKED_AT = new Date("2026-11-20T10:00:00.000Z");
      /** An in-memory trail behind the transaction's audit client: what a write leaves, a read sees. */
      function trail(seed: Array<Record<string, unknown>>) {
        const rows = [...seed];
        let tick = 0;
        (prisma as any).auditLog.create.mockImplementation(async ({ data }: any) => {
          rows.push({ ...data, createdAt: new Date(Date.now() + ++tick) });
          return {};
        });
        (prisma as any).auditLog.findFirst.mockImplementation(
          async ({ where }: any) =>
            rows
              .filter(
                (r) =>
                  r.entityId === where.entityId &&
                  r.action === where.action &&
                  (where.entityType === undefined || r.entityType === where.entityType),
              )
              .sort((a: any, b: any) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
        );
        return rows;
      }
      const linkedRow = {
        tenantId: TENANT_ID,
        entityType: STRIPE_CHECKOUT_LINK_ENTITY,
        entityId: "sub_acme",
        action: STRIPE_CHECKOUT_LINKED_ACTION,
        meta: { sessionId: "cs_acme", pick: null, trialAtLink: true },
        createdAt: LINKED_AT,
      };

      it("a pending link is UNLINKED in the activation's transaction, and is no longer pending", async () => {
        tenantBefore({
          subscription: {
            stripeSubId: "sub_acme",
            planKey: null,
            basePriceSnapshot: null,
            discount: 0,
          },
        });
        const rows = trail([linkedRow]);
        expect(
          await isLinkPending(
            { auditLog: (prisma as any).auditLog } as never,
            TENANT_ID,
            "sub_acme",
          ),
        ).toBe(true);

        await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

        const unlinked = rows.filter((r) => r.action === STRIPE_CHECKOUT_UNLINKED_ACTION);
        expect(unlinked).toHaveLength(1);
        expect(unlinked[0]).toMatchObject({
          tenantId: TENANT_ID,
          entityType: STRIPE_CHECKOUT_LINK_ENTITY,
          entityId: "sub_acme",
          meta: { reason: "manual_activation" },
        });
        expect(
          await isLinkPending(
            { auditLog: (prisma as any).auditLog } as never,
            TENANT_ID,
            "sub_acme",
          ),
        ).toBe(false);
      });

      it("a subscription that is not link-pending (a legacy row, or none) writes no UNLINKED row", async () => {
        tenantBefore({
          subscription: {
            stripeSubId: "sub_acme",
            planKey: null,
            basePriceSnapshot: null,
            discount: 0,
          },
        });
        const rows = trail([]);
        await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);
        expect(rows.filter((r) => r.action === STRIPE_CHECKOUT_UNLINKED_ACTION)).toHaveLength(0);

        tenantBefore({ subscription: null });
        const none = trail([linkedRow]);
        await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);
        expect(none.filter((r) => r.action === STRIPE_CHECKOUT_UNLINKED_ACTION)).toHaveLength(0);
      });
    });

    it("an ANNUAL activation (365 days) tells the helper the cycle is ANNUAL", async () => {
      tenantBefore();
      await service.activateManualSubscription(
        TENANT_ID,
        { ...activateDto, billingPeriodDays: 365 },
        ADMIN_ID,
      );
      expect(priceSpy.mock.calls[0][2]).toMatchObject({ cycle: "ANNUAL" });
    });

    it("passes the status as it stands in the tx — an ACTIVE tenant's renewal reaches the helper as ACTIVE (which prices nothing)", async () => {
      tenantBefore({ status: "ACTIVE", subscription: { planKey: "SCALE" } });
      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);
      expect(priceSpy.mock.calls[0][2]).toMatchObject({ fromStatus: "ACTIVE" });
    });

    it("a non-PRODUCTION class is passed through (the helper writes no notice for it)", async () => {
      tenantBefore({ class: "DEMO" });
      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);
      expect(priceSpy.mock.calls[0][2]).toMatchObject({ tenantClass: "DEMO" });
    });

    it("takes the add-on billing locks for the unbilled self-serve SKUs BEFORE the transaction, and the tenant row lock inside it", async () => {
      tenantBefore();
      const order: string[] = [];
      lockSpy.mockImplementation(async (t: string, skus: readonly string[], fn: () => unknown) => {
        order.push(`locks:${t}:${skus.join(",")}`);
        return fn();
      });
      (prisma.$transaction as jest.Mock).mockImplementation((fn: any) => {
        order.push("tx");
        return fn({ ...prisma, tenantSubscription: (prisma as any).tenantSubscription });
      });
      priceSpy.mockImplementation(async () => {
        order.push("price");
        return [];
      });

      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);

      expect(order).toEqual([`locks:${TENANT_ID}:CUSTOMER_PACK_100`, "tx", "price"]);
    });

    it("no unbilled self-serve add-on: the helper is not called and no lock is taken", async () => {
      tenantBefore();
      (prisma as any).tenantAddon.findMany.mockResolvedValue([]);
      await service.activateManualSubscription(TENANT_ID, activateDto, ADMIN_ID);
      expect(priceSpy).not.toHaveBeenCalled();
      expect(lockSpy).toHaveBeenCalledWith(TENANT_ID, [], expect.any(Function));
    });
  });

  // R18: both admin write paths mirror the tenant into the house tenant's CRM, best-effort —
  // a mirror failure must never fail the admin action (T13-10, T13-11).
  describe("tenant mirror call sites (R18)", () => {
    it("T13-10 createTenant() mirrors the new tenant once and survives a rejecting upsert", async () => {
      prisma.tenant.findUnique.mockResolvedValue(null); // slug not taken
      prisma.user.findFirst.mockResolvedValue(null);
      prisma.tenant.create.mockImplementation((args: any) =>
        Promise.resolve({ id: TENANT_ID, ...args.data }),
      );
      prisma.user.create.mockResolvedValue({ id: "admin-1" } as any);
      tenantMirror.upsert.mockRejectedValue(new Error("no house tenant configured"));
      // Merge note (feat/lite-plan × master): R1.8's catalog guard didn't exist on master when
      // this test was written — createTenant() now validates the (default STARTER) plan against
      // the published catalog before anything else, so this needs a satisfying mock too.
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-1",
        definitions: [{ planKey: "STARTER" }],
      } as any);

      const result = await service.createTenant({
        slug: "acme-wholesale",
        businessName: "Acme Wholesale",
        adminEmail: "owner@acme.example.com",
        adminUsername: "acme_owner",
        timezone: "America/Chicago",
      } as any);

      expect(result.id).toBe(TENANT_ID);
      expect(tenantMirror.upsert).toHaveBeenCalledTimes(1);
      expect(tenantMirror.upsert).toHaveBeenCalledWith(TENANT_ID);
    });

    it("T13-11 updateTenantConfig() mirrors the tenant once and survives a rejecting upsert", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        class: "PRODUCTION",
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "STARTER",
        subscription: null,
      } as any);
      tenantMirror.upsert.mockRejectedValue(new Error("no house tenant configured"));

      const tenant = await service.updateTenantConfig(
        TENANT_ID,
        { businessName: "Acme Wholesale" } as any,
        ADMIN_ID,
      );

      expect(tenant.id).toBe(TENANT_ID);
      expect(tenantMirror.upsert).toHaveBeenCalledTimes(1);
      expect(tenantMirror.upsert).toHaveBeenCalledWith(TENANT_ID);
    });

    // SA-1067 Z2: a row-less tenant's first config save must not store the column default (New York) as if chosen.
    describe("SA-1067 Z-5/Z-6: the zone of a config row created by this save", () => {
      const seen = async (dto: Record<string, unknown>) => {
        prisma.tenant.findUnique.mockResolvedValue({
          class: "PRODUCTION",
          id: TENANT_ID,
          slug: "acme",
          status: "ACTIVE",
          plan: "STARTER",
          subscription: null,
        } as any);
        await service.updateTenantConfig(TENANT_ID, dto as any, ADMIN_ID);
        return (prisma.tenantConfig.upsert as jest.Mock).mock.calls[0][0];
      };

      it("Z-5: no zone in the dto creates the row on UTC, and the update never touches the zone", async () => {
        const call = await seen({ city: "Austin" });
        expect(call.create).toMatchObject({ tenantId: TENANT_ID, timezone: "UTC", city: "Austin" });
        expect(call.update).toEqual({ city: "Austin" });
      });

      it("Z-6: a real zone in the dto wins over the fallback", async () => {
        const call = await seen({ city: "Austin", timezone: "America/Chicago" });
        expect(call.create.timezone).toBe("America/Chicago");
      });
    });
  });

  describe("updateTenantClass", () => {
    it("updates the class, writes an audit row, and emits a BillingEvent when leaving PRODUCTION", async () => {
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({ id: TENANT_ID, slug: "acme", class: "TEST" } as any);

      await service.updateTenantClass(
        TENANT_ID,
        { class: "TEST", reason: "reclassified as QA" } as any,
        ADMIN_ID,
      );

      expect(prisma.tenant.update).toHaveBeenCalledWith({
        where: { id: TENANT_ID },
        data: { class: "TEST" },
        select: { id: true, slug: true, class: true },
      });
      expect(auditLog).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: TENANT_ID,
          userId: ADMIN_ID,
          action: AdminAuditAction.TENANT_CLASS_CHANGED,
        }),
      );
      expect(billingEventService.emit).toHaveBeenCalledWith(
        TENANT_ID,
        "tenant.class_changed",
        expect.objectContaining({ from: "PRODUCTION", to: "TEST", reason: "reclassified as QA" }),
        expect.objectContaining({ actorId: ADMIN_ID }),
      );
    });

    // #2045 (1): the class the PRODUCTION-boundary decision is made from must be read UNDER the
    // Tenant lock — read before it, a concurrent class flip committing in between would make this
    // call book (or skip) the class_changed rebase against a stale class.
    it("#2045: reads the tenant's class AFTER taking the Tenant row lock, inside the tx", async () => {
      const order: string[] = [];
      (prisma.$queryRaw as jest.Mock).mockImplementation(async (strings: TemplateStringsArray) => {
        if (/FROM "Tenant" WHERE id = \? FOR UPDATE/.test(Array.from(strings).join("?")))
          order.push("tenant-lock");
        return [];
      });
      prisma.tenant.findUniqueOrThrow.mockImplementation((async () => {
        order.push("read-class");
        return { id: TENANT_ID, slug: "acme", class: "PRODUCTION" };
      }) as any);
      prisma.tenant.update.mockResolvedValue({ id: TENANT_ID, slug: "acme", class: "TEST" } as any);

      await service.updateTenantClass(
        TENANT_ID,
        { class: "TEST", reason: "reclassified as QA" } as any,
        ADMIN_ID,
      );

      expect(order.indexOf("tenant-lock")).toBeGreaterThanOrEqual(0);
      expect(order.indexOf("read-class")).toBeGreaterThan(order.indexOf("tenant-lock"));
    });

    it("does not emit a BillingEvent when moving between two non-PRODUCTION classes", async () => {
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        id: TENANT_ID,
        slug: "qa-1",
        class: "TEST",
      } as any);
      prisma.tenant.update.mockResolvedValue({ id: TENANT_ID, slug: "qa-1", class: "DEMO" } as any);

      await service.updateTenantClass(
        TENANT_ID,
        { class: "DEMO", reason: "repurposed for sales demo" } as any,
        ADMIN_ID,
      );

      expect(billingEventService.emit).not.toHaveBeenCalled();
    });

    it("SA-140 item 2: entering PRODUCTION books a compensating delta = live priceTenant() minus the pre-existing ledger sum, priced with tx AFTER the class write", async () => {
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "DEMO",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      (prisma as any).billingEvent = {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amountDelta: 150 } }),
      };
      mrrService.priceTenant.mockResolvedValue(59);

      await service.updateTenantClass(
        TENANT_ID,
        { class: "PRODUCTION", reason: "reclassified as a real customer" } as any,
        ADMIN_ID,
      );

      // priced through tx (the SAME mock object the transaction body operates on), not
      // this.prisma directly — the whole point of the fix (SA-140: a call outside tx would
      // still see the OLD class under read-committed isolation and silently return 0).
      expect(mrrService.priceTenant).toHaveBeenCalledWith(TENANT_ID, expect.anything());
      expect(billingEventService.emit).toHaveBeenCalledWith(
        TENANT_ID,
        "tenant.class_changed",
        expect.objectContaining({ from: "DEMO", to: "PRODUCTION" }),
        expect.objectContaining({ amountDelta: -91 }), // 59 − 150
      );
    });

    it("SA-140 item 2: entering PRODUCTION with no pre-existing ledger history books the live contribution alone", async () => {
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        id: TENANT_ID,
        slug: "fresh",
        class: "TEST",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "fresh",
        class: "PRODUCTION",
      } as any);
      (prisma as any).billingEvent = {
        aggregate: jest.fn().mockResolvedValue({ _sum: { amountDelta: null } }),
      };
      mrrService.priceTenant.mockResolvedValue(249);

      await service.updateTenantClass(TENANT_ID, { class: "PRODUCTION" } as any, ADMIN_ID);

      expect(billingEventService.emit).toHaveBeenCalledWith(
        TENANT_ID,
        "tenant.class_changed",
        expect.anything(),
        expect.objectContaining({ amountDelta: 249 }),
      );
    });

    it("rejects and leaves nothing else applied when the BillingEvent emit throws", async () => {
      // The tenant update and the emit run inside one this.prisma.$transaction(async (tx) =>
      // ...) — an emit failure must reject the whole call so a class flip that crosses the
      // PRODUCTION boundary never lands without its BillingEvent. This mock's $transaction
      // (beforeEach) just invokes the callback directly against a shared `tx`, so real
      // Postgres rollback isn't exercised here — what IS provable at this layer is that the
      // rejection propagates out of updateTenantClass and that recordAdminAction (which runs
      // only AFTER the transaction settles) never fires, i.e. nothing after the throw executes.
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({ id: TENANT_ID, slug: "acme", class: "TEST" } as any);
      billingEventService.emit.mockRejectedValue(new Error("billing event emit failed"));

      await expect(
        service.updateTenantClass(
          TENANT_ID,
          { class: "TEST", reason: "reclassified as QA" } as any,
          ADMIN_ID,
        ),
      ).rejects.toThrow("billing event emit failed");

      expect(auditLog).not.toHaveBeenCalled();
    });
  });

  // #2460 (SA-464 (1), tier 1): manual activation is a PAID path (owner 09-24), so a crossing INTO
  // the paying set writes basePriceSnapshot = priceOverrideMonthly ?? catalog price in the same tx
  // and books that contribution. A renewal of an already-paying row writes no snapshot and books
  // nothing (legacy pilots keep NULL). Free is an explicit override 0 — never NULL.
  describe("#2460 activateManualSubscription snapshots the price on a crossing into paying", () => {
    const activate = () =>
      service.activateManualSubscription(
        TENANT_ID,
        { plan: "STARTER", billingPeriodDays: 30, paymentMethod: "ZELLE" } as any,
        ADMIN_ID,
      );
    const setup = (status: string, sub: Record<string, unknown> | null) => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status,
        class: "PRODUCTION",
        deletedAt: null,
        subscription: sub,
      } as any);
      (prisma as any).tenantAddon.findMany.mockResolvedValue([]);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [{ planKey: "STARTER", monthlyPrice: 99, isCustom: false }],
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "STARTER",
      } as any);
    };
    const upsertArg = () => (prisma as any).tenantSubscription.upsert.mock.calls.at(-1)[0];
    const planDeltas = () =>
      billingEventService.emit.mock.calls
        .filter((c: any) => c[1] === "plan.changed")
        .map((c: any) => c[3]?.amountDelta);

    it("a TRIAL catalog tenant: snapshot = the catalog price (create AND update), books +99", async () => {
      setup("TRIAL", {
        planKey: null,
        basePriceSnapshot: null,
        discount: 0,
        priceOverrideMonthly: null,
      });
      await activate();
      expect(upsertArg().create.basePriceSnapshot).toBe(99);
      expect(upsertArg().update.basePriceSnapshot).toBe(99);
      expect(planDeltas()).toEqual([99]);
    });

    it("a tenant with no subscription row yet: snapshot = the catalog price, books +99", async () => {
      setup("TRIAL", null);
      await activate();
      expect(upsertArg().create.basePriceSnapshot).toBe(99);
      expect(planDeltas()).toEqual([99]);
    });

    it("a negotiated override wins: snapshot = the override, books the override", async () => {
      setup("TRIAL", {
        planKey: "STARTER",
        basePriceSnapshot: 150,
        discount: 0,
        priceOverrideMonthly: 150,
      });
      await activate();
      expect(upsertArg().update.basePriceSnapshot).toBe(150);
      expect(planDeltas()).toEqual([150]);
    });

    it("free = an explicit override 0: snapshot 0, books Δ0", async () => {
      setup("TRIAL", {
        planKey: "STARTER",
        basePriceSnapshot: 0,
        discount: 0,
        priceOverrideMonthly: 0,
      });
      await activate();
      expect(upsertArg().update.basePriceSnapshot).toBe(0);
      expect(planDeltas()).toEqual([0]);
    });

    it("a lapsed (READ_ONLY) tenant re-activated books the price once", async () => {
      setup("READ_ONLY", {
        planKey: "GROWTH",
        basePriceSnapshot: 249,
        discount: 0,
        priceOverrideMonthly: null,
      });
      await activate();
      expect(upsertArg().update.basePriceSnapshot).toBe(99);
      expect(planDeltas()).toEqual([99]);
    });

    it("renewing an already-ACTIVE row writes NO snapshot and books nothing (legacy NULL stays NULL)", async () => {
      setup("ACTIVE", {
        planKey: "STARTER",
        basePriceSnapshot: null,
        discount: 0,
        priceOverrideMonthly: null,
      });
      await activate();
      expect(upsertArg().update).not.toHaveProperty("basePriceSnapshot");
      expect(upsertArg().create).not.toHaveProperty("basePriceSnapshot");
      expect(planDeltas()).toEqual([]);
    });
  });
  // #2522 (SA-464f, extends SA-464 (1), tier 1): a renewal of an already-paying row that also
  // changes planKey is a ranked plan change — the one invariant applies as in upgrade()/updatePlan:
  // snapshot = override ?? the NEW plan's catalog price, Δ = newBase − (stored snapshot ?? 0), in
  // the same tx. Same-plan renewal still writes nothing; a crossing keeps SA-464 (1).
  describe("#2522 activateManualSubscription plan-switch on an already-paying row", () => {
    const setup = (status: string, sub: Record<string, unknown>) => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status,
        class: "PRODUCTION",
        deletedAt: null,
        subscription: { discount: 0, ...sub },
      } as any);
      (prisma as any).tenantAddon.findMany.mockResolvedValue([]);
      planCatalogService.getPublishedVersion.mockResolvedValue({
        id: "v-9",
        definitions: [
          { planKey: "STARTER", monthlyPrice: 99, isCustom: false },
          { planKey: "GROWTH", monthlyPrice: 249, isCustom: false },
        ],
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "ACTIVE",
        plan: "GROWTH",
      } as any);
    };
    const activate = (plan: string) =>
      service.activateManualSubscription(
        TENANT_ID,
        { plan, billingPeriodDays: 30, paymentMethod: "ZELLE" } as any,
        ADMIN_ID,
      );
    const upsertUpdate = () =>
      (prisma as any).tenantSubscription.upsert.mock.calls.at(-1)[0].update;
    const planDeltas = () =>
      billingEventService.emit.mock.calls
        .filter((c: any) => c[1] === "plan.changed")
        .map((c: any) => c[3]?.amountDelta);

    // [path, status, stored planKey, stored snapshot, override, target plan, expected snapshot
    //  write (undefined = none), expected plan.changed deltas]
    it.each([
      ["crossing × catalog", "TRIAL", "STARTER", 99, null, "GROWTH", 249, [249]],
      ["crossing × override", "TRIAL", "STARTER", 150, 150, "GROWTH", 150, [150]],
      ["crossing × NULL", "TRIAL", "STARTER", null, null, "GROWTH", 249, [249]],
      ["same-plan × catalog", "ACTIVE", "GROWTH", 249, null, "GROWTH", undefined, []],
      ["same-plan × override", "ACTIVE", "GROWTH", 150, 150, "GROWTH", undefined, []],
      ["same-plan × NULL", "ACTIVE", "GROWTH", null, null, "GROWTH", undefined, []],
      ["plan-switch × catalog (up)", "ACTIVE", "STARTER", 99, null, "GROWTH", 249, [150]],
      ["plan-switch × catalog (down)", "ACTIVE", "GROWTH", 249, null, "STARTER", 99, [-150]],
      ["plan-switch × override", "ACTIVE", "STARTER", 150, 150, "GROWTH", 150, [0]],
      ["plan-switch × NULL (self-heals)", "ACTIVE", "STARTER", null, null, "GROWTH", 249, [249]],
    ] as const)(
      "%s",
      async (_label, status, planKey, snapshot, override, target, expectedSnap, deltas) => {
        setup(status, { planKey, basePriceSnapshot: snapshot, priceOverrideMonthly: override });
        await activate(target);
        if (expectedSnap === undefined)
          expect(upsertUpdate()).not.toHaveProperty("basePriceSnapshot");
        else expect(upsertUpdate().basePriceSnapshot).toBe(expectedSnap);
        expect(planDeltas()).toEqual(deltas);
      },
    );

    // #2570 (the lead's nit on #2568): round every monetary write — a 3dp negotiated fee is written
    // and booked at cents, on the plan-switch and on the crossing alike.
    it.each([
      ["a plan-switch", "ACTIVE", 100, 123.46 - 100],
      ["a crossing", "TRIAL", null, 123.46],
    ])(
      "#2570: %s writes and books a 3dp override rounded to cents",
      async (_l, status, stored, delta) => {
        setup(status, {
          planKey: "STARTER",
          basePriceSnapshot: stored,
          priceOverrideMonthly: 123.456,
        });
        await activate("GROWTH");
        expect(upsertUpdate().basePriceSnapshot).toBe(123.46);
        expect(planDeltas()).toEqual([Math.round(delta * 100) / 100]);
      },
    );

    it("the plan-switch books in the SAME tx as the snapshot write", async () => {
      setup("ACTIVE", { planKey: "STARTER", basePriceSnapshot: 99, priceOverrideMonthly: null });
      await activate("GROWTH");
      const call = billingEventService.emit.mock.calls.find((c: any) => c[1] === "plan.changed")!;
      expect(call[3].tx).toBeDefined();
      expect(call[2]).toMatchObject({ fromPlan: "STARTER", toPlan: "GROWTH" });
    });
  });

  // ─── SA-733r7 fold: the B1 admin plan change is a plan-mutation entry point too ─────────────────────────────
  describe("PR-B3 fold: updatePlan (B1 admin plan change) is refused while an invoice is owed", () => {
    const saved = process.env.BILLING_PAUSE_MODE;
    afterEach(() => {
      if (saved === undefined) delete process.env.BILLING_PAUSE_MODE;
      else process.env.BILLING_PAUSE_MODE = saved;
    });
    const owed = () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
        status: "READ_ONLY",
        readOnlyReason: "payment_overdue",
        class: "PRODUCTION",
        deletedAt: null,
      } as any);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        pastDueInvoiceId: "in_1",
      });
    };

    it("a READ_ONLY tenant with an owed invoice: 409 PAYMENT_OVERDUE (with the pay link), nothing written, in every mode", async () => {
      for (const mode of ["dark", "enforced"]) {
        process.env.BILLING_PAUSE_MODE = mode;
        owed();
        const err = await service
          .updatePlan(TENANT_ID, { plan: "SCALE" } as any, ADMIN_ID)
          .catch((e) => e);
        expect(err).toBeInstanceOf(ConflictException);
        expect((err as ConflictException).getResponse()).toMatchObject({
          code: "PAYMENT_OVERDUE",
          hosted_invoice_url: "https://pay.example.test/i/in_1",
        });
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(billingEventService.emit).not.toHaveBeenCalled();
      }
    });

    it("an ACTIVE tenant in enforced is refused too; in dark it is allowed through with a would-refuse log naming admin_plan_change", async () => {
      process.env.BILLING_PAUSE_MODE = "enforced";
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
        status: "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
      } as any);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        pastDueInvoiceId: "in_1",
      });
      const err = await service
        .updatePlan(TENANT_ID, { plan: "SCALE" } as any, ADMIN_ID)
        .catch((e) => e);
      expect((err as ConflictException).getResponse()).toMatchObject({ code: "PAYMENT_OVERDUE" });

      process.env.BILLING_PAUSE_MODE = "dark";
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        pastDueInvoiceId: "in_1",
      });
      const warn = jest.spyOn((service as any).logger, "warn").mockImplementation(() => undefined);
      const out = await service
        .updatePlan(TENANT_ID, { plan: "SCALE" } as any, ADMIN_ID)
        .catch((e) => e);
      // not refused by the guard (it then trips on this harness's bare catalog stubs, which is the point)
      expect(out instanceof ConflictException ? (out.getResponse() as any).code : null).not.toBe(
        "PAYMENT_OVERDUE",
      );
      expect(
        warn.mock.calls.some((c: any[]) =>
          String(c[0]).startsWith(
            `billing.dunning.would_refuse code=PAYMENT_OVERDUE tenant=${TENANT_ID} entryPoint=admin_plan_change`,
          ),
        ),
      ).toBe(true);
    });
  });

  describe("PR-B3 fold: leaving a pause by any admin route clears payment_overdue and the Stripe pause", () => {
    it("extendTrial from a pause also nulls readOnlyReason (it writes TRIAL outside the ACTIVE helper)", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "TRIAL",
        trialEndsAt: new Date("2026-11-01T00:00:00.000Z"),
      } as any);
      prisma.tenant.updateMany.mockResolvedValue({ count: 1 });
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        catchupState: null,
        pausedAt: new Date("2026-11-08T09:00:00.000Z"),
        stripeSubId: "sub_1",
      });
      await service.extendTrial(TENANT_ID, 14, ADMIN_ID);
      expect(prisma.tenant.updateMany.mock.calls[0][0].data).toMatchObject({
        status: "TRIAL",
        readOnlyReason: null,
      });
    });

    it("updateStatus to SUSPENDED on a PAUSED tenant clears local pausedAt (and payment_overdue) and unpauses Stripe after commit; the owed marker stays", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "SUSPENDED",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        plan: "STARTER",
        status: "READ_ONLY",
        readOnlyReason: "payment_overdue",
        class: "PRODUCTION",
        deletedAt: null,
        subscription: null,
      } as any);
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue({
        pausedAt: new Date("2026-11-08T09:00:00.000Z"),
        stripeSubId: "sub_1",
      });
      await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);
      expect(prisma.tenant.update).toHaveBeenCalledWith({
        where: { id: TENANT_ID },
        // SA-832 / 453: an admin SUSPENDED is stamped admin_set (it replaces the cleared payment_overdue)
        data: { status: "SUSPENDED", readOnlyReason: "admin_set" },
      });
      // only pausedAt is cleared: the clock / marker stay (the invoice is still owed)
      expect((prisma as any).tenantSubscription.updateMany).toHaveBeenCalledWith({
        where: { tenantId: TENANT_ID },
        data: { pausedAt: null },
      });
      expect(dunning.clearPauseAfterCommit).toHaveBeenCalledWith({
        tenantId: TENANT_ID,
        stripeSubId: "sub_1",
        exitAt: expect.any(Date),
      });
    });

    it("updateStatus on a tenant that was NOT paused for payment touches no subscription row and unpauses nothing", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
      prisma.tenant.update.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        status: "SUSPENDED",
      } as any);
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        status: "ACTIVE",
        readOnlyReason: null,
        class: "PRODUCTION",
        deletedAt: null,
        subscription: null,
      } as any);
      await service.updateStatus(TENANT_ID, { status: "SUSPENDED" } as any, ADMIN_ID);
      expect(prisma.tenant.update).toHaveBeenCalledWith({
        where: { id: TENANT_ID },
        data: { status: "SUSPENDED", readOnlyReason: "admin_set" },
      });
      expect((prisma as any).tenantSubscription.updateMany).not.toHaveBeenCalled();
      expect(dunning.clearPauseAfterCommit).toHaveBeenCalledWith(null);
    });
  });

  describe("W-2978: getTenantPricing names a scheduled move", () => {
    const at = new Date("2027-01-23T12:00:00.000Z");
    const read = async (sub: Record<string, unknown> | null, move?: jest.Mock) => {
      (platformPricingService as any).resolveScheduledMove = move ?? jest.fn();
      (prisma as any).tenantSubscription.findUnique.mockResolvedValue(
        sub && { tenant: { plan: "GROWTH" }, ...sub },
      );
      return ((await service.getTenantPricing(TENANT_ID)) as any).scheduled;
    };
    const armed = { downgradeToPlanKey: "STARTER", downgradeEffectiveAt: at };

    it("package, price and date", async () => {
      const move = jest.fn().mockResolvedValue({ planKey: "STARTER", monthly: 99 });
      expect(await read(armed, move)).toEqual({
        planKey: "STARTER",
        monthly: 99,
        effectiveAt: at,
      });
    });

    it("a price that can't be resolved is null, never an error", async () => {
      const move = jest.fn().mockRejectedValue(new BadRequestException("no price"));
      expect(await read(armed, move)).toEqual({
        planKey: "STARTER",
        monthly: null,
        effectiveAt: at,
      });
    });

    it.each([
      ["no subscription row", null],
      ["nothing scheduled", { downgradeToPlanKey: null, downgradeEffectiveAt: null }],
      ["a target with no date", { downgradeToPlanKey: "STARTER", downgradeEffectiveAt: null }],
    ])("%s: null", async (_n, sub) => {
      expect(await read(sub)).toBeNull();
    });
  });

  // W-2967: a payment that names no plan must not move the business's package or its price list.
  describe("W-2967: activateManualSubscription with no plan keeps the business's own package", () => {
    const noPlan = { billingPeriodDays: 30, paymentMethod: "BANK_TRANSFER" } as any;
    const sku = (code: string, monthlyPrice = 25) => ({ sku: code, name: code, monthlyPrice });
    const def = (planKey: string, monthlyPrice: number) => ({ planKey, monthlyPrice });
    const newest = {
      id: "v-new",
      definitions: [def("STARTER", 99), def("GROWTH", 299), def("SCALE", 599)],
      addonSkus: [sku("CUSTOMER_PACK_100", 50), sku("FORECASTING")],
    };
    // the older list spells GROWTH the legacy way and predates FORECASTING
    const older = {
      id: "v-old",
      definitions: [def("STARTER", 79), def("TEAM", 249)],
      addonSkus: [sku("CUSTOMER_PACK_100", 10)],
    };
    let versionFor: jest.Mock;

    const business = (over: Record<string, unknown> = {}) =>
      prisma.tenant.findUniqueOrThrow.mockResolvedValue({
        name: "Acme Foods",
        slug: "acme",
        status: "ACTIVE",
        class: "PRODUCTION",
        deletedAt: null,
        plan: "GROWTH",
        planVersionId: "v-old",
        subscription: {
          planKey: "GROWTH",
          planVersionId: "v-old",
          basePriceSnapshot: 249,
          discount: 0,
        },
        ...over,
      } as any);
    const written = () => (prisma as any).tenantSubscription.upsert.mock.calls[0][0].update;
    const pinned = () =>
      (prisma as any).tenantSubscription.updateMany.mock.calls[0][0].data.planVersionId;
    const marker = () => (prisma as any).auditLog.create.mock.calls[0][0].data.meta;

    beforeEach(() => {
      planCatalogService.getPublishedVersion.mockResolvedValue(newest);
      versionFor = jest.fn(async (id: string | null) => (id === "v-old" ? older : newest));
      (planCatalogService as any).getVersionForTenant = versionFor;
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
      } as any);
    });

    it("keeps the package and the price list, and moves no plan", async () => {
      business();
      const res: any = await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      expect(written()).toMatchObject({ planKey: "GROWTH", currentPlan: "GROWTH" });
      expect(written()).not.toHaveProperty("basePriceSnapshot");
      expect(prisma.tenant.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ plan: "GROWTH" }) }),
      );
      expect(pinned()).toBe("v-old");
      expect(marker().plan).toBe("GROWTH");
      expect(res.plan).toBe("GROWTH");
      expect(planTransition.prepare).not.toHaveBeenCalled();
      expect(planTransition.onPlanChange).not.toHaveBeenCalled();
      expect(billingEventService.emit).not.toHaveBeenCalled();
    });

    it("a suspended business that starts paying is booked at its own list's price; the subscription's pin decides", async () => {
      business({ status: "SUSPENDED", planVersionId: "v-new" });

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      expect(written().basePriceSnapshot).toBe(249);
      expect(pinned()).toBe("v-old");
    });

    it("the package read under the row lock wins over anything read earlier", async () => {
      prisma.tenant.findUnique.mockResolvedValue({
        id: TENANT_ID,
        slug: "acme",
        class: "PRODUCTION",
        plan: "STARTER",
        subscription: { planKey: "STARTER" },
      } as any);
      business();

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      expect(written().planKey).toBe("GROWTH");
      const locked = prisma.tenant.findUniqueOrThrow.mock.invocationCallOrder[0];
      expect((prisma.$queryRaw as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(locked);
      expect((prisma.tenant.findUniqueOrThrow.mock.calls[0][0] as any).select).toMatchObject({
        plan: true,
        planVersionId: true,
      });
    });

    it("an old row with no planKey keeps its legacy plan's package (TEAM is GROWTH) on the newest list", async () => {
      business({ plan: "TEAM", planVersionId: null, subscription: null });

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      expect(written()).toMatchObject({ planKey: "GROWTH", currentPlan: "GROWTH" });
      expect(versionFor).toHaveBeenCalledWith(null);
      expect(pinned()).toBe("v-new");
    });

    it("a package the newest list no longer has is not refused: it stays on its own list", async () => {
      planCatalogService.getPublishedVersion.mockResolvedValue({
        ...newest,
        definitions: [def("SCALE", 599)],
      });
      business();

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      expect(written().planKey).toBe("GROWTH");
      expect(pinned()).toBe("v-old");
    });

    it("a package its own list does not define falls back to the newest list", async () => {
      business({
        plan: "SCALE",
        subscription: { planKey: "SCALE", planVersionId: "v-old", discount: 0 },
      });

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      expect(written().planKey).toBe("SCALE");
      expect(pinned()).toBe("v-new");
    });

    it("add-ons are its own list's, plus the newer ones its list does not have", async () => {
      const priceSpy = jest
        .spyOn(manualActivationAddons, "priceUnbilledAddonsOnActivation")
        .mockResolvedValue([]);
      const lockSpy = jest
        .spyOn(manualActivationAddons, "withAddonLocks")
        .mockImplementation(async (_t: string, _s: readonly string[], fn: () => any) => fn());
      (prisma as any).tenantAddon.findMany.mockResolvedValue([
        {
          sku: "FORECASTING",
          addonKey: "FORECASTING",
          quantity: 1,
          active: true,
          priceSnapshot: 0,
          stripeItemId: null,
          isComp: false,
        },
      ]);
      business();

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      expect(
        (priceSpy.mock.calls[0][2] as any).catalogAddons.map((a: any) => [a.sku, a.monthlyPrice]),
      ).toEqual([
        ["CUSTOMER_PACK_100", 10],
        ["FORECASTING", 25],
      ]);
      priceSpy.mockRestore();
      lockSpy.mockRestore();
    });

    it("a sent plan is unchanged: the newest list, and the business moves to it", async () => {
      business();

      await service.activateManualSubscription(TENANT_ID, { ...noPlan, plan: "SCALE" }, ADMIN_ID);

      expect(written()).toMatchObject({ planKey: "SCALE", currentPlan: "SCALE" });
      expect(pinned()).toBe("v-new");
      expect(written().basePriceSnapshot).toBe(599);
      expect(planTransition.onPlanChange).toHaveBeenCalled();
    });

    it("the same payment twice without a plan is one payment", async () => {
      business();
      const rows: any[] = [];
      (prisma as any).auditLog.create.mockImplementation(async ({ data }: any) => rows.push(data));
      (prisma as any).auditLog.findFirst.mockImplementation(
        async ({ where }: any) => rows.find((r) => r.action === where.action) ?? null,
      );

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);
      const second: any = await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      expect(second).toMatchObject({ repeated: true, plan: "GROWTH" });
      expect(rows[0].meta.plan).toBe("GROWTH");
      expect((prisma as any).tenantSubscription.upsert).toHaveBeenCalledTimes(1);
      expect(rows.filter((r) => r.action === "TENANT_MANUAL_ACTIVATION_MARKER")).toHaveLength(1);
    });

    const moving = (effectiveAt: Date) =>
      business({
        subscription: {
          planKey: "GROWTH",
          planVersionId: "v-old",
          discount: 0,
          downgradeToPlanKey: "STARTER",
          downgradeEffectiveAt: effectiveAt,
          retainedUserIds: ["u-1"],
        },
      });
    const clearedFields = {
      downgradeToPlanKey: null,
      downgradeEffectiveAt: null,
      retainedUserIds: [],
    };

    it.each([
      ["a future date", new Date("2027-01-23T12:00:00.000Z")],
      ["a past date", new Date("2026-01-23T12:00:00.000Z")],
    ])("W-2978: no package sent keeps a scheduled move (%s) and names it", async (_n, at) => {
      moving(at);

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      for (const k of Object.keys(clearedFields)) expect(written()).not.toHaveProperty(k);
      expect(written().cancelAtPeriodEnd).toBe(false);
      expect(marker()).toMatchObject({
        downgradeLeftArmed: "STARTER",
        downgradeEffectiveAt: at.toISOString(),
      });
    });

    it("W-2978: a package sent cancels the scheduled move", async () => {
      moving(new Date("2027-01-23T12:00:00.000Z"));

      await service.activateManualSubscription(TENANT_ID, { ...noPlan, plan: "SCALE" }, ADMIN_ID);

      expect(written()).toMatchObject(clearedFields);
      expect(marker()).not.toHaveProperty("downgradeLeftArmed");
      expect(marker()).not.toHaveProperty("downgradeEffectiveAt");
    });

    it("W-2978: picking the package it already has cancels the move and keeps its own price list", async () => {
      // The newest list no longer has it: still not refused.
      planCatalogService.getPublishedVersion.mockResolvedValue({ ...newest, definitions: [] });
      moving(new Date("2027-01-23T12:00:00.000Z"));

      await service.activateManualSubscription(
        TENANT_ID,
        { ...noPlan, keepPackage: true },
        ADMIN_ID,
      );

      expect(written()).toMatchObject({ planKey: "GROWTH", ...clearedFields });
      expect(pinned()).toBe("v-old");
      expect(billingEventService.emit).not.toHaveBeenCalled();
    });

    it("W-2978: no move scheduled, so the marker names none", async () => {
      business();

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      expect(marker()).not.toHaveProperty("downgradeLeftArmed");
      expect(marker()).not.toHaveProperty("downgradeEffectiveAt");
    });

    it("W-2978: a special price on a package with no list price: the first payment books it", async () => {
      const custom = { id: "v-old", definitions: [def("ENTERPRISE", null as any)], addonSkus: [] };
      versionFor.mockResolvedValue(custom);
      business({
        status: "TRIAL",
        plan: "ENTERPRISE",
        subscription: {
          planKey: "ENTERPRISE",
          planVersionId: "v-old",
          priceOverrideMonthly: "180",
        },
      });

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);

      expect(written()).toMatchObject({ planKey: "ENTERPRISE", basePriceSnapshot: 180 });
      expect(billingEventService.emit.mock.calls[0][3]).toMatchObject({ amountDelta: 180 });
    });

    it.each([
      ["picked: the move is cancelled", { keepPackage: true }, 1],
      ["not picked: the move stays", {}, 0],
    ])("W-2978: the same payment again, package %s, one payment", async (_n, again, clears) => {
      moving(new Date("2027-01-23T12:00:00.000Z"));
      const rows: any[] = [];
      (prisma as any).auditLog.create.mockImplementation(async ({ data }: any) => rows.push(data));
      (prisma as any).auditLog.findFirst.mockImplementation(
        async ({ where }: any) => rows.find((r) => r.action === where.action) ?? null,
      );
      (prisma as any).tenantSubscription.update.mockClear();

      await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);
      const res: any = await service.activateManualSubscription(
        TENANT_ID,
        { ...noPlan, ...again } as any,
        ADMIN_ID,
      );

      expect(res.repeated).toBe(true);
      expect((prisma as any).tenantSubscription.upsert).toHaveBeenCalledTimes(1);
      const cleared = (prisma as any).tenantSubscription.update.mock.calls.filter(
        ([c]: any) => c.data.downgradeToPlanKey === null,
      );
      expect(cleared).toHaveLength(clears);
      if (clears) expect(cleared[0][0].data).toEqual(clearedFields);
    });

    describe("W-2978: paid, moved to another package, then the same payment again", () => {
      const payMoveThenPay = async (again: Record<string, unknown>) => {
        business();
        const rows: any[] = [];
        (prisma as any).auditLog.create.mockImplementation(async ({ data }: any) =>
          rows.push(data),
        );
        (prisma as any).auditLog.findFirst.mockImplementation(
          async ({ where }: any) => rows.find((r) => r.action === where.action) ?? null,
        );
        await service.activateManualSubscription(TENANT_ID, noPlan, ADMIN_ID);
        business({
          plan: "STARTER",
          subscription: { planKey: "STARTER", planVersionId: "v-old", discount: 0 },
        });
        return service.activateManualSubscription(
          TENANT_ID,
          { ...noPlan, ...again },
          ADMIN_ID,
        ) as Promise<any>;
      };
      const saved = () => (prisma as any).tenantSubscription.upsert.mock.calls.length;

      it("no package picked: one payment", async () => {
        expect(await payMoveThenPay({})).toMatchObject({ repeated: true });
        expect(saved()).toBe(1);
      });

      it.each([
        ["a package picked by hand", { plan: "SCALE" }],
        ["the package it now has, picked by hand", { keepPackage: true }],
        ["another reference", { paymentRef: "ZL-2" }],
        ["another length", { billingPeriodDays: 60 }],
        ["another method", { paymentMethod: "CHEQUE" }],
      ])("%s: a second payment is recorded", async (_n, again) => {
        expect((await payMoveThenPay(again)).repeated).toBeUndefined();
        expect(saved()).toBe(2);
      });
    });
  });
});
