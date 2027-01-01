import { lockCalls } from "../testing/lock-calls";
import { Test, TestingModule } from "@nestjs/testing";
import {
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from "@nestjs/common";
import { ProductsService } from "./products.service";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { AddonService } from "../billing/addon.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { FeatureOverrideService } from "../billing/feature-override.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { PlanCatalogService } from "../billing/plan-catalog.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";

let stock!: ReturnType<typeof wireStockHelper>;

const MOCK_PRODUCT = {
  id: "prod-1",
  name: "Cherry Tomatoes",
  sku: "TOM-001",
  unit: "punnet",
  pricePerUnit: 4.99,
  category: "Produce",
  description: "Fresh cherry tomatoes",
  isActive: true,
  imageKeys: [] as string[],
  createdAt: new Date(),
  updatedAt: new Date(),
};

describe("ProductsService", () => {
  let service: ProductsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let addonService: { hasAddon: jest.Mock };
  let systemConfig: { get: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrisma();
    stock = wireStockHelper(prisma, { ample: true });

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
        {
          provide: AddonService,
          useValue: { hasAddon: jest.fn().mockResolvedValue(false) },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        // MSRP gate collaborators — flag.msrp defaults OFF; the pre-MSRP tests
        // never send an msrp key, so assertMsrpAllowed is never even called.
        {
          provide: EntitlementAuthority,
          useValue: { can: jest.fn().mockResolvedValue(false) },
        },
        // #2185: reorder gate deny-body collaborators.
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
        },
        // ProductsService now emits product.updated on every catalog write;
        // without this provider Nest cannot resolve the service at compile().
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
      ],
    }).compile();

    service = module.get<ProductsService>(ProductsService);
    addonService = module.get(AddonService);
    systemConfig = module.get(SystemConfigService);
  });

  // ─── findAll ──────────────────────────────────────────────────────────────

  describe("findAll", () => {
    it("should return paginated products", async () => {
      prisma.product.findMany.mockResolvedValue([MOCK_PRODUCT]);
      prisma.product.count.mockResolvedValue(1);

      const result = await service.findAll({ page: 1, limit: 20 });

      expect(result.data).toHaveLength(1);
      expect(result.meta).toEqual({ total: 1, page: 1, limit: 20, totalPages: 1 });
    });

    it("the list selects the parent's kind and carries it through to the response", async () => {
      const tenantId = prisma.getTenantId();
      prisma.product.findMany.mockResolvedValue([
        {
          ...MOCK_PRODUCT,
          parentProductId: "parent-1",
          parent: { id: "parent-1", name: "Cola", kind: "STANDARD", portalVisible: true, tenantId },
        },
      ]);
      prisma.product.count.mockResolvedValue(1);

      const result = await service.findAll({ page: 1, limit: 20 });

      expect(prisma.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: expect.objectContaining({
            parent: { select: expect.objectContaining({ kind: true }) },
          }),
        }),
      );
      expect((result.data[0] as any).parent).toMatchObject({ id: "parent-1", kind: "STANDARD" });
    });

    it("should apply search filter", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);

      await service.findAll({ search: "tomato", page: 1, limit: 20 });

      expect(prisma.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            OR: expect.arrayContaining([
              expect.objectContaining({ name: expect.any(Object) }),
              expect.objectContaining({ unitSku: expect.any(Object) }),
            ]),
          }),
        }),
      );
    });

    it("should filter by category", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);

      await service.findAll({ category: "Produce", page: 1, limit: 20 });

      expect(prisma.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            category: { equals: "Produce", mode: "insensitive" },
          }),
        }),
      );
    });

    it("out-of-stock alone uses a top-level OR of the stock predicates", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);

      await service.findAll({ stockStatus: "OUT_OF_STOCK" } as any);

      const where = prisma.product.findMany.mock.calls[0][0].where;
      expect(where.OR).toEqual([{ isActive: false }, { currentStock: { lte: 0 } }]);
      expect(where.AND).toBeUndefined();
    });

    it("AND-s search with out-of-stock instead of collapsing them into one OR", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);

      await service.findAll({ search: "tomato", stockStatus: "OUT_OF_STOCK" } as any);

      const where = prisma.product.findMany.mock.calls[0][0].where;
      // The search disjunction must NOT be flattened into the stock disjunction —
      // otherwise every out-of-stock product matches regardless of the search text.
      expect(where.OR).toBeUndefined();
      expect(where.AND).toEqual([
        { OR: expect.arrayContaining([expect.objectContaining({ name: expect.any(Object) })]) },
        { OR: [{ isActive: false }, { currentStock: { lte: 0 } }] },
      ]);
      // count must use the identical where so pagination stays consistent
      expect(prisma.product.count.mock.calls[0][0].where).toBe(where);
    });

    it('filters by a section id when "section" is a uuid', async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);

      const sectionId = "11111111-1111-1111-1111-111111111111";
      await service.findAll({ section: sectionId } as any);

      const where = prisma.product.findMany.mock.calls[0][0].where;
      expect(where.trackedCategoryId).toBe(sectionId);
      expect(prisma.product.count.mock.calls[0][0].where).toBe(where);
    });

    it('filters to any regulated section when "section" is "any"', async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);

      await service.findAll({ section: "any" } as any);

      const where = prisma.product.findMany.mock.calls[0][0].where;
      expect(where.trackedCategoryId).toEqual({ not: null });
    });

    it('filters to non-regulated products when "section" is "none"', async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);

      await service.findAll({ section: "none" } as any);

      const where = prisma.product.findMany.mock.calls[0][0].where;
      expect(where.trackedCategoryId).toBeNull();
    });

    it("keeps BOTH the section filter and the internal buyer-catalog exclusion — neither overwrites the other", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);

      const sectionId = "22222222-2222-2222-2222-222222222222";
      await service.findAll({ section: sectionId } as any, {
        excludeTrackedCategoryIds: ["excluded-1"],
      });

      const where = prisma.product.findMany.mock.calls[0][0].where;
      // The exclusion rides in AND as (NULL OR notIn) so untracked products survive…
      expect(where.AND).toEqual([
        { OR: [{ trackedCategoryId: null }, { trackedCategoryId: { notIn: ["excluded-1"] } }] },
      ]);
      // …leaving the section filter its own top-level slot.
      expect(where.trackedCategoryId).toBe(sectionId);
      expect(prisma.product.count.mock.calls[0][0].where).toBe(where);
    });
  });

  // ─── listCategories ───────────────────────────────────────────────────────

  describe("listCategories", () => {
    it("returns distinct trimmed categories, deduped case-insensitively, sorted", async () => {
      prisma.product.findMany.mockResolvedValue([
        { category: "Produce" },
        { category: "bakery" },
        { category: "Bakery" }, // case-dupe of "bakery" — first casing wins
        { category: "  Drinks  " }, // trimmed
        { category: "   " }, // whitespace-only → dropped
        { category: null }, // defensive; excluded by the where anyway
      ]);

      await expect(service.listCategories()).resolves.toEqual(["bakery", "Drinks", "Produce"]);
      expect(prisma.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { category: { not: null } },
          select: { category: true },
          distinct: ["category"],
        }),
      );
    });

    it("returns an empty array for a tenant with no categorized products", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      await expect(service.listCategories()).resolves.toEqual([]);
    });
  });

  // ─── findOne ──────────────────────────────────────────────────────────────

  describe("findOne", () => {
    it("should return a product by id", async () => {
      prisma.product.findUnique.mockResolvedValue(MOCK_PRODUCT);
      const result = await service.findOne("prod-1");
      expect(result).toMatchObject(MOCK_PRODUCT);
    });

    it("should throw NotFoundException when product does not exist", async () => {
      prisma.product.findUnique.mockResolvedValue(null);
      await expect(service.findOne("nonexistent")).rejects.toThrow(NotFoundException);
    });

    it("SA-797: returns the tenant unit the pack word is linked to (the form sends it back as expectedTenantUnitId)", async () => {
      prisma.product.findUnique.mockResolvedValue({ ...MOCK_PRODUCT, unit: " Box " });
      prisma.tenantUnit.findFirst.mockResolvedValue({ id: "tu-box" });
      expect(await service.findOne("prod-1")).toMatchObject({ packTenantUnitId: "tu-box" });
      expect(prisma.tenantUnit.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { tenantId: "test-tenant", nameKey: "box" } }),
      );
      prisma.tenantUnit.findFirst.mockResolvedValue(null);
      expect(await service.findOne("prod-1")).toMatchObject({ packTenantUnitId: null });
    });
  });

  // ─── findByBarcode ────────────────────────────────────────────────────────

  describe("findByBarcode", () => {
    it("resolves a case barcode hit, querying the candidate set", async () => {
      prisma.product.findMany.mockResolvedValue([{ ...MOCK_PRODUCT, barcode: "BC-1" }]);

      const result = await service.findByBarcode("BC-1");

      expect(result).toMatchObject({ barcode: "BC-1" });
      expect(prisma.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [
              { barcode: { in: expect.arrayContaining(["BC-1"]) } },
              { sku: { in: expect.arrayContaining(["BC-1"]) } },
              { unitSku: { in: expect.arrayContaining(["BC-1"]) } },
            ],
          },
        }),
      );
    });

    it("matches a UPC-A scan against an EAN-13 stored code (the iOS decoder gap)", async () => {
      prisma.product.findMany.mockResolvedValue([{ ...MOCK_PRODUCT, barcode: "0012345678905" }]);

      const result = await service.findByBarcode("012345678905");

      expect(result).toMatchObject({ barcode: "0012345678905" });
      const where = prisma.product.findMany.mock.calls[0][0].where;
      expect(where.OR[0].barcode.in).toEqual(
        expect.arrayContaining(["012345678905", "0012345678905"]),
      );
    });

    it("falls back to a case-insensitive query only after the exact tier misses", async () => {
      prisma.product.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ ...MOCK_PRODUCT, sku: "tom-001" }]);

      const result = await service.findByBarcode("TOM-001");

      expect(result).toMatchObject({ sku: "tom-001" });
      expect(prisma.product.findMany).toHaveBeenCalledTimes(2);
      const secondWhere = prisma.product.findMany.mock.calls[1][0].where;
      expect(secondWhere.OR[0]).toEqual({
        barcode: { equals: "TOM-001", mode: "insensitive" },
      });
    });

    it("does not run the case-insensitive tier when the exact tier hits", async () => {
      prisma.product.findMany.mockResolvedValue([{ ...MOCK_PRODUCT, barcode: "BC-1" }]);

      await service.findByBarcode("BC-1");

      expect(prisma.product.findMany).toHaveBeenCalledTimes(1);
    });

    it("resolves a unitSku-only hit (no matching barcode/sku)", async () => {
      prisma.product.findMany.mockResolvedValue([
        { ...MOCK_PRODUCT, barcode: null, sku: "TOM-001", unitSku: "UNIT-1" },
      ]);

      const result = await service.findByBarcode("UNIT-1");

      expect(result).toMatchObject({ unitSku: "UNIT-1" });
    });

    it("prioritizes barcode over sku/unitSku when findMany returns rows out of order", async () => {
      prisma.product.findMany.mockResolvedValue([
        { ...MOCK_PRODUCT, id: "prod-unit", barcode: null, sku: null, unitSku: "SHARED" },
        { ...MOCK_PRODUCT, id: "prod-sku", barcode: null, sku: "SHARED", unitSku: null },
        { ...MOCK_PRODUCT, id: "prod-barcode", barcode: "SHARED", sku: null, unitSku: null },
      ]);

      const result = await service.findByBarcode("SHARED");

      expect(result.id).toBe("prod-barcode");
    });

    it("prioritizes sku over unitSku when no barcode matches", async () => {
      prisma.product.findMany.mockResolvedValue([
        { ...MOCK_PRODUCT, id: "prod-unit", barcode: null, sku: null, unitSku: "SHARED" },
        { ...MOCK_PRODUCT, id: "prod-sku", barcode: null, sku: "SHARED", unitSku: null },
      ]);

      const result = await service.findByBarcode("SHARED");

      expect(result.id).toBe("prod-sku");
    });

    it("throws NotFoundException when both tiers come back empty", async () => {
      prisma.product.findMany.mockResolvedValue([]);

      await expect(service.findByBarcode("NOPE")).rejects.toThrow(NotFoundException);
      expect(prisma.product.findMany).toHaveBeenCalledTimes(2);
    });

    it("throws without querying at all for a blank code", async () => {
      await expect(service.findByBarcode("   ")).rejects.toThrow(NotFoundException);
      expect(prisma.product.findMany).not.toHaveBeenCalled();
    });
  });

  // ─── create ───────────────────────────────────────────────────────────────

  describe("create", () => {
    it("should create a product with explicit field mapping", async () => {
      prisma.product.findFirst.mockResolvedValue(null); // SKU check — service uses findFirst
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      const result = await service.create({
        name: "Cherry Tomatoes",
        sku: "TOM-001",
        unit: "punnet",
        pricePerUnit: 4.99,
        category: "Produce",
        description: "Fresh cherry tomatoes",
      } as any);

      expect(result).toEqual(MOCK_PRODUCT);
      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: "Cherry Tomatoes",
            sku: "TOM-001",
            pricePerUnit: 4.99,
          }),
        }),
      );
    });

    it("should throw BadRequestException when SKU is duplicate", async () => {
      prisma.product.findFirst
        .mockResolvedValueOnce(null) // name check — no conflict
        .mockResolvedValueOnce(MOCK_PRODUCT); // SKU check — conflict

      await expect(
        service.create({ name: "Test", sku: "TOM-001", unit: "kg", pricePerUnit: 1 } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it("should throw BadRequestException when unitSku collides with another product's sku/barcode/unitSku", async () => {
      prisma.product.findFirst
        .mockResolvedValueOnce(null) // name check — no conflict
        .mockResolvedValueOnce(null) // sku check — no conflict
        .mockResolvedValueOnce({ id: "prod-2" }); // unitSku collision check — conflict

      await expect(
        service.create({
          name: "Test",
          sku: "TOM-001",
          unit: "kg",
          pricePerUnit: 1,
          unitSku: "UNIT-1",
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it("should allow creation without SKU", async () => {
      prisma.product.create.mockResolvedValue({ ...MOCK_PRODUCT, sku: null });

      const result = await service.create({
        name: "Test",
        unit: "kg",
        pricePerUnit: 1,
      } as any);

      expect(result).toBeDefined();
      // Should not check for duplicate SKU when sku is undefined
      expect(prisma.product.findUnique).not.toHaveBeenCalled();
    });

    // ── Tenant-default costing method (pos-cost-roles-spec §1) ──
    it("defaults a new product to the tenant costing method (WEIGHTED_AVERAGE → AVCO)", async () => {
      systemConfig.get.mockResolvedValue("WEIGHTED_AVERAGE");
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({ name: "T1", sku: "T-1", unit: "kg", pricePerUnit: 1 } as any);

      expect(systemConfig.get).toHaveBeenCalledWith("costing.method");
      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ costingMethod: "AVCO" }) }),
      );
    });

    it("uses LAST_COST when the tenant costing method is LAST_COST", async () => {
      systemConfig.get.mockResolvedValue("LAST_COST");
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({ name: "T2", sku: "T-2", unit: "kg", pricePerUnit: 1 } as any);

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ costingMethod: "LAST_COST" }) }),
      );
    });

    it("keeps an explicit costing method over the tenant default", async () => {
      systemConfig.get.mockResolvedValue("WEIGHTED_AVERAGE");
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({
        name: "T3",
        sku: "T-3",
        unit: "kg",
        pricePerUnit: 1,
        costingMethod: "LAST_COST",
      } as any);

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ costingMethod: "LAST_COST" }) }),
      );
    });

    it("leaves costingMethod undefined (schema default) when the tenant set none", async () => {
      systemConfig.get.mockResolvedValue(null);
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({ name: "T4", sku: "T-4", unit: "kg", pricePerUnit: 1 } as any);

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ costingMethod: undefined }) }),
      );
    });
  });

  // ─── create — variant inheritance ────────────────────────────────────────

  describe("create — variant inheritance", () => {
    // Numbers stand in for Prisma Decimals — the service only calls .toString().
    const MOCK_PARENT = {
      id: "parent-1",
      isActive: true,
      kind: "STANDARD",
      parentProductId: null,
      priceTier2: 24,
      priceTier3: 23,
      priceTier4: 22,
      priceTier5: 21,
      category: "Vapes",
      unitsPerBox: 10,
      costingMethod: "AVCO",
      standardCost: 12.5,
      isTobacco: false,
    };

    const VARIANT_DTO = {
      name: "Strawberry",
      variantName: "Strawberry",
      parentProductId: "parent-1",
      unit: "each",
      pricePerUnit: "30",
      sku: "STR-0001",
    };

    beforeEach(() => {
      // product.findFirst now serves BOTH the name/SKU/barcode conflict checks
      // (no where.id) AND the converted parent load (where.id === parentProductId)
      // — dispatch on the where clause so each read gets its own answer.
      prisma.product.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where?.id === "parent-1" ? MOCK_PARENT : null),
      );
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);
    });

    it("inherits the PARENT's tiers (not dto.pricePerUnit) when tiers are omitted", async () => {
      await service.create({ ...VARIANT_DTO } as any, { reparentVia: "editor" });

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            priceTier2: "24",
            priceTier3: "23",
            priceTier4: "22",
            priceTier5: "21",
          }),
        }),
      );
    });

    it("keeps an explicit dto tier over the parent's", async () => {
      await service.create({ ...VARIANT_DTO, priceTier2: "9.99" } as any, {
        reparentVia: "editor",
      });

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ priceTier2: "9.99", priceTier3: "23" }),
        }),
      );
    });

    it("inherits category/unitsPerBox/standardCost/costingMethod when unset", async () => {
      await service.create({ ...VARIANT_DTO } as any, { reparentVia: "editor" });

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            category: "Vapes",
            unitsPerBox: 10,
            standardCost: "12.5",
            costingMethod: "AVCO",
          }),
        }),
      );
      // Variants bypass the tenant-default costing resolution entirely.
      expect(systemConfig.get).not.toHaveBeenCalled();
    });

    it.each(["FIFO", "LIFO"])(
      "a variant of a parent still stored as %s inherits AVCO, never the retired value (SA-804 (1))",
      async (m) => {
        prisma.product.findFirst.mockImplementation(({ where }: any) =>
          Promise.resolve(where?.id === "parent-1" ? { ...MOCK_PARENT, costingMethod: m } : null),
        );

        await service.create({ ...VARIANT_DTO } as any, { reparentVia: "editor" });

        expect(prisma.product.create).toHaveBeenCalledWith(
          expect.objectContaining({ data: expect.objectContaining({ costingMethod: "AVCO" }) }),
        );
      },
    );

    it("keeps explicit dto values over the parent's", async () => {
      await service.create(
        {
          ...VARIANT_DTO,
          category: "Disposables",
          unitsPerBox: 5,
          standardCost: "9.9999",
          costingMethod: "LAST_COST",
        } as any,
        { reparentVia: "editor" },
      );

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            category: "Disposables",
            unitsPerBox: 5,
            standardCost: "9.9999",
            costingMethod: "LAST_COST",
          }),
        }),
      );
    });

    it("inherits isTobacco from the parent WITHOUT re-checking the addon", async () => {
      prisma.product.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where?.id === "parent-1" ? { ...MOCK_PARENT, isTobacco: true } : null),
      );
      addonService.hasAddon.mockResolvedValue(false); // would reject a DTO-flagged create

      await service.create({ ...VARIANT_DTO } as any, { reparentVia: "editor" });

      expect(addonService.hasAddon).not.toHaveBeenCalled();
      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ isTobacco: true }) }),
      );
    });

    it("leaves standalone creates unchanged (tiers default to pricePerUnit)", async () => {
      await service.create({ name: "Solo", unit: "kg", pricePerUnit: "5", sku: "SOL-1" } as any);

      // no parent load — findFirst is still called for the SKU check, but never
      // with the id-keyed where the parent lookup uses
      expect(prisma.product.findFirst).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ id: expect.anything() }) }),
      );
      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            priceTier2: "5",
            priceTier3: "5",
            priceTier4: "5",
            priceTier5: "5",
            category: undefined,
            unitsPerBox: undefined,
            standardCost: undefined,
          }),
        }),
      );
    });
  });

  // ─── bulkAssignParent ─────────────────────────────────────────────────────

  describe("bulkAssignParent", () => {
    it("rejects when the parent does not exist", async () => {
      prisma.product.findFirst.mockResolvedValue(null);

      await expect(
        service.bulkAssignParent({
          parentProductId: "missing",
          assignments: [{ id: "prod-a", variantName: "Strawberry" }],
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it("rejects when the parent is itself a variant", async () => {
      prisma.product.findFirst.mockResolvedValue({ id: "child", parentProductId: "root" });

      await expect(
        service.bulkAssignParent({
          parentProductId: "child",
          assignments: [{ id: "prod-a", variantName: "Strawberry" }],
        } as any),
      ).rejects.toThrow(BadRequestException);
    });

    it("isolates per-item failures — surfaces validation messages, masks raw errors (F8-003)", async () => {
      prisma.product.findFirst.mockResolvedValue({
        id: "parent-1",
        isActive: true,
        kind: "FAMILY",
        parentProductId: null,
      });
      const update = jest
        .spyOn(service, "update")
        .mockResolvedValueOnce({} as any)
        // Intentional app validation (HttpException) → the user-facing message is kept.
        .mockRejectedValueOnce(
          new BadRequestException('A variant named "Grape" already exists for this product'),
        )
        // A raw/unknown error (e.g. a Prisma constraint) → GENERIC reason, no disclosure.
        .mockRejectedValueOnce(
          new Error('Unique constraint failed on the fields: ("tenantId","sku")'),
        );

      const result = await service.bulkAssignParent({
        parentProductId: "parent-1",
        assignments: [
          { id: "prod-a", variantName: "Strawberry" },
          { id: "prod-b", variantName: "Grape" },
          { id: "prod-c", variantName: "Apple" },
        ],
      } as any);

      expect(result).toEqual({
        succeeded: ["prod-a"],
        failed: [
          { id: "prod-b", reason: 'A variant named "Grape" already exists for this product' },
          { id: "prod-c", reason: "Update failed" }, // raw Prisma text NOT disclosed
        ],
        keptLabels: [],
        keptShortNames: [],
      });
      // Each row goes through the full update() path with the flavor in both fields
      // (W-3743: update() lets the product keep its own name) — suppressEmit:true since this loop can reassign N products in
      // one request; bulkAssignParent fires ONE bulk-completion emit instead.
      expect(update).toHaveBeenNthCalledWith(
        1,
        "prod-a",
        {
          parentProductId: "parent-1",
          variantName: "Strawberry",
          name: "Strawberry",
        },
        {
          packPrecondition: "internal",
          reparentVia: "bulk_assign",
          costVia: "STAFF", // W-1504 R9: a staff door's cost cell is audited via STAFF
          suppressEmit: true,
          actorId: null,
          impersonatedBy: null,
          actorName: null,
        },
      );
    });
  });

  // ─── retired costing methods (SA-804 (1) / B1232) ─────────────────────────

  describe("retired costing methods FIFO / LIFO", () => {
    const BASE = { name: "T", sku: "T-R", unit: "kg", pricePerUnit: 1 };

    it.each(["FIFO", "LIFO"])(
      "create refuses %s with 400 COSTING_METHOD_RETIRED and writes nothing",
      async (method) => {
        systemConfig.get.mockResolvedValue(null);
        prisma.product.findFirst.mockResolvedValue(null);
        prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

        const err: any = await service
          .create({ ...BASE, costingMethod: method } as any)
          .catch((e: unknown) => e);

        expect(err).toBeInstanceOf(BadRequestException);
        expect(err.getResponse()).toMatchObject({ code: "COSTING_METHOD_RETIRED" });
        expect(prisma.product.create).not.toHaveBeenCalled();
      },
    );

    it.each(["AVCO", "STANDARD", "LAST_COST"])("create still accepts %s", async (method) => {
      systemConfig.get.mockResolvedValue(null);
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({
        ...BASE,
        costingMethod: method,
        ...(method === "STANDARD" ? { standardCost: "1.0000" } : {}),
      } as any);

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ costingMethod: method }) }),
      );
    });

    it("a tenant whose stored default is the retired FIFO gives a NEW product AVCO, never FIFO", async () => {
      systemConfig.get.mockResolvedValue("FIFO");
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({ ...BASE } as any);

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ costingMethod: "AVCO" }) }),
      );
    });

    it.each(["FIFO", "LIFO"])("update refuses SETTING %s on an AVCO product (400)", async (m) => {
      prisma.product.findUnique.mockResolvedValue({ ...MOCK_PRODUCT, costingMethod: "AVCO" });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      const err: any = await service
        .update("prod-1", { costingMethod: m } as any, {
          packPrecondition: "internal",
        })
        .catch((e: unknown) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toMatchObject({ code: "COSTING_METHOD_RETIRED" });
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it("update refuses switching a stored FIFO product to LIFO (a different retired value)", async () => {
      prisma.product.findUnique.mockResolvedValue({ ...MOCK_PRODUCT, costingMethod: "FIFO" });
      prisma.product.findFirst.mockResolvedValue(null);

      await expect(
        service.update("prod-1", { costingMethod: "LIFO" } as any, {
          packPrecondition: "internal",
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it("a no-op edit of a stored-FIFO product's OTHER fields still works", async () => {
      const stored = { ...MOCK_PRODUCT, costingMethod: "FIFO" };
      prisma.product.findUnique.mockResolvedValue(stored);
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(stored);

      await service.update("prod-1", { description: "New text" } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.description).toBe("New text");
      expect(data).not.toHaveProperty("costingMethod");
    });

    it("a whole-object save that echoes the stored FIFO back does not fail and leaves the column alone", async () => {
      const stored = { ...MOCK_PRODUCT, costingMethod: "FIFO" };
      prisma.product.findUnique.mockResolvedValue(stored);
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(stored);

      await service.update("prod-1", { description: "x", costingMethod: "FIFO" } as any, {
        packPrecondition: "internal",
      });

      expect(prisma.product.update.mock.calls[0][0].data).not.toHaveProperty("costingMethod");
    });

    it("update can move a stored-FIFO product to AVCO", async () => {
      const stored = { ...MOCK_PRODUCT, costingMethod: "FIFO" };
      prisma.product.findUnique.mockResolvedValue(stored);
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(stored);

      await service.update("prod-1", { costingMethod: "AVCO" } as any, {
        packPrecondition: "internal",
      });

      expect(prisma.product.update.mock.calls[0][0].data.costingMethod).toBe("AVCO");
    });
  });

  // ─── update ───────────────────────────────────────────────────────────────

  describe("update", () => {
    it("should update a product", async () => {
      prisma.product.findUnique.mockResolvedValue(MOCK_PRODUCT);
      prisma.product.findFirst.mockResolvedValue(null); // no SKU conflict
      prisma.product.update.mockResolvedValue({ ...MOCK_PRODUCT, name: "Updated" });

      const result = await service.update("prod-1", { name: "Updated" } as any, {
        packPrecondition: "internal",
      });

      expect(prisma.product.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "prod-1" } }),
      );
    });

    it("packReading (SA-946) is the answer to a question, never a column: it does not reach the write", async () => {
      prisma.product.findUnique.mockResolvedValue(MOCK_PRODUCT);
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue({ ...MOCK_PRODUCT, name: "Updated" });

      await service.update("prod-1", { name: "Updated", packReading: "piece" } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(Object.keys(data)).not.toContain("packReading");
    });

    it("should throw NotFoundException when product does not exist", async () => {
      prisma.product.findUnique.mockResolvedValue(null);
      await expect(
        service.update("nonexistent", {} as any, {
          packPrecondition: "internal",
        }),
      ).rejects.toThrow(NotFoundException);
    });

    describe("units_v1 pack edits vs existing unit levels", () => {
      const withUnit = { ...MOCK_PRODUCT, unit: "Box", unitsPerBox: 24 };

      beforeEach(() => {
        prisma.product.findUnique.mockResolvedValue(withUnit);
        prisma.product.findFirst.mockResolvedValue(null);
        prisma.product.update.mockResolvedValue(withUnit);
        prisma.productUnit.findMany.mockResolvedValue([{ label: "Case", factorToBase: 288 }]);
      });

      it("refuses renaming the pack onto an existing level label (409) and writes nothing", async () => {
        await expect(
          service.update("prod-1", { unit: "Case" } as any, {
            packPrecondition: "internal",
          }),
        ).rejects.toThrow(ConflictException);
        expect(prisma.product.update).not.toHaveBeenCalled();
      });

      it("refuses resizing the pack onto an existing level factor (409)", async () => {
        await expect(
          service.update("prod-1", { unitsPerBox: 288 } as any, {
            packPrecondition: "internal",
          }),
        ).rejects.toThrow(ConflictException);
      });

      it("a pack edit takes the tenant's SHARED units lock FIRST and re-reads the levels inside the transaction", async () => {
        const exec = jest.fn().mockResolvedValue(0);
        prisma.tenantTransaction.mockImplementationOnce((fn: any) =>
          fn({
            ...prisma.forTenant(),
            $executeRaw: exec,
            $queryRaw: stock.queryRaw(jest.fn().mockResolvedValue([])),
          }),
        );
        await service.update("prod-1", { unitsPerBox: 12 } as any, {
          packPrecondition: "internal",
        });
        const locks = lockCalls(exec);
        expect(locks.calls.length).toBeGreaterThan(0);
        const [strings, ...values] = locks.calls[0];
        expect(strings.join("?")).toContain("pg_advisory_xact_lock_shared(");
        expect(values).toEqual(["tenant-units", "test-tenant"]);
        expect(locks.order[0]).toBeLessThan(
          prisma.productUnit.findMany.mock.invocationCallOrder[0],
        );
        expect(locks.order[0]).toBeLessThan(prisma.product.update.mock.invocationCallOrder[0]);
      });

      const lockingTx = (exec: jest.Mock) =>
        prisma.tenantTransaction.mockImplementationOnce((fn: any) =>
          fn({
            ...prisma.forTenant(),
            $executeRaw: exec,
            $queryRaw: stock.queryRaw(jest.fn().mockResolvedValue([])),
          }),
        );

      it("lock order for a pack edit: tenant units (shared) -> THIS product's units lock -> fresh pack read -> levels read -> write", async () => {
        const exec = jest.fn().mockResolvedValue(0);
        lockingTx(exec);
        await service.update("prod-1", { unitsPerBox: 12 } as any, {
          packPrecondition: "internal",
        });
        const locks = lockCalls(exec);
        const [s0, ...v0] = locks.calls[0];
        const [s1, ...v1] = locks.calls[1];
        expect(s0.join("?")).toContain("pg_advisory_xact_lock_shared(");
        expect(v0).toEqual(["tenant-units", "test-tenant"]);
        // The SAME key ProductUnitsService.locked takes: a level write and a pack edit of one product serialize.
        expect(s1.join("?")).toContain("pg_advisory_xact_lock(hashtext('product-units')");
        expect(s1.join("?")).not.toContain("_shared");
        expect(v1).toEqual(["prod-1"]);
        const at = (c: number) => locks.order[c];
        const freshRead = prisma.product.findUnique.mock.invocationCallOrder[1];
        expect(at(0)).toBeLessThan(at(1));
        expect(at(1)).toBeLessThan(freshRead);
        expect(freshRead).toBeLessThan(prisma.productUnit.findMany.mock.invocationCallOrder[0]);
        expect(prisma.productUnit.findMany.mock.invocationCallOrder[0]).toBeLessThan(
          prisma.product.update.mock.invocationCallOrder[0],
        );
      });

      it("a stale echo of the pack word is judged against the row UNDER THE LOCK: Case echoed after a rename to Crate, with a Case level added meanwhile, is a 409", async () => {
        // existing (read before the tx) says Case; by the time the locks are held the rename has made it Crate.
        prisma.product.findUnique
          .mockResolvedValueOnce({ ...MOCK_PRODUCT, unit: "Case", unitsPerBox: 24 })
          .mockResolvedValueOnce({ unit: "Crate", unitsPerBox: 24, trackedCategoryId: null });
        prisma.productUnit.findMany.mockResolvedValue([{ label: "Case", factorToBase: 12 }]);
        const exec = jest.fn().mockResolvedValue(0);
        lockingTx(exec);
        await expect(
          service.update("prod-1", { unit: "Case" } as any, {
            packPrecondition: "internal",
          }),
        ).rejects.toThrow(ConflictException);
        expect(lockCalls(exec).calls).toHaveLength(2);
        expect(prisma.product.update).not.toHaveBeenCalled();
      });

      it("any dto.unit / dto.unitsPerBox takes the locks, even when it echoes the current pack", async () => {
        const exec = jest.fn().mockResolvedValue(0);
        lockingTx(exec);
        await service.update("prod-1", { unit: "Box", unitsPerBox: 24 } as any, {
          packPrecondition: "internal",
        });
        const named = lockCalls(exec).calls.filter(([sql]) => String(sql).includes("advisory"));
        expect(named).toHaveLength(2);
        expect(prisma.product.update).toHaveBeenCalled();
      });

      it("an edit that leaves the pack alone takes no units lock", async () => {
        const exec = jest.fn().mockResolvedValue(0);
        prisma.tenantTransaction.mockImplementationOnce((fn: any) =>
          fn({
            ...prisma.forTenant(),
            $executeRaw: exec,
            $queryRaw: stock.queryRaw(jest.fn().mockResolvedValue([])),
          }),
        );
        await service.update("prod-1", { name: "Renamed" } as any, {
          packPrecondition: "internal",
        });
        const tenantUnitsLocks = lockCalls(exec).calls.filter(
          ([, ...v]) => v[0] === "tenant-units",
        );
        expect(tenantUnitsLocks).toEqual([]);
      });

      it("does not even look at the levels for an edit that leaves the pack alone", async () => {
        await service.update("prod-1", { name: "Renamed" } as any, {
          packPrecondition: "internal",
        });
        expect(prisma.productUnit.findMany).not.toHaveBeenCalled();
      });

      it("an unrelated pack resize that collides with nothing still goes through", async () => {
        await service.update("prod-1", { unitsPerBox: 12 } as any, {
          packPrecondition: "internal",
        });
        expect(prisma.product.update).toHaveBeenCalled();
      });

      describe("SA-797 row 218: a VALUE precondition on the pack the form read (never updatedAt)", () => {
        const opened = new Date("2026-10-16T09:00:00Z");
        const received = new Date("2026-10-16T09:05:00Z");
        // The form opened on Box x 24, linked to tenant unit tu-box.
        const expected = {
          expectedUnit: "Box",
          expectedUnitsPerBox: 24,
          expectedTenantUnitId: "tu-box",
        };
        const underLock = (row: { unit: string; unitsPerBox: number | null }) =>
          prisma.product.findUnique
            .mockResolvedValueOnce({ ...withUnit, updatedAt: received })
            .mockResolvedValueOnce({ ...row, trackedCategoryId: null, updatedAt: received });
        const staleCode = (e: unknown) =>
          (e as { getResponse(): { code?: string } }).getResponse().code;

        it("R1: a purchase received after the form opened (updatedAt moved) does NOT block the unit save", async () => {
          expect(received.getTime()).toBeGreaterThan(opened.getTime());
          underLock({ unit: "Box", unitsPerBox: 24 });
          prisma.tenantUnit.findFirst.mockResolvedValue({ id: "tu-box" });
          lockingTx(jest.fn().mockResolvedValue(0));
          await service.update("prod-1", { unit: "Crate", ...expected } as any, {
            packPrecondition: "internal",
          });
          expect(prisma.product.update).toHaveBeenCalledTimes(1);
          const data = prisma.product.update.mock.calls[0][0].data;
          expect(data.unit).toBe("Crate");
          // the expected values are a check, never columns
          for (const k of Object.keys(expected)) expect(data).not.toHaveProperty(k);
        });

        it("R2: a concurrent rename of the pack word between open and save is a 409 PRODUCT_PACK_STALE, nothing written", async () => {
          underLock({ unit: "Carton", unitsPerBox: 24 }); // Settings > Units renamed Box -> Carton meanwhile
          prisma.tenantUnit.findFirst.mockResolvedValue({ id: "tu-box" });
          lockingTx(jest.fn().mockResolvedValue(0));
          const err = await service
            .update("prod-1", { unit: "Crate", ...expected } as any, {
              packPrecondition: "internal",
            })
            .catch((e: unknown) => e);
          expect(err).toBeInstanceOf(ConflictException);
          expect(staleCode(err)).toBe("PRODUCT_PACK_STALE");
          expect((err as ConflictException).message).toBe(
            "This product changed since you opened it. Reload to see the latest.",
          );
          expect(prisma.product.update).not.toHaveBeenCalled();
        });

        it("a changed pack size since the form opened is the same 409", async () => {
          underLock({ unit: "Box", unitsPerBox: 12 });
          lockingTx(jest.fn().mockResolvedValue(0));
          const err = await service
            .update("prod-1", { unit: "Crate", ...expected } as any, {
              packPrecondition: "internal",
            })
            .catch((e: unknown) => e);
          expect(staleCode(err)).toBe("PRODUCT_PACK_STALE");
          expect(prisma.product.update).not.toHaveBeenCalled();
        });

        it("the same word now naming ANOTHER tenant unit (renamed away, then re-added) is the same 409", async () => {
          underLock({ unit: "Box", unitsPerBox: 24 });
          prisma.tenantUnit.findFirst.mockResolvedValue({ id: "tu-new-box" });
          lockingTx(jest.fn().mockResolvedValue(0));
          const err = await service
            .update("prod-1", { unit: "Crate", ...expected } as any, {
              packPrecondition: "internal",
            })
            .catch((e: unknown) => e);
          expect(staleCode(err)).toBe("PRODUCT_PACK_STALE");
          expect(prisma.tenantUnit.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({ where: { tenantId: "test-tenant", nameKey: "box" } }),
          );
        });

        it("the compare reads the row taken UNDER the pack lock, not the pre-transaction read", async () => {
          // pre-tx read already shows the rename, the locked read shows what the form read: it saves.
          prisma.product.findUnique
            .mockResolvedValueOnce({ ...withUnit, unit: "Carton", updatedAt: received })
            .mockResolvedValueOnce({ unit: "Box", unitsPerBox: 24, trackedCategoryId: null });
          prisma.tenantUnit.findFirst.mockResolvedValue({ id: "tu-box" });
          const exec = jest.fn().mockResolvedValue(0);
          lockingTx(exec);
          await service.update("prod-1", { unit: "Crate", ...expected } as any, {
            packPrecondition: "internal",
          });
          const locks = lockCalls(exec);
          expect(locks.calls).toHaveLength(2);
          // ORDER (N3): both lockProductPack locks (tenant units shared, then the product) are taken
          // BEFORE the locked findUnique, which is the row the compare reads.
          const lockedRead = prisma.product.findUnique.mock.invocationCallOrder[1];
          expect(locks.order[0]).toBeLessThan(locks.order[1]);
          expect(locks.order[1]).toBeLessThan(lockedRead);
          expect(prisma.product.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
            locks.order[0],
          );
          expect(prisma.product.update).toHaveBeenCalledTimes(1);
        });

        it("an INTERNAL writer that sends no expected values keeps today's behaviour (no precondition)", async () => {
          underLock({ unit: "Carton", unitsPerBox: 24 });
          lockingTx(jest.fn().mockResolvedValue(0));
          await service.update("prod-1", { unit: "Crate" } as any, {
            packPrecondition: "internal",
          });
          expect(prisma.product.update).toHaveBeenCalledTimes(1);
        });

        describe("SA-797a: a CLIENT pack field sent without its expected twin is an echo or a 409", () => {
          const CLIENT = {
            packPrecondition: "client" as const,
            clientAgent: "RouteFlow/412 CFNetwork",
          };
          const requiredCode = (e: unknown) =>
            (e as { getResponse(): { code?: string } }).getResponse().code;

          it("N1a: web opened at 24, mobile set 12, web saves a name change sending 24 with expected 24: 409 PRODUCT_PACK_STALE", async () => {
            underLock({ unit: "Box", unitsPerBox: 12 });
            prisma.tenantUnit.findFirst.mockResolvedValue({ id: "tu-box" });
            lockingTx(jest.fn().mockResolvedValue(0));
            const err = await service
              .update("prod-1", { name: "Renamed", unitsPerBox: 24, ...expected } as any, CLIENT)
              .catch((e: unknown) => e);
            expect(staleCode(err)).toBe("PRODUCT_PACK_STALE");
            expect(prisma.product.update).not.toHaveBeenCalled();
          });

          it("N1b (guard): an old client echoing unitsPerBox 12 = current with no expected is accepted, no pack change", async () => {
            underLock({ unit: "Box", unitsPerBox: 12 });
            lockingTx(jest.fn().mockResolvedValue(0));
            await service.update("prod-1", { name: "Renamed", unitsPerBox: 12 } as any, CLIENT);
            expect(prisma.product.update).toHaveBeenCalledTimes(1);
            const data = prisma.product.update.mock.calls[0][0].data;
            expect(data.unitsPerBox ?? 12).toBe(12);
          });

          it("N1c: an old client sending unitsPerBox 6 with no expected is 409 PRODUCT_PACK_PRECONDITION_REQUIRED, nothing written, logged", async () => {
            underLock({ unit: "Box", unitsPerBox: 12 });
            lockingTx(jest.fn().mockResolvedValue(0));
            const warn = jest
              .spyOn((service as any).logger, "warn")
              .mockImplementation(() => undefined);
            const err = await service
              .update("prod-1", { unitsPerBox: 6 } as any, CLIENT)
              .catch((e: unknown) => e);
            expect(err).toBeInstanceOf(ConflictException);
            expect(requiredCode(err)).toBe("PRODUCT_PACK_PRECONDITION_REQUIRED");
            expect((err as ConflictException).message).toBe(
              "Update the app to change this product's pack size.",
            );
            expect(prisma.product.update).not.toHaveBeenCalled();
            const line = String(warn.mock.calls[0]?.[0] ?? "");
            expect(line).toContain("PRODUCT_PACK_PRECONDITION_REQUIRED");
            expect(line).toContain("appVersion=unknown");
            expect(line).toContain("RouteFlow/412 CFNetwork");
            expect(line).toContain("unitsPerBox");
          });

          it("N1c: a client pack WORD change with no expectedUnit is the same 409", async () => {
            underLock({ unit: "Box", unitsPerBox: 12 });
            lockingTx(jest.fn().mockResolvedValue(0));
            const err = await service
              .update("prod-1", { unit: "Crate" } as any, CLIENT)
              .catch((e: unknown) => e);
            expect(requiredCode(err)).toBe("PRODUCT_PACK_PRECONDITION_REQUIRED");
            expect(prisma.product.update).not.toHaveBeenCalled();
          });

          it.each([
            ["an NFD stored word, sent NFC", "Cafe\u0301", "Caf\u00e9"],
            ["a stored word with a trailing space, sent trimmed", "Box ", "Box"],
            ["a case-only echo", "Box", "box"],
          ])(
            "NIT1: %s with no expectedUnit is an echo by unitNameKey: no 409, the stored spelling is kept",
            async (_k, stored, sent) => {
              underLock({ unit: stored, unitsPerBox: 12 });
              lockingTx(jest.fn().mockResolvedValue(0));
              prisma.product.findUnique.mockResolvedValueOnce({
                ...withUnit,
                unit: stored,
                unitsPerBox: 12,
              });
              const res: any = await service.update(
                "prod-1",
                { unit: sent, unitsPerBox: 12 } as any,
                CLIENT,
              );
              // A pure echo writes nothing and answers with the stored spelling.
              expect(prisma.product.update).not.toHaveBeenCalled();
              expect(res.unit).toBe(stored);
            },
          );

          it("N1e: an old client sending unit 'case' (stored 'Case') with no expected*: 200, stored spelling in the response, no product write, no audit row", async () => {
            underLock({ unit: "Case", unitsPerBox: 12 });
            prisma.product.findUnique.mockResolvedValueOnce({
              ...withUnit,
              unit: "Case",
              unitsPerBox: 12,
            });
            lockingTx(jest.fn().mockResolvedValue(0));
            const res: any = await service.update("prod-1", { unit: "case" } as any, CLIENT);
            expect(res.unit).toBe("Case");
            expect(prisma.product.update).not.toHaveBeenCalled();
            expect((prisma as any).auditLog.create).not.toHaveBeenCalled();
            expect((prisma as any).auditLog.createMany).not.toHaveBeenCalled();
          });

          it("NIT2: the logged User-Agent is capped at 256 characters", async () => {
            underLock({ unit: "Box", unitsPerBox: 12 });
            lockingTx(jest.fn().mockResolvedValue(0));
            const warn = jest
              .spyOn((service as any).logger, "warn")
              .mockImplementation(() => undefined);
            await service
              .update("prod-1", { unitsPerBox: 6 } as any, {
                packPrecondition: "client",
                clientAgent: "A".repeat(5000),
              })
              .catch(() => undefined);
            const line = String(warn.mock.calls[0]?.[0] ?? "");
            expect(line).toContain("A".repeat(256));
            expect(line).not.toContain("A".repeat(257));
          });

          it("a client size change WITH its expected twin (read = locked) saves", async () => {
            underLock({ unit: "Box", unitsPerBox: 12 });
            lockingTx(jest.fn().mockResolvedValue(0));
            await service.update(
              "prod-1",
              { unitsPerBox: 6, expectedUnitsPerBox: 12 } as any,
              CLIENT,
            );
            expect(prisma.product.update.mock.calls.at(-1)[0].data.unitsPerBox).toBe(6);
          });

          it("an INTERNAL writer changing the size with no expected is unaffected (guard)", async () => {
            underLock({ unit: "Box", unitsPerBox: 12 });
            lockingTx(jest.fn().mockResolvedValue(0));
            await service.update("prod-1", { unitsPerBox: 6 } as any, {
              packPrecondition: "internal",
            });
            expect(prisma.product.update.mock.calls.at(-1)[0].data.unitsPerBox).toBe(6);
          });
        });
      });
    });

    it("should throw BadRequestException on SKU conflict with another product", async () => {
      prisma.product.findUnique.mockResolvedValue(MOCK_PRODUCT);
      prisma.product.findFirst.mockResolvedValue({ id: "prod-2", sku: "DUP-SKU" });

      await expect(
        service.update("prod-1", { sku: "DUP-SKU" } as any, {
          packPrecondition: "internal",
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it("should throw BadRequestException when unitSku collides with another product's sku/barcode/unitSku", async () => {
      prisma.product.findUnique.mockResolvedValue(MOCK_PRODUCT);
      prisma.product.findFirst.mockResolvedValue({ id: "prod-2" });

      await expect(
        service.update("prod-1", { unitSku: "DUP-UNIT" } as any, {
          packPrecondition: "internal",
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it("syncs variantName with name when renaming a variant (name===variantName invariant)", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        parentProductId: "parent-1",
        variantName: "Strawberry",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { name: "Strawberry Banana" } as any, {
        packPrecondition: "internal",
      });

      expect(prisma.product.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            name: "Strawberry Banana",
            variantName: "Strawberry Banana",
          }),
        }),
      );
    });

    it("does NOT set variantName when renaming a standalone product", async () => {
      prisma.product.findUnique.mockResolvedValue({ ...MOCK_PRODUCT, parentProductId: null });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { name: "Renamed" } as any, {
        packPrecondition: "internal",
      });

      expect(prisma.product.update.mock.calls[0][0].data.variantName).toBeUndefined();
    });
  });

  // ─── isTobacco flag (tobacco_dealer addon) ──────────────────────────────────

  describe("isTobacco flag", () => {
    it("filters findAll by isTobacco", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.count.mockResolvedValue(0);

      await service.findAll({ isTobacco: true } as any);

      expect(prisma.product.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ isTobacco: true }) }),
      );
    });

    it("rejects flagging a product as tobacco without the addon", async () => {
      addonService.hasAddon.mockResolvedValue(false);

      await expect(
        service.create({ name: "Marlboro Red", unit: "pack", isTobacco: true } as any),
      ).rejects.toThrow(ForbiddenException);
      expect(prisma.product.create).not.toHaveBeenCalled();
    });

    it("allows flagging with the addon active", async () => {
      addonService.hasAddon.mockResolvedValue(true);
      prisma.product.findFirst.mockResolvedValue(null);

      await service.create({
        name: "Marlboro Red",
        unit: "pack",
        pricePerUnit: "10.00",
        isTobacco: true,
      } as any);

      expect(addonService.hasAddon).toHaveBeenCalledWith("test-tenant", "tobacco_dealer");
      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ isTobacco: true }) }),
      );
    });

    it("always allows CLEARING the flag (addon revoked)", async () => {
      addonService.hasAddon.mockResolvedValue(false);
      prisma.product.findUnique.mockResolvedValue(MOCK_PRODUCT);
      prisma.product.findFirst.mockResolvedValue(null);

      await service.update("prod-1", { isTobacco: false } as any, {
        packPrecondition: "internal",
      });

      expect(addonService.hasAddon).not.toHaveBeenCalled();
      expect(prisma.product.update).toHaveBeenCalled();
    });
  });

  // ─── isTobacco write-sync (2026-08-24 tobacco→Regulated consolidation) ──────
  // Category is the ONE axis; isTobacco is a derived mirror of membership in
  // the tenant's Tobacco type. See apps/api/src/common/tobacco-category.ts.

  describe("isTobacco write-sync (compliance-pack consolidation)", () => {
    it("PATCH {isTobacco:true} with no category assigns the product to the EXISTING Tobacco type, clearing the subcategory", async () => {
      addonService.hasAddon.mockResolvedValue(true);
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-other",
        trackedSubcategoryId: "sub-other",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue({ id: "tobacco-cat", name: "Tobacco" });
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { isTobacco: true } as any, {
        packPrecondition: "internal",
      });

      expect(prisma.trackedCategory.findFirst).toHaveBeenCalledWith({
        where: { name: { equals: "Tobacco", mode: "insensitive" } },
        select: { id: true, name: true },
      });
      expect(prisma.trackedCategory.create).not.toHaveBeenCalled();
      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.trackedCategoryId).toBe("tobacco-cat");
      expect(data.trackedSubcategoryId).toBeNull();
      expect(data.isTobacco).toBe(true);
    });

    it("PATCH {isTobacco:true} with NO Tobacco type yet creates one with the W1-seed values", async () => {
      addonService.hasAddon.mockResolvedValue(true);
      prisma.product.findUnique.mockResolvedValue({ ...MOCK_PRODUCT, trackedCategoryId: null });
      prisma.product.findFirst.mockResolvedValue(null);
      // Name lookup (no existing Tobacco type) → null; the id lookup the mirror
      // derivation makes after create sees the new row.
      prisma.trackedCategory.findFirst.mockImplementation((args: any) =>
        Promise.resolve(args?.where?.id ? { name: "Tobacco" } : null),
      );
      prisma.trackedCategory.create.mockResolvedValue({ id: "new-tobacco-cat" });
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { isTobacco: true } as any, {
        packPrecondition: "internal",
      });

      expect(prisma.trackedCategory.create).toHaveBeenCalledWith({
        data: {
          tenantId: "test-tenant",
          name: "Tobacco",
          taxType: "NONE",
          requiresLicense: false,
          reportTemplate: "CA_CDTFA",
          reportCadence: "MONTHLY",
          invoiceTreatment: "SEPARATE_INVOICE",
          active: true,
        },
      });
      // Row 430: the seed is audited (no signed-in user is threaded here, so the row says it was the auto-seed).
      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: "tracked-category.created",
          entityType: "TrackedCategory",
          entityId: "new-tobacco-cat",
          userId: null,
          meta: expect.objectContaining({ before: null, via: "tobacco-autoseed" }),
        }),
      });
      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.trackedCategoryId).toBe("new-tobacco-cat");
      expect(data.isTobacco).toBe(true);
    });

    it("the auto-seed audit row names the acting user and the support session behind them (row 430)", async () => {
      addonService.hasAddon.mockResolvedValue(true);
      prisma.product.findUnique.mockResolvedValue({ ...MOCK_PRODUCT, trackedCategoryId: null });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockImplementation((args: any) =>
        Promise.resolve(args?.where?.id ? { name: "Tobacco" } : null),
      );
      prisma.trackedCategory.create.mockResolvedValue({ id: "new-tobacco-cat" });
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { isTobacco: true } as any, {
        packPrecondition: "internal",
        actorId: "u-op",
        impersonatedBy: "sa-1",
      });

      expect(prisma.auditLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          userId: "u-op",
          impersonatedBy: "sa-1",
          meta: expect.objectContaining({ via: "tobacco-autoseed" }),
        }),
      });
    });

    it("PATCH {isTobacco:false} on a Tobacco-type member clears the category and the flag", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "tobacco-cat",
        trackedSubcategoryId: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue({ id: "tobacco-cat", name: "Tobacco" });
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { isTobacco: false } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.trackedCategoryId).toBeNull();
      expect(data.isTobacco).toBe(false);
    });

    it("PATCH {isTobacco:false} KEEPS the regulatory reporting trio", async () => {
      // "Unmark tobacco product" is one unconfirmed menu action that used to
      // write only the boolean. The filing resolves item type / UoM from the
      // product row LIVE, so wiping the trio here would silently restate
      // already-filed periods — and re-flagging never restores it.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        isTobacco: true,
        trackedCategoryId: "tobacco-cat",
        trackedSubcategoryId: null,
        regItemType: "20",
        regUomCase: "CS",
        regUomUnit: "CP",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue({ id: "tobacco-cat", name: "Tobacco" });
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { isTobacco: false } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.trackedCategoryId).toBeNull();
      expect(data.isTobacco).toBe(false);
      expect(data.regItemType).toBeUndefined();
      expect(data.regUomCase).toBeUndefined();
      expect(data.regUomUnit).toBeUndefined();
    });

    it("a quick-toggle the section validations reject does NOT seed a Tobacco type", async () => {
      // The seeded type is CA_CDTFA (no per-product config), so a product
      // carrying stranded reg codes can't move into it. The rejection must land
      // BEFORE the create, or the tenant is left with an orphan regulated
      // section it never had.
      addonService.hasAddon.mockResolvedValue(true);
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-other",
        trackedSubcategoryId: null,
        regItemType: "20",
        regUomCase: "CS",
        regUomUnit: "CP",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue(null); // no Tobacco type yet

      await expect(
        service.update("prod-1", { isTobacco: true } as any, {
          packPrecondition: "internal",
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.trackedCategory.create).not.toHaveBeenCalled();
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it("PATCH {isTobacco:false} on a product NOT in the Tobacco type leaves the category untouched", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-other",
        trackedSubcategoryId: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);
      // Name lookup → the tenant's Tobacco type exists; the mirror derivation's
      // id lookup of "sec-other" → a non-Tobacco section.
      prisma.trackedCategory.findFirst.mockImplementation((args: any) =>
        Promise.resolve(
          args?.where?.id ? { name: "Other" } : { id: "tobacco-cat", name: "Tobacco" },
        ),
      );
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { isTobacco: false } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.trackedCategoryId).toBeUndefined();
      // Section didn't change, but isTobacco was explicitly sent — direct write.
      expect(data.isTobacco).toBe(false);
    });

    it("PATCH {trackedCategoryId:<nonTobacco>} on a flagged product writes isTobacco:false", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        isTobacco: true,
        trackedCategoryId: "tobacco-cat",
        trackedSubcategoryId: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue({ name: "Produce" });
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { trackedCategoryId: "sec-produce" } as any, {
        packPrecondition: "internal",
      });

      expect(prisma.trackedCategory.findFirst).toHaveBeenCalledWith({
        where: { id: "sec-produce" },
        select: { name: true },
      });
      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.isTobacco).toBe(false);
    });

    it("PATCH {trackedCategoryId:<tobaccoId>} writes isTobacco:true even without dto.isTobacco", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-other",
        trackedSubcategoryId: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue({ name: "Tobacco" });
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { trackedCategoryId: "tobacco-cat" } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.isTobacco).toBe(true);
    });

    it("an unrelated PATCH (rename/price) performs NO trackedCategory lookup and leaves isTobacco out of the update data", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { pricePerUnit: "9.99" } as any, {
        packPrecondition: "internal",
      });

      expect(prisma.trackedCategory.findUnique).not.toHaveBeenCalled();
      expect(prisma.trackedCategory.findFirst).not.toHaveBeenCalled();
      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.isTobacco).toBeUndefined();
    });

    it("create with {isTobacco:true} and no category links the product into the Tobacco type and flags it", async () => {
      addonService.hasAddon.mockResolvedValue(true);
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue({ id: "tobacco-cat", name: "Tobacco" });
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({
        name: "Marlboro Red",
        unit: "pack",
        pricePerUnit: "10.00",
        isTobacco: true,
      } as any);

      expect(prisma.trackedCategory.create).not.toHaveBeenCalled();
      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ trackedCategoryId: "tobacco-cat", isTobacco: true }),
        }),
      );
    });
  });

  // ─── regulated section + subcategory (Phase 4) ──────────────────────────────

  describe("regulated section + subcategory", () => {
    it("tags a product with a valid section + subcategory", async () => {
      prisma.product.findFirst.mockResolvedValue(null); // name + sku checks
      prisma.trackedSubcategory.findFirst.mockResolvedValue({ trackedCategoryId: "sec-1" });
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({
        name: "Marlboro",
        sku: "MAR-1",
        unit: "pack",
        pricePerUnit: "10",
        trackedCategoryId: "sec-1",
        trackedSubcategoryId: "sub-1",
      } as any);

      expect(prisma.trackedSubcategory.findFirst).toHaveBeenCalledWith({
        where: { id: "sub-1" },
        select: { trackedCategoryId: true },
      });
      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            trackedCategoryId: "sec-1",
            trackedSubcategoryId: "sub-1",
          }),
        }),
      );
    });

    it("rejects a subcategory that belongs to a different section", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedSubcategory.findFirst.mockResolvedValue({ trackedCategoryId: "OTHER" });

      await expect(
        service.create({
          name: "X",
          sku: "X-1",
          unit: "pack",
          pricePerUnit: "1",
          trackedCategoryId: "sec-1",
          trackedSubcategoryId: "sub-1",
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.product.create).not.toHaveBeenCalled();
    });

    it("rejects a subcategory with no section (short-circuits before any lookup)", async () => {
      prisma.product.findFirst.mockResolvedValue(null);

      await expect(
        service.create({
          name: "X",
          sku: "X-2",
          unit: "pack",
          pricePerUnit: "1",
          trackedSubcategoryId: "sub-1",
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.trackedSubcategory.findFirst).not.toHaveBeenCalled();
    });

    it("clears the subcategory when the section is cleared on update", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-1",
        trackedSubcategoryId: "sub-1",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { trackedCategoryId: null } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.trackedCategoryId).toBeNull();
      expect(data.trackedSubcategoryId).toBeNull();
    });

    it("a variant inherits the parent's section + subcategory when the DTO omits them", async () => {
      // product.findFirst serves both the name/sku conflict checks (no where.id)
      // and the converted parent load (where.id === parentProductId).
      const PARENT = {
        isActive: true,
        kind: "STANDARD",
        parentProductId: null,
        priceTier2: 1,
        priceTier3: 1,
        priceTier4: 1,
        priceTier5: 1,
        category: "Vapes",
        unitsPerBox: 1,
        costingMethod: "AVCO",
        standardCost: 1,
        isTobacco: false,
        trackedCategoryId: "sec-1",
        trackedSubcategoryId: "sub-1",
      };
      prisma.product.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where?.id === "parent-1" ? PARENT : null),
      );
      prisma.trackedSubcategory.findFirst.mockResolvedValue({ trackedCategoryId: "sec-1" });
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create(
        {
          name: "Strawberry",
          variantName: "Strawberry",
          parentProductId: "parent-1",
          unit: "each",
          pricePerUnit: "30",
        } as any,
        { reparentVia: "editor" },
      );

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            trackedCategoryId: "sec-1",
            trackedSubcategoryId: "sub-1",
          }),
        }),
      );
    });
  });

  // ─── regulatory reporting config (per-product item type / UoM, WP6) ────────
  // The vocabulary itself (item types → legal UoM codes, which templates carry
  // per-product config) lives in regulated/template-registry.ts; item type "1"
  // (Cigarettes) allows CP/CS/CC, item type "2" (Cigars) allows SB/SC/SD/SF —
  // see TX_COMPTROLLER in that file for the full list.

  describe("regulatory reporting config", () => {
    const TX_CATEGORY = { name: "Tobacco", reportTemplate: "TX_COMPTROLLER" };
    const GENERIC_CATEGORY = { name: "Produce", reportTemplate: "GENERIC" };

    it("saves a product with no regulatory config with no extra trackedCategory lookup", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({
        name: "Plain Widget",
        sku: "PW-2",
        unit: "each",
        pricePerUnit: "2",
      } as any);

      expect(prisma.trackedCategory.findFirst).not.toHaveBeenCalled();
    });

    it("persists valid TX Comptroller codes", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue(TX_CATEGORY);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({
        name: "Marlboro Red",
        sku: "MAR-2",
        unit: "pack",
        pricePerUnit: "10",
        trackedCategoryId: "sec-tx",
        regItemType: "1",
        regUomCase: "CC",
        regUomUnit: "CP",
      } as any);

      expect(prisma.trackedCategory.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "sec-tx" } }),
      );
      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            regItemType: "1",
            regUomCase: "CC",
            regUomUnit: "CP",
          }),
        }),
      );
    });

    it("rejects regulatory config with no section (short-circuits before any lookup)", async () => {
      prisma.product.findFirst.mockResolvedValue(null);

      await expect(
        service.create({
          name: "X",
          sku: "X-3",
          unit: "pack",
          pricePerUnit: "1",
          regItemType: "1",
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.trackedCategory.findFirst).not.toHaveBeenCalled();
      expect(prisma.product.create).not.toHaveBeenCalled();
    });

    it("rejects an invalid item type", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue(TX_CATEGORY);

      await expect(
        service.create({
          name: "X",
          sku: "X-4",
          unit: "pack",
          pricePerUnit: "1",
          trackedCategoryId: "sec-tx",
          regItemType: "99",
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.product.create).not.toHaveBeenCalled();
    });

    it("rejects a UoM that is not valid for the chosen item type", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue(TX_CATEGORY);

      await expect(
        service.create({
          name: "X",
          sku: "X-5",
          unit: "pack",
          pricePerUnit: "1",
          trackedCategoryId: "sec-tx",
          regItemType: "1", // Cigarettes
          regUomUnit: "WO", // Tobacco-only UoM
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.product.create).not.toHaveBeenCalled();
    });

    it("rejects a UoM that belongs to a DIFFERENT item type when the item type is set", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue(TX_CATEGORY);

      await expect(
        service.create({
          name: "X",
          sku: "X-6",
          unit: "pack",
          pricePerUnit: "1",
          trackedCategoryId: "sec-tx",
          regItemType: "2", // Cigars
          regUomCase: "CC", // valid for Cigarettes ("1"), not Cigars
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.product.create).not.toHaveBeenCalled();
    });

    it("rejects regulatory config on a section whose template has no per-product config", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue(GENERIC_CATEGORY);

      await expect(
        service.create({
          name: "X",
          sku: "X-7",
          unit: "pack",
          pricePerUnit: "1",
          trackedCategoryId: "sec-generic",
          regItemType: "1",
        } as any),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.product.create).not.toHaveBeenCalled();
    });

    it("a variant inherits the parent's regulatory trio when the DTO omits the section", async () => {
      const PARENT = {
        isActive: true,
        kind: "STANDARD",
        parentProductId: null,
        priceTier2: 1,
        priceTier3: 1,
        priceTier4: 1,
        priceTier5: 1,
        category: "Tobacco",
        unitsPerBox: 1,
        costingMethod: "AVCO",
        standardCost: 1,
        isTobacco: false,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: "CC",
        regUomUnit: "CP",
      };
      prisma.product.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where?.id === "parent-tx" ? PARENT : null),
      );
      prisma.trackedCategory.findFirst.mockResolvedValue(TX_CATEGORY);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create(
        {
          name: "Menthol",
          variantName: "Menthol",
          parentProductId: "parent-tx",
          unit: "pack",
          pricePerUnit: "10",
        } as any,
        { reparentVia: "editor" },
      );

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            trackedCategoryId: "sec-tx",
            regItemType: "1",
            regUomCase: "CC",
            regUomUnit: "CP",
          }),
        }),
      );
    });

    it("an explicit DTO value on one field beats inheritance while the others still inherit", async () => {
      const PARENT = {
        isActive: true,
        kind: "STANDARD",
        parentProductId: null,
        priceTier2: 1,
        priceTier3: 1,
        priceTier4: 1,
        priceTier5: 1,
        category: "Tobacco",
        unitsPerBox: 1,
        costingMethod: "AVCO",
        standardCost: 1,
        isTobacco: false,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: "CC",
        regUomUnit: "CP",
      };
      prisma.product.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where?.id === "parent-tx" ? PARENT : null),
      );
      prisma.trackedCategory.findFirst.mockResolvedValue(TX_CATEGORY);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create(
        {
          name: "Menthol",
          variantName: "Menthol",
          parentProductId: "parent-tx",
          unit: "pack",
          pricePerUnit: "10",
          regUomUnit: "CS", // explicit override of the parent's "CP"
        } as any,
        { reparentVia: "editor" },
      );

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            regItemType: "1", // still inherited
            regUomCase: "CC", // still inherited
            regUomUnit: "CS", // explicit DTO value wins
          }),
        }),
      );
    });

    it("clears all three fields on update when the section is cleared, without re-validating them", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: "CC",
        regUomUnit: "CP",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { trackedCategoryId: null } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.regItemType).toBeNull();
      expect(data.regUomCase).toBeNull();
      expect(data.regUomUnit).toBeNull();
      expect(prisma.trackedCategory.findFirst).not.toHaveBeenCalled();
    });

    // ─── fix round: unconditional section-clear + narrowed validation gate ────

    it("clears the trio even when the request ALSO sends an explicit reg code alongside the section clear", async () => {
      // Regression for the bug: the old auto-clear was gated on `existing.*`, so
      // when the product had NO prior reg config, sending trackedCategoryId: null
      // together with regItemType let the raw dto spread leak the code through.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: null,
        regUomCase: null,
        regUomUnit: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { trackedCategoryId: null, regItemType: "1" } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.regItemType).toBeNull();
      expect(data.regUomCase).toBeNull();
      expect(data.regUomUnit).toBeNull();
    });

    it("still clears all three fields when a product that HAD reg config has its section cleared", async () => {
      // Keep-it-green guard: the unconditional clear must not lose this
      // previously-passing behavior for a product carrying real config.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: null, // TX Comptroller commonly leaves case UoM unset
        regUomUnit: "CP",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { trackedCategoryId: null } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.regItemType).toBeNull();
      expect(data.regUomCase).toBeNull();
      expect(data.regUomUnit).toBeNull();
    });

    it("resolves an unrelated field edit without validating a stale trio left behind by a template change", async () => {
      // The section's template no longer carries per-product config (GENERIC),
      // but the product still has a leftover regItemType from before the switch.
      // A rename must not re-validate that stale config and 400.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-generic",
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: null,
        regUomUnit: null,
      });
      prisma.product.findFirst.mockResolvedValue(null); // name-uniqueness check
      prisma.product.update.mockResolvedValue({ ...MOCK_PRODUCT, name: "Renamed" });

      await expect(
        service.update("prod-1", { name: "Renamed" } as any, {
          packPrecondition: "internal",
        }),
      ).resolves.toBeDefined();

      expect(prisma.trackedCategory.findFirst).not.toHaveBeenCalled();
      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.regItemType).toBeUndefined();
      expect(data.regUomCase).toBeUndefined();
      expect(data.regUomUnit).toBeUndefined();
    });

    it("still validates and persists explicit reg codes when the request touches the trio", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: null,
        regUomCase: null,
        regUomUnit: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue(TX_CATEGORY);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { regItemType: "1", regUomUnit: "CP" } as any, {
        packPrecondition: "internal",
      });

      expect(prisma.trackedCategory.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "sec-tx" } }),
      );
      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.regItemType).toBe("1");
      expect(data.regUomUnit).toBe("CP");
    });

    it("still 400s when a request touching only the UoM conflicts with the product's stored item type", async () => {
      // Proves the narrowed guard still validates against `existing.*` (not just
      // the dto) when the request DOES touch the trio.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: "1", // Cigarettes — stored, not re-sent in this PATCH
        regUomCase: "CC",
        regUomUnit: "CP",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue(TX_CATEGORY);

      await expect(
        service.update("prod-1", { regUomUnit: "WO" } as any, {
          packPrecondition: "internal",
        }), // Tobacco-only UoM, invalid for item type "1"
      ).rejects.toThrow(BadRequestException);
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    // ─── stranded config must stay editable, and detached config must survive ──

    it("rejects a section move that would strand codes under a template with no per-product config", async () => {
      // A MOVE re-validates: the ledger keeps the OLD section but the report reads
      // the product's codes live, so carrying them into a template that can't
      // express them would silently restate already-filed periods. Rejected rather
      // than auto-cleared — both forms clear the trio client-side on a section
      // change, so an API-direct caller has to send the nulls itself.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: null,
        regUomUnit: "CP",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue(GENERIC_CATEGORY);

      await expect(
        service.update("prod-1", { trackedCategoryId: "sec-generic" } as any, {
          packPrecondition: "internal",
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it("accepts a section move that also clears the trio, the way both product forms send it", async () => {
      // The web/mobile forms reset all three codes when the section changes, so the
      // effective trio is empty and assertRegConfigValid short-circuits before any
      // lookup — but the write-sync mirror derivation (WP1) still looks up the
      // target category's name to keep isTobacco in sync with the move.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: null,
        regUomUnit: "CP",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue({ name: "Produce" });
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await expect(
        service.update(
          "prod-1",
          {
            trackedCategoryId: "sec-generic",
            regItemType: null,
            regUomCase: null,
            regUomUnit: null,
          } as any,
          { packPrecondition: "internal" },
        ),
      ).resolves.toBeDefined();

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.regItemType).toBeNull();
      expect(data.regUomCase).toBeNull();
      expect(data.regUomUnit).toBeNull();
      // Mirror derivation (WP1): the move to a non-Tobacco section clears isTobacco.
      expect(data.isTobacco).toBe(false);
    });

    it("accepts a section move that echoes an unchanged trio still valid for the new template", async () => {
      // Same TX Comptroller vocabulary on both sides — the move re-validates and
      // passes, so a legitimate reshuffle between regulated sections still works.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: null,
        regUomUnit: "CP",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue(TX_CATEGORY);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await expect(
        service.update(
          "prod-1",
          {
            trackedCategoryId: "sec-tx-2",
            regItemType: "1",
            regUomCase: null,
            regUomUnit: "CP",
          } as any,
          { packPrecondition: "internal" },
        ),
      ).resolves.toBeDefined();

      expect(prisma.trackedCategory.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "sec-tx-2" } }),
      );
      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.regItemType).toBe("1");
      expect(data.regUomUnit).toBe("CP");
    });

    it("moves an unconfigured product between sections: assertRegConfigValid takes no extra lookup, the mirror derivation does", async () => {
      // Nothing to strand — the empty effective trio short-circuits the
      // reg-config validator, so THAT lookup is skipped. The write-sync mirror
      // derivation (WP1) still looks up the target category's name separately,
      // to keep isTobacco in sync with the move.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-tx",
        trackedSubcategoryId: null,
        regItemType: null,
        regUomCase: null,
        regUomUnit: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedCategory.findFirst.mockResolvedValue({ name: "Produce" });
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await expect(
        service.update("prod-1", { trackedCategoryId: "sec-generic" } as any, {
          packPrecondition: "internal",
        }),
      ).resolves.toBeDefined();

      expect(prisma.trackedCategory.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: "sec-generic" } }),
      );
      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.isTobacco).toBe(false);
    });

    it("accepts the product form echoing an unchanged trio back for a stranded product", async () => {
      // The web detail form always sends all three keys, even when the section's
      // template makes it render none of them — an unchanged echo must never 400.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-generic",
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: null,
        regUomUnit: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await expect(
        service.update(
          "prod-1",
          {
            pricePerUnit: "12",
            trackedCategoryId: "sec-generic",
            regItemType: "1",
            regUomCase: null,
            regUomUnit: null,
          } as any,
          { packPrecondition: "internal" },
        ),
      ).resolves.toBeDefined();

      expect(prisma.trackedCategory.findFirst).not.toHaveBeenCalled();
    });

    it("rejects a reg code sent for a product that already has no section", async () => {
      // Nothing TRANSITIONS here (null → null), so the auto-clear does not fire and
      // there is no section whose template could validate the code — rejected rather
      // than silently coerced to null, exactly as create() rejects the same input.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: null,
        trackedSubcategoryId: null,
        regItemType: null,
        regUomCase: null,
        regUomUnit: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);

      await expect(
        service.update("prod-1", { trackedCategoryId: null, regItemType: "1" } as any, {
          packPrecondition: "internal",
        }),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.product.update).not.toHaveBeenCalled();
    });

    it("keeps a detached product's regulatory config through an unrelated edit", async () => {
      // Products detached from their section keep backfilled codes so their
      // historic ledger rows still report an item type / UoM. A price edit (or the
      // form echoing the section back as null) must not erase them.
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: null,
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: null,
        regUomUnit: "CP",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { pricePerUnit: "12" } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.regItemType).toBeUndefined();
      expect(data.regUomCase).toBeUndefined();
      expect(data.regUomUnit).toBeUndefined();
    });

    it("keeps a detached product's regulatory config when the form echoes it with a null section", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: null,
        trackedSubcategoryId: null,
        regItemType: "1",
        regUomCase: null,
        regUomUnit: "CP",
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update(
        "prod-1",
        {
          trackedCategoryId: null,
          regItemType: "1",
          regUomCase: null,
          regUomUnit: "CP",
        } as any,
        { packPrecondition: "internal" },
      );

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.regItemType).toBe("1");
      expect(data.regUomUnit).toBe("CP");
    });
  });

  // ─── category sync (one-category-axis rule) ─────────────────────────────────

  describe("category sync — create", () => {
    it("a structured subcategory's name WINS the category resolution over dto.category", async () => {
      prisma.product.findFirst.mockResolvedValue(null); // name/sku checks
      prisma.trackedSubcategory.findFirst
        .mockResolvedValueOnce({ trackedCategoryId: "sec-1" }) // assertSubcategoryInSection
        .mockResolvedValueOnce({ name: "Zyn" }); // sync fetch
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({
        name: "Zyn Pouches",
        sku: "ZYN-1",
        unit: "can",
        pricePerUnit: "5",
        category: "Tobacco", // must be ignored — the structured name wins
        trackedCategoryId: "sec-1",
        trackedSubcategoryId: "sub-1",
      } as any);

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ category: "Zyn" }),
        }),
      );
    });

    it("with a type but NO subcategory, dto.category is preserved untouched", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({
        name: "Loose Tobacco",
        sku: "LT-1",
        unit: "pack",
        pricePerUnit: "5",
        category: "Rolling",
        trackedCategoryId: "sec-1",
      } as any);

      expect(prisma.trackedSubcategory.findFirst).not.toHaveBeenCalled();
      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ category: "Rolling" }),
        }),
      );
    });

    it("non-regulated creates are unaffected (no trackedSubcategory lookup at all)", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create({
        name: "Plain Widget",
        sku: "PW-1",
        unit: "each",
        pricePerUnit: "2",
        category: "Hardware",
      } as any);

      expect(prisma.trackedSubcategory.findFirst).not.toHaveBeenCalled();
      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ category: "Hardware" }) }),
      );
    });

    it("a variant inheriting the parent's regulated pair also gets the synced category name", async () => {
      const PARENT = {
        isActive: true,
        kind: "STANDARD",
        parentProductId: null,
        priceTier2: 1,
        priceTier3: 1,
        priceTier4: 1,
        priceTier5: 1,
        category: "Vapes",
        unitsPerBox: 1,
        costingMethod: "AVCO",
        standardCost: 1,
        isTobacco: false,
        trackedCategoryId: "sec-1",
        trackedSubcategoryId: "sub-1",
      };
      prisma.product.findFirst.mockImplementation(({ where }: any) =>
        Promise.resolve(where?.id === "parent-1" ? PARENT : null),
      );
      prisma.trackedSubcategory.findFirst
        .mockResolvedValueOnce({ trackedCategoryId: "sec-1" }) // assertSubcategoryInSection
        .mockResolvedValueOnce({ name: "Mint Vape" }); // sync fetch
      prisma.product.create.mockResolvedValue(MOCK_PRODUCT);

      await service.create(
        {
          name: "Mint",
          variantName: "Mint",
          parentProductId: "parent-1",
          unit: "each",
          pricePerUnit: "30",
        } as any,
        { reparentVia: "editor" },
      );

      expect(prisma.product.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ category: "Mint Vape" }),
        }),
      );
    });
  });

  describe("category sync — update", () => {
    it("setting a subcategory forces category to its name (dto.category ignored)", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        trackedCategoryId: "sec-1",
        trackedSubcategoryId: null,
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.trackedSubcategory.findFirst
        .mockResolvedValueOnce({ trackedCategoryId: "sec-1" }) // assertSubcategoryInSection
        .mockResolvedValueOnce({ name: "Juul Pods" }); // sync fetch
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update(
        "prod-1",
        {
          trackedCategoryId: "sec-1",
          trackedSubcategoryId: "sub-1",
          category: "Vapes", // must be overridden
        } as any,
        { packPrecondition: "internal" },
      );

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.category).toBe("Juul Pods");
    });

    it("clearing the subcategory clears a category that was synced to its name", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        category: "Juul Pods", // synced to the (about-to-be-cleared) sub's name
        trackedCategoryId: "sec-1",
        trackedSubcategoryId: "sub-1",
        trackedSubcategory: { id: "sub-1", name: "Juul Pods", trackedCategoryId: "sec-1" },
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { trackedSubcategoryId: null } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.trackedSubcategoryId).toBeNull();
      expect(data.category).toBeNull();
    });

    it("clearing the subcategory leaves a DIVERGED (manually edited) category alone", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        category: "My Custom Label", // diverged from the synced name
        trackedCategoryId: "sec-1",
        trackedSubcategoryId: "sub-1",
        trackedSubcategory: { id: "sub-1", name: "Juul Pods", trackedCategoryId: "sec-1" },
      });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { trackedSubcategoryId: null } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.trackedSubcategoryId).toBeNull();
      expect(data.category).toBeUndefined();
    });

    it("a category-only edit on a structured product is forced back to the synced name", async () => {
      prisma.product.findUnique.mockResolvedValue({
        ...MOCK_PRODUCT,
        category: "Juul Pods",
        trackedCategoryId: "sec-1",
        trackedSubcategoryId: "sub-1",
        trackedSubcategory: { id: "sub-1", name: "Juul Pods", trackedCategoryId: "sec-1" },
      });
      prisma.product.findFirst.mockResolvedValue(null);
      // Re-validation of the unchanged pair on every update() call.
      prisma.trackedSubcategory.findFirst.mockResolvedValue({ trackedCategoryId: "sec-1" });
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { category: "Vapes" } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.category).toBe("Juul Pods");
    });

    it("a category-only edit on a NON-regulated product is untouched", async () => {
      prisma.product.findUnique.mockResolvedValue({ ...MOCK_PRODUCT, category: "Produce" });
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.update.mockResolvedValue(MOCK_PRODUCT);

      await service.update("prod-1", { category: "Groceries" } as any, {
        packPrecondition: "internal",
      });

      const data = prisma.product.update.mock.calls[0][0].data;
      expect(data.category).toBe("Groceries");
      expect(prisma.trackedSubcategory.findFirst).not.toHaveBeenCalled();
    });
  });

  // ─── importFromZoho — opening stock baseline (B562 follow-up) ─────────────
  //
  // Writing an opening balance straight onto currentStock with no
  // StockMovement permanently "gaps" the product: inventory.service.ts's
  // replayProduct (replayed from a running stock of 0) can never account for
  // where that quantity came from, so it refuses EVERY future backdated
  // purchase/adjustment on it (ConflictException, B562). Modelling the
  // opening stock as a PURCHASE movement — exactly like a real recordPurchase
  // — gives the replay a legitimate baseline instead.
  describe("importFromZoho — opening stock baseline (B562 follow-up)", () => {
    it("writes a PURCHASE movement carrying the opening qty + cost when currentStock is nonzero", async () => {
      prisma.product.findFirst.mockResolvedValue(null); // no name/sku/barcode collisions
      prisma.product.create.mockResolvedValue({ id: "new-prod-1" });
      // a freshly created product starts at 0 on hand: the opening row is its whole stock
      stock.setState((ids) => ids.map((id) => ({ id, currentStock: 0, averageCost: null })));

      const result = await service.importFromZoho({
        items: [
          { name: "Widget", unit: "each", pricePerUnit: 5, currentStock: "40", averageCost: "3" },
        ],
      } as any);

      expect(result.created).toBe(1);
      expect(prisma.stockMovement.create).toHaveBeenCalledTimes(1);
      const data = prisma.stockMovement.create.mock.calls[0][0].data;
      expect(data.productId).toBe("new-prod-1");
      expect(data.type).toBe("PURCHASE");
      expect(data.quantity.toString()).toBe("40");
      expect(data.unitCost.toString()).toBe("3");
      expect(data.stockAfter.toString()).toBe("40");
    });

    it("writes NO movement when currentStock is zero/absent (unchanged prior behavior)", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue({ id: "new-prod-2" });

      const result = await service.importFromZoho({
        items: [{ name: "Widget", unit: "each", pricePerUnit: 5 }],
      } as any);

      expect(result.created).toBe(1);
      expect(prisma.stockMovement.create).not.toHaveBeenCalled();
    });

    // Pre-merge review gate Q1: a fresh import with opening stock but NO cost
    // must leave the PURCHASE movement's unitCost null (never 0 — 0 is a real,
    // costed value that would poison the very first weighted-average replay),
    // and the product itself must be created with averageCost null.
    it("writes a null unitCost (not 0) and creates the product with averageCost null when the import has no cost", async () => {
      prisma.product.findFirst.mockResolvedValue(null);
      prisma.product.create.mockResolvedValue({ id: "new-prod-3" });

      const result = await service.importFromZoho({
        items: [{ name: "Widget", unit: "each", pricePerUnit: 5, currentStock: "40" }],
      } as any);

      expect(result.created).toBe(1);
      const createArgs = prisma.product.create.mock.calls[0][0].data;
      expect(createArgs.averageCost).toBeNull();

      expect(prisma.stockMovement.create).toHaveBeenCalledTimes(1);
      const data = prisma.stockMovement.create.mock.calls[0][0].data;
      expect(data.unitCost).toBeNull();
    });
  });
});

