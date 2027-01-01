/**
 * W-1504 PR-5a (R9; T19 at unit level): a product edit that changes `standardCost` writes ONE `product.cost-changed` row
 * with before/after `{standardCost}` (4 dp) and the door's `via`, on update()'s own transaction client. Same cost (at 4 dp)
 * writes none; a cost change with no `costVia` is refused before any write (no fail-open, L-202).
 */
import { readFileSync } from "fs";
import { join } from "path";
import { Test, TestingModule } from "@nestjs/testing";
import { ProductsService } from "./products.service";
import { onePriceLine } from "./price-audit";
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
import { FeatureConfigService } from "../billing/feature-config.service";

jest.mock("../product-labels/keep-labels-on-reparent", () => ({
  ...jest.requireActual("../product-labels/keep-labels-on-reparent"),
  keepLabelsOnReparent: jest.fn().mockResolvedValue({ keptLabels: [] }),
  planReparentLabels: jest.fn().mockResolvedValue([]),
}));

/** W-3902: the real pack save is proved in cost-put-back.db.spec.ts; here it only leaves the cost it divided. */
const packSave = jest.fn();
jest.mock("./pack-intro-apply", () => ({
  applyPackIntroduction: (...args: unknown[]) => packSave(...args),
}));

const TENANT = "t-1";

