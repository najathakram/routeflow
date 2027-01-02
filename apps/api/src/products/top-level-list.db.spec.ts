import { randomUUID } from "crypto";
import { Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, TenantClass, TenantStatus } from "@prisma/client";
import { Test, TestingModule } from "@nestjs/testing";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { ProductsService } from "./products.service";
import { redactProductCost } from "../common/cost-fields";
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
 * W-4027: GET /products?topLevel=true on a real Postgres: the nested where (a variant's match, a row that can't stand
 * under its main product) and the counts. Two throwaway `qa-*` tenants.
 */
describeDb("products, main products only (W-4027) (db)", () => {
  const dbUrl = requireLocalDatabaseUrl();
  const pool = new Pool({ connectionString: dbUrl });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const run = randomUUID().slice(0, 8);
  const slugA = assertTestTenant(`qa-w4027-a-${run}`, "top-level-list.db.spec.ts");
  const slugB = assertTestTenant(`qa-w4027-b-${run}`, "top-level-list.db.spec.ts");
  let tenantA: string;
  let tenantB: string;
  let ctx: TenantContextService;
  let appPrisma: PrismaService;
  let products: ProductsService;
  const id: Record<string, string> = {};

  const mk = async (tenantId: string, key: string, more: Record<string, unknown> = {}) => {
    const row = await prisma.product.create({
      data: { tenantId, name: `w4027-${key}-${run}`, unit: "each", pricePerUnit: 1, ...more },
    });
    id[key] = row.id;
  };

  beforeAll(async () => {
    tenantA = (
      await prisma.tenant.create({
        data: { slug: slugA, name: slugA, class: TenantClass.TEST, status: TenantStatus.ACTIVE },
      })
    ).id;
    tenantB = (
      await prisma.tenant.create({
        data: { slug: slugB, name: slugB, class: TenantClass.TEST, status: TenantStatus.ACTIVE },
      })
    ).id;
    await mk(tenantA, "main", { category: "Acme" });
    await mk(tenantA, "mint", { parentProductId: id.main, sku: `MINT-${run}` });
    await mk(tenantA, "grape", { parentProductId: id.main });
    await mk(tenantA, "plum", { parentProductId: id.main, isActive: false });
    await mk(tenantA, "single", { category: "Acme" });
    await mk(tenantA, "offmain", { isActive: false });
    await mk(tenantA, "live", { parentProductId: id.offmain });
    await mk(tenantA, "deep", { parentProductId: id.mint });
    await mk(tenantB, "theirs");
    await mk(tenantA, "stray", { parentProductId: id.theirs });
    await mk(tenantB, "intruder", { parentProductId: id.single, sku: `INTR-${run}` });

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
    await prisma.product.updateMany({
      where: { tenantId: { in: [tenantA, tenantB] } },
      data: { parentProductId: null },
    });
    await prisma.product.deleteMany({ where: { tenantId: { in: [tenantA, tenantB] } } });
    await prisma.tenant.deleteMany({ where: { id: { in: [tenantA, tenantB] } } });
    await prisma.$disconnect();
    await appPrisma.$disconnect();
    await pool.end().catch(() => undefined);
  });

  const read = (query: Record<string, unknown>): Promise<any> =>
    ctx.run(tenantA, () => products.findAll({ topLevel: true, limit: 50, ...query } as any));
  /** Row keys with their variants; `*` = matched. */
  const draw = (res: any) => {
    const key = (x: any) => x.name.split("-")[1] + (x.matches ? "*" : "");
    return res.data.map((r: any) => [key(r), ...r.variants.map(key)].join(" "));
  };

  it("the active list: main products, and rows of their own for what can't stand under one", async () => {
    const res = await read({ isActive: true });
    expect(draw(res)).toEqual([
      "deep*",
      "main* grape* mint*",
      "offmain live*",
      "single*",
      "stray*",
    ]);
    expect(res.meta).toMatchObject({ total: 5, products: 7 });
  });

  it("a variant's SKU finds its main product; another business's variant never does", async () => {
    expect(draw(await read({ isActive: true, search: `mint-${run}` }))).toEqual([
      "deep*",
      "main mint* grape",
    ]);
    expect(draw(await read({ isActive: true, search: `intr-${run}` }))).toEqual([]);
  });

  it("the switched-off list finds a switched-off variant under its live main product", async () => {
    expect(draw(await read({ isActive: false }))).toEqual([
      "main plum* grape mint",
      "offmain* live",
    ]);
  });

  it("without the cost right, a variant says what its flat row says on every real column", async () => {
    await prisma.product.update({
      where: { id: id.mint },
      data: { averageCost: 2, standardCost: 3 },
    });
    const hidden = (res: any): any[] => res.data.map((r: any) => redactProductCost(r, false));
    const flat = hidden(await read({ isActive: true, topLevel: false })).find(
      (r) => r.id === id.mint,
    );
    const { matches, ...variant } = hidden(await read({ isActive: true }))
      .find((r) => r.id === id.main)
      .variants.find((v: any) => v.id === id.mint);
    expect(matches).toBe(true);
    expect([variant.averageCost, variant.standardCost]).toEqual([null, null]);
    expect(
      Object.keys(flat)
        .filter((k) => !(k in variant))
        .sort(),
    ).toEqual(["barcodes", "hasStandardCost", "parent"]);
    for (const key of Object.keys(variant)) expect([key, variant[key]]).toEqual([key, flat[key]]);
  });

  it("pages hold each main product once", async () => {
    const seen: string[] = [];
    for (const page of [1, 2, 3])
      seen.push(...(await read({ isActive: true, page, limit: 2 })).data.map((r: any) => r.id));
    expect(new Set(seen).size).toBe(5);
    expect(seen).toHaveLength(5);
  });
});