// ─── bulkDelete — REG-B24 / T-B24a (destructive-write guard) ────────────────
//
// bulkDelete() today hard-deletes every id unconditionally in one
// unconditional transaction and returns `{ deleted: ids.length }` — see the
// "delete all dependent records first" comment on the method itself. R1
// requires per-id classification instead: active order items -> SKIPPED
// (reported by name); any other order/invoice/stock/bill reference ->
// SOFT-DELETE (`isActive:false`, the referencing rows left intact);
// reference-free -> hard delete. createMockPrisma()'s model methods are
// stateless jest.fn()s that just replay a configured return value — they
// cannot prove "B's invoiceItem rows survived the call", only that some
// deleteMany was invoked with some args. This describe therefore builds its
// OWN small, stateful fake datastore (scoped to this block only) so the
// surviving/removed rows can be inspected after the call — the same
// reasoning as the "vacuity trap" callout in test-plan.md, applied here to
// reference-integrity rather than tenancy: no multi-tenant partitioning is at
// stake in this scenario, so unlike the tenancy specs this fake does not need
// to route through the real _wrapTxWithTenant.

type FakeProductRow = {
  id: string;
  name: string;
  isActive: boolean;
  tenantId?: string;
  sku?: string | null;
};
type FakeRefRow = {
  id: string;
  productId: string;
  status?: string;
  // Relation payload so a classification query can filter through the parent
  // order (`where: { order: { status: { notIn: [...] } } }`) as well as on the
  // item's own status — both shapes are legitimate implementations of R1.
  order?: { status: string };
};