describe("ProductsService.update: a standardCost change writes one product.cost-changed row (W-1504 R9)", () => {
  let service: ProductsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let tx: any;

  const PRODUCT = {
    id: "prod-1",
    name: "Mint",
    variantName: null,
    sku: "TOM-001",
    unit: "each",
    pricePerUnit: 4.99,
    standardCost: "2.5000",
    category: "Produce",
    isActive: true,
    kind: "STANDARD",
    parentProductId: null as string | null,
    currentStock: 7,
    imageKeys: [] as string[],
    variants: [],
    barcodes: [],
    images: [],
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StorageService,
          useValue: { presignedUrls: jest.fn().mockResolvedValue([]) },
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
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
        },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
        {
          provide: FeatureConfigService,
          useValue: { getEffectiveMode: jest.fn().mockResolvedValue("off") },
        },
      ],
    }).compile();
    service = module.get(ProductsService);
    (prisma as unknown as { getTenantId: jest.Mock }).getTenantId = jest
      .fn()
      .mockReturnValue(TENANT);
    tx = Object.create(prisma);
    tx.auditLog = { create: jest.fn().mockResolvedValue({}) };
    (prisma.tenantTransaction as jest.Mock).mockImplementation(
      async (fn: (t: unknown) => unknown) => fn(tx),
    );
    prisma.product.findUnique.mockResolvedValue({ ...PRODUCT });
    prisma.product.findFirst.mockImplementation(async (args: { where?: { id?: string } }) =>
      args?.where?.id === "prod-1"
        ? {
            parentProductId: PRODUCT.parentProductId,
            unitsPerBox: null,
            category: PRODUCT.category,
            standardCost: PRODUCT.standardCost,
          }
        : null,
    );
    prisma.product.count.mockResolvedValue(0);
    let stored: Record<string, unknown> = PRODUCT; // a new box size is an UPDATE of its own, after the rest of the save
    prisma.product.update.mockImplementation(
      async (args: { data: Record<string, unknown> }) => (stored = { ...stored, ...args.data }),
    );
    prisma.recipe.findFirst.mockResolvedValue(null);
    prisma.recipe.findMany.mockResolvedValue([]);
  });

  const costRows = () =>
    tx.auditLog.create.mock.calls
      .map((c: any[]) => c[0].data)
      .filter((d: { action: string }) => d.action === "product.cost-changed");

  it("2.50 -> 2.75 writes one row with before/after {standardCost} and via STAFF, on the update's tx", async () => {
    await service.update("prod-1", { standardCost: "2.75" } as never, {
      packPrecondition: "client",
      costVia: "STAFF",
      actorId: "u1",
      impersonatedBy: "sa-9",
    });
    expect(costRows()).toEqual([
      {
        tenantId: TENANT,
        userId: "u1",
        impersonatedBy: "sa-9",
        action: "product.cost-changed",
        entityType: "Product",
        entityId: "prod-1",
        meta: {
          v: 1,
          via: "STAFF",
          before: { standardCost: 2.5 },
          after: { standardCost: 2.75 },
          reason: null,
          refs: [],
        },
      },
    ]);
    expect(prisma.auditLog.create).not.toHaveBeenCalled(); // never on this.prisma
    // the before-read is taken under the product's row lock (FOR UPDATE) inside the transaction
    const locked = (tx.$queryRaw as jest.Mock).mock.calls.some((c: unknown[]) =>
      String(c[0]).includes("FOR UPDATE"),
    );
    expect(locked).toBe(true);
  });

  it("the same cost (2.5 vs stored 2.5000, equal at 4 dp) writes no row; a change only in the 4th dp writes one", async () => {
    await service.update("prod-1", { standardCost: "2.5" } as never, {
      packPrecondition: "client",
      costVia: "STAFF",
    });
    expect(costRows()).toHaveLength(0);
    await service.update("prod-1", { standardCost: "2.5001" } as never, {
      packPrecondition: "client",
      costVia: "STAFF",
    });
    expect(costRows()).toHaveLength(1);
    expect(costRows()[0].meta.after).toEqual({ standardCost: 2.5001 });
  });

  it.each([
    ["a first pack, Boxes", { unitsPerBox: 10, packReading: "box" }, { packSave: true }],
    [
      "Boxes, and a cost typed in the same save",
      { unitsPerBox: 10, packReading: "box", standardCost: "9" },
      { packSave: true },
    ],
    [
      "Pieces, and a cost typed in the same save",
      { unitsPerBox: 10, packReading: "piece", standardCost: "9" },
      undefined,
    ],
    ["no pack in the save", { packReading: "box", standardCost: "9" }, undefined],
  ])("W-3902: %s: the cost line says whether the pack save wrote it", async (_n, dto, extra) => {
    packSave.mockImplementation(async (_tx, { data, reading }) => {
      if (reading === "box") data.standardCost ??= 0.25;
    });
    await service.update(
      "prod-1",
      dto as never,
      { packPrecondition: "internal", costVia: "STAFF" } as never,
    );
    expect(costRows()).toHaveLength(1);
    expect(costRows()[0].meta.extra).toEqual(extra);
  });

  it("an edit without a standardCost writes no cost row", async () => {
    await service.update("prod-1", { description: "x" } as never, {
      packPrecondition: "client",
      costVia: "STAFF",
    });
    expect(costRows()).toHaveLength(0);
  });

  it("a cost change without costVia is refused before any write", async () => {
    await expect(
      service.update("prod-1", { standardCost: "2.75" } as never, { packPrecondition: "client" }),
    ).rejects.toThrow(/costVia/);
    expect(prisma.product.update).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("assignToParent from the import names via IMPORT for the row's cost cell", async () => {
    prisma.product.findFirst.mockImplementation(async (args: { where?: { id?: string } }) => {
      if (args?.where?.id === "prod-1")
        return {
          parentProductId: null,
          unitsPerBox: null,
          category: "Produce",
          standardCost: "2.5",
        };
      return args?.where?.id === "fam"
        ? { id: "fam", isActive: true, kind: "FAMILY", parentProductId: null }
        : null;
    });
    await service.assignToParent("prod-1", "fam", "Mint", {
      via: "import",
      actorId: "u2",
      extraChanges: { standardCost: "3" },
    });
    expect(costRows()).toHaveLength(1);
    expect(costRows()[0]).toMatchObject({
      userId: "u2",
      meta: { via: "IMPORT", before: { standardCost: 2.5 }, after: { standardCost: 3 } },
    });
  });

  it("the PATCH controller is a STAFF door", () => {
    const src = readFileSync(join(__dirname, "products.controller.ts"), "utf8");
    const patch = src.slice(src.indexOf('@Patch(":id")'), src.indexOf("previewFamilyMove"));
    expect(patch).toContain('costVia: "STAFF"');
  });

  it("W-2963: a looped save that rolls back is not counted, and with none committed there is no Activity line", async () => {
    tx.auditLog.createMany = jest.fn().mockResolvedValue({ count: 1 });
    prisma.auditLog.createMany = jest.fn().mockResolvedValue({ count: 1 });
    (prisma as any).forTenant = () => prisma;
    prisma.product.findFirst.mockResolvedValue({ ...PRODUCT, pricePerUnit: "4.99" });
    class Loop {
      prisma = prisma;
      @onePriceLine
      async run() {
        await service
          .update("prod-1", { pricePerUnit: "5.49" } as never, { packPrecondition: "client" })
          .catch(() => {});
      }
    }
    (prisma.tenantTransaction as jest.Mock).mockImplementationOnce(async (fn: any) => {
      await fn(tx);
      throw new Error("commit failed");
    });
    await new Loop().run();
    expect(tx.auditLog.createMany).toHaveBeenCalledTimes(1); // the part, rolled back with the save
    expect(prisma.auditLog.createMany).not.toHaveBeenCalled();
    await new Loop().run();
    expect((prisma.auditLog.createMany as jest.Mock).mock.calls[0][0].data[0].meta.after).toEqual({
      products: 1,
    });
  });

  it("W-2963: a price edit writes one price line, old and new, on the update's tx; an unchanged price writes none", async () => {
    tx.auditLog.createMany = jest.fn().mockResolvedValue({ count: 1 });
    prisma.product.findFirst.mockResolvedValue({ ...PRODUCT, pricePerUnit: "4.99" });
    const save = (pricePerUnit: string) =>
      service.update("prod-1", { pricePerUnit } as never, {
        packPrecondition: "client",
        actorId: "u1",
      });
    await save("4.99");
    expect(tx.auditLog.createMany).not.toHaveBeenCalled();
    await save("5.49");
    expect(tx.auditLog.createMany.mock.calls.flatMap((c: any[]) => c[0].data)).toEqual([
      expect.objectContaining({
        action: "product.price-changed",
        entityId: "prod-1",
        userId: "u1",
        meta: expect.objectContaining({
          before: { pricePerUnit: 4.99 },
          after: { pricePerUnit: 5.49 },
        }),
      }),
    ]);
  });
});
