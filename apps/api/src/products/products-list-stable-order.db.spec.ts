import { randomUUID } from "crypto";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { Test, TestingModule } from "@nestjs/testing";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { ProductsService } from "./products.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs") as {
  assertTestTenant: (slug: string, context?: string) => string;
};

/**
 * IF-9a: paging the list across products that all share one name never repeats or skips a row (ties break on
 * id). Real Postgres; one throwaway `qa-*` tenant.
 */
describeDb("products list stable order (IF-9a) (db)", () => {
  const dbUrl = requireLocalDatabaseUrl();
  const pool = new Pool({ connectionString: dbUrl });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const run = randomUUID().slice(0, 8);
  const slug = assertTestTenant(`qa-if9a-${run}`, "products-list-stable-order.db.spec.ts");
  let tenantId: string;
  let ctx: TenantContextService;
  let appPrisma: PrismaService;
  let products: ProductsService;
  const seeded: string[] = [];

  beforeAll(async () => {
    tenantId = (
      await prisma.tenant.create({
        data: { slug, name: slug, class: TenantClass.TEST, status: TenantStatus.ACTIVE },
      })
    ).id;
    for (let i = 0; i < 25; i++) {
      const p = await prisma.product.create({
        // Equal names are legal only off the active-root unique index, so the 25 rows are inactive.
        data: {
          tenantId,
          name: `if9a-same-${run}`,
          unit: "each",
          pricePerUnit: 1,
          isActive: false,
        },
      });
      seeded.push(p.id);
    }

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        {
          provide: PrismaService,
          useFactory: () => {
            ctx = new TenantContextService();
            appPrisma = new PrismaService(ctx);
            return appPrisma;
          },
        },
        {
          provide: StorageService,
          useValue: { presignedUrl: jest.fn(), presignedUrls: jest.fn().mockResolvedValue([]) },
        },
        { provide: AddonService, useValue: { hasAddon: jest.fn().mockResolvedValue(false) } },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        entitlementAuthorityFromEntitlements,
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
        },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
      ],
    }).compile();
    products = module.get(ProductsService);
    await appPrisma.$connect();
  }, 120_000);

  afterAll(async () => {
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
    await prisma.$disconnect();
    await appPrisma.$disconnect();
    await pool.end().catch(() => undefined);
  });

  it("3 pages of 10 over 25 equal-name products return each id exactly once", async () => {
    const ids: string[] = [];
    for (const page of [1, 2, 3]) {
      const res: any = await ctx.run(tenantId, () =>
        products.findAll({ page, limit: 10, isActive: false } as any),
      );
      ids.push(...res.data.map((p: any) => p.id));
    }
    expect(ids).toHaveLength(25);
    expect(new Set(ids).size).toBe(25);
    expect([...ids].sort()).toEqual([...seeded].sort());
  });
});