function refWhereMatches(row: any, where?: any): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]: [string, any]) => {
    const val = row[key];
    if (cond && typeof cond === "object" && !Array.isArray(cond)) {
      if (cond.in) return cond.in.includes(val);
      if (cond.notIn) return !cond.notIn.includes(val);
      if ("not" in cond) return val !== cond.not;
      if ("equals" in cond) return val === cond.equals;
      // No scalar operator on this object ⇒ it is a nested RELATION filter
      // (e.g. `order: { status: { notIn: [...] } }`). Recurse into the row's
      // relation payload rather than falling through to `val === cond`, which
      // would make every relation-scoped query silently match nothing and pin
      // the test to one particular implementation shape.
      return refWhereMatches(val ?? {}, cond);
    }
    return val === cond;
  });
}

function makeBulkDeleteReferenceStore() {
  const advisoryLocks: string[] = [];
  const products: FakeProductRow[] = [
    { id: "prod-a", name: "Product A", isActive: true, tenantId: "test-tenant" },
    // B and D carry codes (M1 / A1) so the clearAll lock-set probe below can tell ONE sorted set from per-product locks.
    { id: "prod-b", name: "Product B", isActive: true, tenantId: "test-tenant", sku: "M1" },
    { id: "prod-c", name: "Product C", isActive: true, tenantId: "test-tenant" },
    { id: "prod-d", name: "Product D", isActive: true, tenantId: "test-tenant", sku: "A1" },
  ];
  // A: an in-flight order item — the ACTIVE reference that must SKIP it.
  // B: a SETTLED order item plus a historical invoice line — references, but
  //    not active ones, so B must be soft-deleted rather than skipped, and
  //    both rows must survive.
  // Statuses are real `enum ItemStatus` / `enum OrderStatus` members
  // (schema.prisma) — ItemStatus has no IN_PROGRESS, so an implementation
  // classifying active as `status: { in: [PENDING, CONFIRMED, PARTIAL] }`
  // matches oi-1 and not oi-2, exactly as intended.
  const orderItems: FakeRefRow[] = [
    { id: "oi-1", productId: "prod-a", status: "CONFIRMED", order: { status: "CONFIRMED" } },
    { id: "oi-2", productId: "prod-b", status: "DELIVERED", order: { status: "DELIVERED" } },
  ];
  const invoiceItems: FakeRefRow[] = [
    { id: "ii-1", productId: "prod-b" },
    { id: "ii-2", productId: "prod-d" },
  ];
  // C: no rows anywhere — the reference-free, hard-delete case.

  // Relation name (as it appears on `Product` in schema.prisma) → the seeded rows behind it.
  // Only the two that carry rows need entries; anything else legitimately counts zero.
  const relationRowsByName: Record<string, FakeRefRow[]> = {
    orderItems: orderItems,
    invoiceItems: invoiceItems,
  };
  const countRefsFor = (relation: string, productId: string) =>
    (relationRowsByName[relation] ?? []).filter((r) => r.productId === productId).length;

  const productModel = {
    findUnique: jest.fn(async ({ where }: any) => products.find((p) => p.id === where.id) ?? null),
    findFirst: jest.fn(
      async ({ where }: any = {}) => products.find((p) => refWhereMatches(p, where)) ?? null,
    ),
    // `include: { _count: { select: { orderItems: true, … } } }` is a perfectly natural way to
    // write R1's classification pass in one query. Honour the projection rather than returning
    // rows without `_count`, or that implementation dies on `undefined` — an ERROR, not the
    // assertion failure this test is meant to produce.
    findMany: jest.fn(async ({ where, include }: any = {}) => {
      const matched = products.filter((p) => refWhereMatches(p, where));
      const counted = include?._count?.select ?? include?._count;
      if (!counted) return matched;
      return matched.map((p) => ({
        ...p,
        _count: Object.fromEntries(
          Object.keys(counted).map((rel) => [rel, countRefsFor(rel, p.id)]),
        ),
      }));
    }),
    count: jest.fn(
      async ({ where }: any = {}) => products.filter((p) => refWhereMatches(p, where)).length,
    ),
    update: jest.fn(async ({ where, data }: any) => {
      const row = products.find((p) => p.id === where.id);
      if (!row) throw new Error(`no product ${where.id}`);
      Object.assign(row, data);
      return { ...row };
    }),
    updateMany: jest.fn(async ({ where, data }: any = {}) => {
      const matched = products.filter((p) => refWhereMatches(p, where));
      matched.forEach((p) => Object.assign(p, data));
      return { count: matched.length };
    }),
    delete: jest.fn(async ({ where }: any) => {
      const idx = products.findIndex((p) => p.id === where.id);
      if (idx === -1) throw new Error(`no product ${where.id}`);
      return products.splice(idx, 1)[0];
    }),
    deleteMany: jest.fn(async ({ where }: any = {}) => {
      const before = products.length;
      const keep = products.filter((p) => !refWhereMatches(p, where));
      products.length = 0;
      products.push(...keep);
      return { count: before - products.length };
    }),
  };

  // Read surface is deliberately broad (findMany / findFirst / count / groupBy)
  // so R1's per-id classification can be written any of the natural ways —
  // one grouped query, one query per id, or an existence probe — without the
  // fixture dying on `… is not a function`. A TypeError is an ERROR, not the
  // assertion failure this test is supposed to produce.
  const refModel = (rows: FakeRefRow[]) => ({
    findMany: jest.fn(async ({ where }: any = {}) => rows.filter((r) => refWhereMatches(r, where))),
    findFirst: jest.fn(
      async ({ where }: any = {}) => rows.find((r) => refWhereMatches(r, where)) ?? null,
    ),
    count: jest.fn(
      async ({ where }: any = {}) => rows.filter((r) => refWhereMatches(r, where)).length,
    ),
    groupBy: jest.fn(async ({ where }: any = {}) => rows.filter((r) => refWhereMatches(r, where))),
    // Write surface too: an implementation that detaches historical references
    // (`productId: null`) or stamps them instead of counting them is a legitimate
    // reading of R1, and must fail on the assertions below rather than on
    // `update is not a function`.
    update: jest.fn(async ({ where, data }: any = {}) => {
      const row = rows.find((r) => r.id === where?.id) ?? null;
      if (row) Object.assign(row, data);
      return row;
    }),
    updateMany: jest.fn(async ({ where, data }: any = {}) => {
      const matched = rows.filter((r) => refWhereMatches(r, where));
      matched.forEach((r) => Object.assign(r, data));
      return { count: matched.length };
    }),
    deleteMany: jest.fn(async ({ where }: any = {}) => {
      const before = rows.length;
      const keep = rows.filter((r) => !refWhereMatches(r, where));
      rows.length = 0;
      rows.push(...keep);
      return { count: before - rows.length };
    }),
  });

  // Every other model bulkDelete's current implementation deletes through —
  // no rows are seeded for this scenario, so a real dependent-table sweep is
  // a no-op, but the calls must not crash on an undefined model. They get the
  // same (empty) refModel surface so a classification pass that probes them
  // for references reads "none" rather than blowing up.
  const noopDeleteManyModel = () => refModel([]);

  const models: Record<string, any> = {
    product: productModel,
    orderItem: refModel(orderItems),
    invoiceItem: refModel(invoiceItems),
    customerPrice: noopDeleteManyModel(),
    recurringInvoiceItem: noopDeleteManyModel(),
    productMapping: noopDeleteManyModel(),
    vendorBillItem: noopDeleteManyModel(),
    estimateItem: noopDeleteManyModel(),
    returnItem: noopDeleteManyModel(),
    purchaseOrderItem: noopDeleteManyModel(),
    orderTemplateItem: noopDeleteManyModel(),
    deliveryMutation: noopDeleteManyModel(),
    stockLot: noopDeleteManyModel(),
    stockMovement: noopDeleteManyModel(),
    // #2717 M2: bulkDelete also probes the recipe tables for references.
    recipe: noopDeleteManyModel(),
    recipeComponent: noopDeleteManyModel(),
    // SA-603a: clearAll's soft-delete releases codes (peek + ONE code-lock set) through these.
    productBarcode: noopDeleteManyModel(),
  };

  const prisma = {
    ...models,
    getTenantId: jest.fn().mockReturnValue("test-tenant"),
    forTenant: jest.fn().mockReturnValue(models),
    // Supports BOTH the array form bulkDelete uses today
    // (`$transaction([...])`, whose entries are already-settled promises by
    // the time they land here) and a callback form, in case the fix
    // restructures the transaction around one.
    $transaction: jest.fn((arg: unknown) =>
      Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => unknown)(models),
    ),
    tenantTransaction: jest.fn((fn: (tx: unknown) => unknown) =>
      fn({
        ...models,
        $executeRaw: jest.fn((_s: TemplateStringsArray, ...v: unknown[]) => {
          if (v[0] === "product-barcode") advisoryLocks.push(String(v[1]).split(":")[1]);
          return Promise.resolve(0);
        }),
        $queryRaw: stock.queryRaw(jest.fn().mockResolvedValue([])),
      }),
    ),
  };

  return { products, orderItems, invoiceItems, prisma, advisoryLocks };
}

