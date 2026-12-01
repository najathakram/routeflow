/**
 * W-1504 PR-5a (R9; T19), real Postgres, throwaway `qa-*` tenants, dummy data. A product edit that changes
 * `standardCost` persists ONE `product.cost-changed` row (before/after at 4 dp, via STAFF) in the edit's transaction;
 * the same cost persists none; a cost change with no `costVia` is refused and leaves neither the cost nor a row; a family
 * save changing one of two variants' cost persists one row for that variant. DB lane.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { ProductsService } from "./products.service";
import { ProductFamiliesService } from "./product-families.service";
import { AuditService } from "../audit/audit.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-1504 R9 product.cost-changed rows: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let products: ProductsService;
  let families: ProductFamiliesService;
  const tenantIds: string[] = [];

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        ProductFamiliesService,
        AuditService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StorageService,
          useValue: {
            presignedUrl: jest.fn().mockResolvedValue("http://mock-url"),
            presignedUrls: jest.fn().mockResolvedValue([]),
            upload: jest.fn(),
            delete: jest.fn(),
          },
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
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: jest.fn().mockResolvedValue("off") },
        },
        entitlementAuthorityFromEntitlements,
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
        },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
      ],
    }).compile();
    products = module.get(ProductsService);
    families = module.get(ProductFamiliesService);
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanup(tenantId).catch(() => {
        // Best-effort: a failed cleanup must never mask a test's own result.
      });
    }
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
    await prisma.auditLog.deleteMany({ where: { tenantId } });
    await prisma.productBarcode.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId, parentProductId: { not: null } } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  async function tenant(label: string): Promise<string> {
    seq += 1;
    const slug = assertTestTenant(`qa-w1504p5a-${RUN}-${seq}-${label}`, "cost-audit.db.spec.ts");
    const t = await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } });
    tenantIds.push(t.id);
    return t.id;
  }

  const seedProduct = (tenantId: string, name: string, extra: Record<string, unknown> = {}) =>
    prisma.product.create({
      data: { tenantId, name, unit: "each", pricePerUnit: "5.00", ...extra } as never,
    });
  const costRows = (tenantId: string, entityId?: string) =>
    prisma.auditLog.findMany({
      where: { tenantId, action: "product.cost-changed", ...(entityId ? { entityId } : {}) },
      orderBy: { createdAt: "asc" },
    });
  const costOf = async (id: string) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id } })).standardCost);

  it("T19: 2.50 -> 2.75 persists one row (before/after, via STAFF); the same cost persists none", async () => {
    const t = await tenant("edit");
    const p = await seedProduct(t, "Acme Widget", { standardCost: "2.5000" });

    await tenantCtx.run(t, () =>
      products.update(p.id, { standardCost: "2.75" } as never, {
        packPrecondition: "client",
        costVia: "STAFF",
        actorId: null,
      }),
    );
    const rows = await costRows(t, p.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: t,
      entityType: "Product",
      entityId: p.id,
      meta: {
        v: 1,
        via: "STAFF",
        before: { standardCost: 2.5 },
        after: { standardCost: 2.75 },
        refs: [],
      },
    });
    expect(await costOf(p.id)).toBe(2.75);

    // the same cost (equal at 4 dp) persists no second row
    await tenantCtx.run(t, () =>
      products.update(p.id, { standardCost: "2.7500" } as never, {
        packPrecondition: "client",
        costVia: "STAFF",
      }),
    );
    expect(await costRows(t, p.id)).toHaveLength(1);
  });

  it("a cost change with no costVia is refused: neither the cost nor a row persists", async () => {
    const t = await tenant("guard");
    const p = await seedProduct(t, "Acme Gadget", { standardCost: "1.0000" });
    await expect(
      tenantCtx.run(t, () =>
        products.update(p.id, { standardCost: "1.25" } as never, { packPrecondition: "internal" }),
      ),
    ).rejects.toThrow(/costVia/);
    expect(await costOf(p.id)).toBe(1);
    expect(await costRows(t)).toHaveLength(0);
  });

  it("a family save changing one of two variants' cost persists ONE row, for that variant", async () => {
    const t = await tenant("family");
    const fam = await seedProduct(t, "Acme Soda", { kind: "FAMILY" });
    const a = await seedProduct(t, "Cola", {
      kind: "VARIANT",
      parentProductId: fam.id,
      variantName: "Cola",
      standardCost: "2.5000",
    });
    const b = await seedProduct(t, "Lime", {
      kind: "VARIANT",
      parentProductId: fam.id,
      variantName: "Lime",
      standardCost: "1.0000",
    });

    await tenantCtx.run(t, () =>
      families.updateVariants(
        fam.id,
        {
          update: [
            { id: a.id, standardCost: "2.75" },
            { id: b.id, standardCost: "1" },
          ],
        } as never,
        null,
      ),
    );
    const rows = await costRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entityId: a.id,
      meta: { via: "STAFF", before: { standardCost: 2.5 }, after: { standardCost: 2.75 } },
    });
    expect(await costOf(a.id)).toBe(2.75);
  });
});
