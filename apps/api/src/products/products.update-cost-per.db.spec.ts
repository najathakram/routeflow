/**
 * W-2207 PR 4, real Postgres, throwaway `qa-*` tenant, dummy data. A product edit's `standardCost` that names its unit
 * (`per`) converts at the pack the SAME save leaves: a box cost typed with a pack change (5 to 10 pieces) is read at
 * 10, and a stale `expectedFactor` is a 409 COST_UNIT_STALE with nothing written. DB lane.
 */
import { Test, TestingModule } from "@nestjs/testing";
import { ConflictException } from "@nestjs/common";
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

describeDb("W-2207 product edit standardCost names its unit: real Postgres", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let products: ProductsService;
  let tenantId: string;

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
    const slug = assertTestTenant(`qa-w2207p4b-${RUN}`, "products.update-cost-per.db.spec.ts");
    tenantId = (await prisma.tenant.create({ data: { slug, name: `acme ${slug}` } })).id;
  });

  afterAll(async () => {
    try {
      await prisma.auditLog.deleteMany({ where: { tenantId } });
      await prisma.productBarcode.deleteMany({ where: { tenantId } });
      await prisma.product.deleteMany({ where: { tenantId } });
      await prisma.tenant.delete({ where: { id: tenantId } });
    } catch {
      // Best-effort: a failed cleanup must never mask a test's own result.
    }
    await prisma?.$disconnect();
  });

  const seed = (name: string) =>
    prisma.product.create({
      data: { tenantId, name, unit: "Box", unitsPerBox: 5, pricePerUnit: "15.00" } as never,
    });
  const edit = (id: string, dto: Record<string, unknown>) =>
    tenantCtx.run(tenantId, () =>
      products.update(id, dto as never, { packPrecondition: "client", costVia: "STAFF" }),
    );
  const costOf = async (id: string) =>
    Number((await prisma.product.findUniqueOrThrow({ where: { id } })).standardCost);

  it("cost per box in the same save as a pack change converts at the new pack", async () => {
    const p = await seed("same-save");
    await edit(p.id, {
      unitsPerBox: 10,
      expectedUnitsPerBox: 5,
      standardCost: "20",
      per: "pack",
      expectedFactor: 10,
    });
    expect(await costOf(p.id)).toBe(2);
  });

  it("a save that unboxes the product reads the cost at a pack of one, not the old pack", async () => {
    const p = await seed("unbox");
    await edit(p.id, {
      unitsPerBox: null,
      expectedUnitsPerBox: 5,
      standardCost: "20",
      per: "pack",
      expectedFactor: 1,
    });
    expect(await costOf(p.id)).toBe(20);
  });

  it("a pack introduction that fills the cost itself is not refused when per is sent with no typed cost", async () => {
    const p = await prisma.product.create({
      data: {
        tenantId,
        name: "intro",
        unit: "Box",
        pricePerUnit: "15.00",
        standardCost: "10",
      } as never,
    });
    await edit(p.id, {
      unitsPerBox: 5,
      expectedUnitsPerBox: null,
      packReading: "box",
      costAnswer: "box",
      per: "pack",
      expectedFactor: 5,
    });
    expect((await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).unitsPerBox).toBe(5);
  });

  it("a save that clears the cost and sends per skips the unit check", async () => {
    const p = await seed("clear");
    await edit(p.id, { standardCost: null, per: "pack", expectedFactor: 5 });
    expect(
      (await prisma.product.findUniqueOrThrow({ where: { id: p.id } })).standardCost,
    ).toBeNull();
  });

  it("a box cost on its own converts at the stored pack; a stale expectedFactor is a 409", async () => {
    const p = await seed("alone");
    await edit(p.id, { standardCost: "12", per: "pack", expectedFactor: 5 });
    expect(await costOf(p.id)).toBe(2.4);
    const err = await edit(p.id, { standardCost: "30", per: "pack", expectedFactor: 6 }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({ code: "COST_UNIT_STALE" });
    expect(await costOf(p.id)).toBe(2.4);
  });
});
