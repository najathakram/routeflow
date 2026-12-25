/**
 * W-3024 on real Postgres (DB lane): $199 now, $99 from Feb 1, paid on Jan 30. February is $99 on the Pay Now banner and
 * on the RouteFlow invoice, with the move read from the real columns. Throwaway `qa-*` tenant and its own plan version.
 */
import { randomUUID } from "crypto";
import { Pool } from "pg";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { toCents } from "@routeflow/pricing";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { ADMIN_AUDIT_ENTITY, AdminAuditAction } from "../platform-admin/audit-actions.constant";
import { fakeStripeCatchup } from "../testing/fake-stripe-catchup";
import { CatchupCheckoutService } from "./catchup-checkout.service";
import { PaymentDueService } from "./payment-due.service";
import { PlanCatalogService } from "./plan-catalog.service";
import { PlatformPricingService } from "./platform-pricing.service";
import { RfInvoiceBuilder } from "./rf-invoice/rf-invoice-builder";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

describeDb("W-3024 scheduled move price (real Postgres)", () => {
  let pool: Pool;
  let prisma: PrismaClient;
  let tenantId: string | undefined;
  let versionId: string | undefined;

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireLocalDatabaseUrl() });
    prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  });

  afterAll(async () => {
    if (tenantId) {
      await prisma.auditLog.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } }); // the subscription cascades
    }
    if (versionId) await prisma.planVersion.delete({ where: { id: versionId } }); // definitions cascade
    await prisma.$disconnect();
    await pool.end();
  });

  it("February is $99 on Pay Now and on the invoice", async () => {
    const version =
      ((await prisma.planVersion.aggregate({ _max: { version: true } }))._max.version ?? 0) + 1;
    const def = (planKey: string, monthlyPrice: number) => ({
      planKey,
      name: planKey,
      monthlyPrice,
      annualPrice: monthlyPrice * 10,
      featureFlags: [],
    });
    // SUPERSEDED: read only through the pin, never picked up as the published catalog by another spec
    versionId = (
      await prisma.planVersion.create({
        data: {
          version,
          status: "SUPERSEDED",
          notes: "qa fixture — W-3024",
          definitions: { create: [def("STARTER", 99), def("GROWTH", 199)] },
        },
      })
    ).id;
    const slug = assertTestTenant(
      `qa-w3024-${randomUUID().slice(0, 8)}`,
      "scheduled-move-price.db.spec.ts",
    );
    const { id } = await prisma.tenant.create({
      data: {
        slug,
        name: slug,
        class: TenantClass.PRODUCTION,
        status: TenantStatus.ACTIVE,
        planVersionId: versionId,
      },
    });
    tenantId = id;
    await prisma.tenantSubscription.create({
      data: {
        tenantId: id,
        planKey: "GROWTH",
        planVersionId: versionId,
        externalPayment: true,
        downgradeToPlanKey: "STARTER",
        downgradeEffectiveAt: new Date("2027-02-01T12:00:00.000Z"),
      },
    });
    await prisma.auditLog.create({
      data: {
        tenantId: id,
        entityType: ADMIN_AUDIT_ENTITY,
        action: AdminAuditAction.TENANT_MANUAL_ACTIVATION_MARKER,
        meta: { periodStart: "2027-01-01T12:00:00.000Z", periodEnd: "2027-02-01T12:00:00.000Z" },
      },
    });

    const stripe: any = fakeStripeCatchup();
    const pricing = new PlatformPricingService(
      prisma as any,
      new PlanCatalogService(prisma as any),
      stripe,
    );
    const addons: any = {
      checkoutAddonLines: async () => ({ lineItems: [], skus: [], invalid: [] }),
    };
    const catchup = new CatchupCheckoutService(
      prisma as any,
      stripe,
      pricing,
      addons,
      {} as any,
      {} as any,
    );
    const due = new PaymentDueService(prisma as any, catchup, {} as any, stripe);

    const banner = await due.get(id, new Date("2027-01-30T15:00:00.000Z"));
    const invoice = await new RfInvoiceBuilder(prisma as any, pricing).build(id, "MONTHLY", {
      periodStart: new Date("2027-02-01T12:00:00.000Z"),
      periodEnd: new Date("2027-03-01T12:00:00.000Z"),
    });
    expect({
      banner: banner.amountCents,
      invoice: invoice.ok ? toCents(invoice.total) : invoice.reason,
    }).toEqual({ banner: 9900, invoice: 9900 });
  });
});
