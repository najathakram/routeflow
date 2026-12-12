import { Test, TestingModule } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { ProductsService } from "./products.service";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { entitlementAuthorityFromEntitlements } from "../testing/entitlement-authority-provider";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { createMockPrisma } from "../testing/prisma-mock";

/**
 * W-1964 (owner 2026-12-12, "Allow, with a warning"): the product read says whether the product holds
 * stock, so the product page can warn before a costing-method switch re-values it. The server owns
 * the answer; the web only prints it. A deficit (negative stock) counts: it is re-valued too.
 */
const BASE = {
  id: "prod-1",
  name: "Acme Widget Case",
  sku: "ACM-001",
  unit: "case",
  pricePerUnit: 24.0,
  isActive: true,
  imageKeys: [] as string[],
  barcode: null,
  unitsPerBox: 12,
  costingMethod: "AVCO",
  barcodes: [],
  images: [],
};

describe("ProductsService.findOne — hasStock (W-1964)", () => {
  let service: ProductsService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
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
        entitlementAuthorityFromEntitlements,
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
        },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
      ],
    }).compile();
    service = module.get<ProductsService>(ProductsService);
    prisma.stockAlert.count.mockResolvedValue(0);
  });

  it.each([
    ["5", true],
    ["-2", true],
    ["0.001", true],
    ["0", false],
  ])("currentStock %s -> hasStock %s", async (stock, expected) => {
    prisma.product.findUnique.mockResolvedValue({
      ...BASE,
      currentStock: new Prisma.Decimal(stock),
    } as any);

    const result = await service.findOne("prod-1");

    expect((result as any).hasStock).toBe(expected);
  });

  it("leaves the stored fields untouched (currentStock still returned as read)", async () => {
    prisma.product.findUnique.mockResolvedValue({
      ...BASE,
      currentStock: new Prisma.Decimal("5"),
    } as any);

    const result = await service.findOne("prod-1");

    expect(String(result.currentStock)).toBe("5");
    expect(result.costingMethod).toBe("AVCO");
  });
});