async function buildBulkDeleteProductsService(prisma: unknown): Promise<ProductsService> {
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
      { provide: EntitlementAuthority, useValue: { can: jest.fn().mockResolvedValue(false) } },
      // #2185: reorder gate (assertReorderAllowed) reads overrides + entitlements for its deny body.
      { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
      { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
      {
        provide: PlanCatalogService,
        useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
      },
      { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
    ],
  }).compile();
  return module.get<ProductsService>(ProductsService);
}

describe("bulkDelete — REG-B24 / T-B24a (reference classification guard)", () => {
  it("REG-B24 / T-B24a: skips products with active order items, soft-deletes products with only historical references, hard-deletes reference-free products", async () => {
    const { products, orderItems, invoiceItems, prisma } = makeBulkDeleteReferenceStore();
    const service = await buildBulkDeleteProductsService(prisma);

    const result = (await service.bulkDelete(["prod-a", "prod-b", "prod-c"])) as unknown as {
      deleted: number;
      softDeleted: number;
      skipped: Array<{ id: string; reason: string }>;
    };

    // RED TODAY: current bulkDelete() has no per-id classification — it hard-
    // deletes every id in one unconditional transaction and returns
    // `{ deleted: 3 }`, with no softDeleted/skipped keys at all.
    expect(result).toEqual({
      deleted: 1,
      softDeleted: 1,
      softDeletedIds: ["prod-b"],
      skipped: [
        {
          id: "prod-a",
          code: "PRODUCT_HAS_ACTIVE_ORDER_ITEMS",
          reason: expect.stringContaining("Product A"),
        },
      ],
    });

    // A: skipped means untouched.
    const productA = products.find((p) => p.id === "prod-a");
    expect(productA).toBeDefined();
    expect(productA?.isActive).toBe(true);
    expect(orderItems.some((oi) => oi.productId === "prod-a")).toBe(true);

    // B: soft-deleted — the product flips inactive, but the row (and its
    // historical invoice line) is NOT removed. This is the assertion the plan
    // pins as the one that must go red on current master: today's code
    // deleteMany's invoiceItem unconditionally for every id in the batch, so
    // B's historical line vanishes along with everything else.
    const productB = products.find((p) => p.id === "prod-b");
    expect(productB).toBeDefined();
    expect(productB?.isActive).toBe(false);
    expect(invoiceItems.some((ii) => ii.productId === "prod-b")).toBe(true);
    // …and B's settled ORDER line survives too, so the soft-delete branch is
    // proven through an order-item reference and not the invoiceItem alone.
    expect(orderItems.some((oi) => oi.id === "oi-2")).toBe(true);

    // C: no references anywhere — hard-deleted, the row itself is gone.
    expect(products.find((p) => p.id === "prod-c")).toBeUndefined();
  });
});

describe("clearAll soft-delete lock set (Opus #2860 r3 B2): ONE sorted set, never per-product", () => {
  it("soft-deleting B{M1} and D{A1}: the first ascending batch covers EVERY code and nothing new is locked later", async () => {
    const { prisma, products, advisoryLocks } = makeBulkDeleteReferenceStore();
    const service = await buildBulkDeleteProductsService(prisma);
    await service.bulkDelete(["prod-b", "prod-d"]);
    expect(
      products
        .filter((p) => !p.isActive)
        .map((p) => p.id)
        .sort(),
    ).toEqual(["prod-b", "prod-d"]);
    // First batch = the maximal ascending prefix (one sorted lockBarcodeCodes call)...
    let n = 1;
    while (n < advisoryLocks.length && advisoryLocks[n] > advisoryLocks[n - 1]) n += 1;
    const first = advisoryLocks.slice(0, n);
    expect(first).toEqual(expect.arrayContaining(["A1", "M1"]));
    // ...and every later lock is a re-lock of a code already held. The old per-product order (M1 | A1) fails this.
    for (const k of advisoryLocks.slice(n)) expect(first).toContain(k);
  });
});
