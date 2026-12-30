/**
 * SA-823 R11 (PR-1): every change of a product's parent writes ONE `product.family_assigned` audit row, with
 * `tx.auditLog.create` INSIDE update()'s transaction, so it rolls back with the reparent. The door is named by `via`
 * (editor / bulk_assign / import / inventory); an echo of the same parent writes nothing; an unlink writes a row with
 * toParentId null. The existing entries are `assignToParent` / `unlinkFromParent` (REQUIRED `via`); update() itself
 * takes an optional `reparentVia` and throws a plain Error when the parent changes without it.
 */
import { Test, TestingModule } from "@nestjs/testing";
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
import { AUDIT_ACTIONS } from "../audit/audit-actions.constant";
import { FeatureConfigService } from "../billing/feature-config.service";

jest.mock("../product-labels/keep-labels-on-reparent", () => ({
  ...jest.requireActual("../product-labels/keep-labels-on-reparent"),
  keepLabelsOnReparent: jest.fn(),
  effectiveCategoryIdsUnder: jest.fn(),
  planReparentLabels: jest.fn(),
}));
import {
  keepLabelsOnReparent,
  planReparentLabels,
} from "../product-labels/keep-labels-on-reparent";

const TENANT = "t-1";
const keep = keepLabelsOnReparent as jest.Mock;
const plan = planReparentLabels as jest.Mock;

describe("ProductsService: a parent change writes one product.family_assigned row (SA-823 R11)", () => {
  let service: ProductsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  /** The transaction object handed to the tx callback: DISTINCT from `prisma`, so a write on `this.prisma` is visible. */
  let tx: any;
  let committed: boolean;
  let featureMode: jest.Mock;

  const PRODUCT = {
    id: "prod-1",
    name: "Mint",
    variantName: "Mint",
    sku: "TOM-001",
    unit: "each",
    pricePerUnit: 4.99,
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
  const FAMILY = {
    id: "fam",
    tenantId: TENANT,
    isActive: true,
    kind: "FAMILY",
    parentProductId: null,
  };

  beforeEach(async () => {
    featureMode = jest.fn().mockResolvedValue("off");
    prisma = createMockPrisma();
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProductsService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StorageService,
          useValue: {
            presignedUrl: jest.fn(),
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
        { provide: FeatureOverrideService, useValue: { get: jest.fn().mockResolvedValue(null) } },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        {
          provide: PlanCatalogService,
          useValue: { upgradeTargetForFlag: jest.fn().mockResolvedValue(null) },
        },
        { provide: RouteFlowGateway, useValue: { emitProductUpdated: jest.fn() } },
        { provide: FeatureConfigService, useValue: { getEffectiveMode: featureMode } },
      ],
    }).compile();
    service = module.get(ProductsService);
    (prisma as unknown as { getTenantId: jest.Mock }).getTenantId = jest
      .fn()
      .mockReturnValue(TENANT);
    keep.mockReset();
    keep.mockResolvedValue({ keptLabels: [] });
    plan.mockReset();
    plan.mockResolvedValue([]);
    committed = false;
    tx = Object.create(prisma);
    tx.auditLog = { create: jest.fn().mockResolvedValue({}) };
    (prisma.tenantTransaction as jest.Mock).mockImplementation(
      async (fn: (t: unknown) => unknown) => {
        const out = await fn(tx);
        committed = true;
        return out;
      },
    );
  });

  function seed(parentId: string | null, toId: string | null = "fam") {
    prisma.product.findUnique.mockResolvedValue({
      ...PRODUCT,
      parentProductId: parentId,
      kind: parentId ? "VARIANT" : "STANDARD",
    });
    prisma.product.findFirst.mockImplementation(async (args: { where?: { id?: string } }) => {
      const id = args?.where?.id;
      if (id === "prod-1")
        return { parentProductId: parentId, unitsPerBox: null, category: "Produce" };
      return id === "fam" ? FAMILY : null;
    });
    prisma.product.count.mockResolvedValue(0);
    prisma.product.update.mockResolvedValue({
      ...PRODUCT,
      parentProductId: toId,
      kind: toId ? "VARIANT" : "STANDARD",
    });
    prisma.recipe.findFirst.mockResolvedValue(null);
    prisma.recipe.findMany.mockResolvedValue([]);
  }

  const rows = () => tx.auditLog.create.mock.calls.map((c: any[]) => c[0].data);
  const familyRows = () =>
    rows().filter((d: { action: string }) => d.action === AUDIT_ACTIONS.PRODUCT_FAMILY_ASSIGNED);

  it("T1: an editor PATCH that moves a product to a family writes one product.family_assigned row {from, to, variantName, via: editor} in the update's transaction", async () => {
    seed(null);
    await service.update("prod-1", { parentProductId: "fam" } as never, {
      packPrecondition: "client",
      reparentVia: "editor",
      actorId: "u1",
    });
    expect(familyRows()).toEqual([
      {
        tenantId: TENANT,
        userId: "u1",
        action: "product.family_assigned",
        entityType: "Product",
        entityId: "prod-1",
        meta: {
          productId: "prod-1",
          fromParentId: null,
          toParentId: "fam",
          variantName: "Mint",
          via: "editor",
        },
      },
    ]);
    expect(prisma.auditLog.create).not.toHaveBeenCalled(); // never on this.prisma
  });

  it("T2: bulk assign writes one product.family_assigned row per moved product with via bulk_assign, through assignToParent", async () => {
    seed(null);
    const viaEntry = jest.spyOn(service, "assignToParent");
    const out = await service.bulkAssignParent(
      {
        parentProductId: "fam",
        assignments: [{ id: "prod-1", variantName: "Mint" }],
      } as never,
      { actorId: "u2", actorName: "Ann" },
    );
    expect(out.succeeded).toEqual(["prod-1"]);
    expect(viaEntry).toHaveBeenCalledWith("prod-1", "fam", "Mint", {
      via: "bulk_assign",
      suppressEmit: true,
      actorId: "u2",
      actorName: "Ann",
    });
    expect(familyRows()).toHaveLength(1);
    expect(familyRows()[0]).toMatchObject({
      userId: "u2",
      meta: { productId: "prod-1", toParentId: "fam", via: "bulk_assign" },
    });
  });

  it("T3: unlinking (parentProductId null) writes a row with toParentId null; re-saving the same parent writes none", async () => {
    seed("fam", null);
    await service.unlinkFromParent("prod-1", { via: "editor", actorId: "u1" });
    expect(familyRows()).toHaveLength(1);
    expect(familyRows()[0].meta).toMatchObject({
      fromParentId: "fam",
      toParentId: null,
      via: "editor",
    });

    tx.auditLog.create.mockClear();
    seed("fam", "fam");
    await service.update("prod-1", { parentProductId: "fam", description: "x" } as never, {
      packPrecondition: "internal",
    });
    expect(familyRows()).toHaveLength(0);
  });

  it("T4: the row is written on the update's tx; a forced failure leaves the commit unreached, so neither the parent change nor the row persists", async () => {
    seed(null);
    tx.auditLog.create.mockRejectedValue(new Error("audit write failed"));
    await expect(
      service.update("prod-1", { parentProductId: "fam" } as never, {
        packPrecondition: "internal",
        reparentVia: "editor",
      }),
    ).rejects.toThrow("audit write failed");
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(prisma.auditLog.create).not.toHaveBeenCalled();
    expect(committed).toBe(false); // the parent write and the row share ONE rolled-back transaction
  });

  it("T6: assignToParent into a FAMILY makes the product a VARIANT named by its label; stock and the five price columns are unchanged; no productUnit or stockMovement write", async () => {
    seed(null);
    await service.assignToParent("prod-1", "fam", "Mint", { via: "bulk_assign" });
    const data = prisma.product.update.mock.calls[0][0].data as Record<string, unknown>;
    expect(data).toMatchObject({ parentProductId: "fam", kind: "VARIANT", variantName: "Mint" });
    for (const col of [
      "currentStock",
      "pricePerUnit",
      "priceTier2",
      "priceTier3",
      "priceTier4",
      "priceTier5",
    ]) {
      expect(data).not.toHaveProperty(col);
    }
    for (const m of ["create", "createMany", "update", "updateMany", "upsert", "delete"]) {
      expect((prisma.productUnit as any)[m]).not.toHaveBeenCalled();
      expect((prisma.stockMovement as any)[m]).not.toHaveBeenCalled();
    }
  });

  it("SA-823: the import door re-reads family pricing inside the transaction: ON since the plan was made refuses the move and writes nothing", async () => {
    seed(null);
    // a link reads the mode once, after the locks (W-3743): on by now, whatever the plan saw
    featureMode.mockResolvedValue("on");
    await expect(
      service.assignToParent("prod-1", "fam", "Mint", { via: "import", actorId: "u1" }),
    ).rejects.toMatchObject({
      response: { code: "IMPORT_FAMILY_PRICING_ON" },
    });
    expect(committed).toBe(false);
    // the throw leaves the transaction uncommitted, so the row write and the audit row roll back together
    expect(familyRows()).toEqual([]);
  });

  it("the other doors are not affected by the import's pricing re-read", async () => {
    seed(null);
    featureMode.mockResolvedValueOnce("off").mockResolvedValue("off");
    await service.assignToParent("prod-1", "fam", "Mint", { via: "bulk_assign" });
    expect(committed).toBe(true);
  });

  describe("W-3743: a product keeps its complete name when it joins a family", () => {
    const HOUSE = "Acme Bar 15K 5CT";
    const link = async (
      name: string,
      flavor: string,
      siblings: Array<{ id: string; name: string; variantName: string; nameIsWhole: boolean }> = [],
      page?: { stored: string; name?: string },
    ) => {
      seed(null);
      prisma.product.findUnique.mockResolvedValue({
        ...PRODUCT,
        name,
        variantName: page?.stored ?? null,
        nameIsWhole: false,
      });
      // a small catalog: the name check's own `where` is evaluated against the siblings
      const is = (row: any, w: any): boolean =>
        Object.entries(w).every(([k, v]: [string, any]) => {
          if (k === "OR") return v.some((o: any) => is(row, o));
          if (k !== "name" && k !== "variantName" && k !== "nameIsWhole") return true;
          return typeof v === "object"
            ? (row[k] ?? "").toLowerCase() === v.equals.toLowerCase()
            : row[k] === v;
        });
      prisma.product.findFirst.mockImplementation(async ({ where }: any) => {
        if (where?.id === "prod-1") return { parentProductId: null, category: "Produce" };
        if (where?.id === "fam") return { ...FAMILY, name: HOUSE };
        return where?.name || where?.OR ? (siblings.find((s) => is(s, where)) ?? null) : null;
      });
      if (page)
        return service.update(
          "prod-1",
          { name: page.name, variantName: flavor, parentProductId: "fam" } as never,
          { reparentVia: "editor", packPrecondition: "client" },
        );
      return service.bulkAssignParent({
        parentProductId: "fam",
        assignments: [{ id: "prod-1", variantName: flavor }],
      } as never);
    };
    const written = () => prisma.product.update.mock.calls[0]?.[0].data as Record<string, unknown>;
    /** What the row holds after the write (a column the write leaves out keeps its value). */
    const after = async () => ({
      ...(await prisma.product.findUnique({ where: { id: "prod-1" } })),
      ...written(),
    });

    it("linking leaves the name as it is, stores the flavor and marks the name whole", async () => {
      await link(`${HOUSE} - Mint`, "Mint");
      expect(await after()).toMatchObject({
        name: `${HOUSE} - Mint`,
        variantName: "Mint",
        nameIsWhole: true,
      });
    });

    it("a product whose whole name is the flavor is stored as before and not marked", async () => {
      await link("Mint", "Mint");
      expect(await after()).toMatchObject({
        name: "Mint",
        variantName: "Mint",
        nameIsWhole: false,
      });
    });

    it("the China and the plain product of one flavor both join one family", async () => {
      const china = { id: "p2", name: `${HOUSE} China - Mint`, variantName: "Mint" };
      const out = await link(`${HOUSE} - Mint`, "Mint", [{ ...china, nameIsWhole: true }]);
      expect(out).toMatchObject({ succeeded: ["prod-1"], failed: [] });
    });

    it("a name typed in the linking save is stored as typed, also beside the old flavor's product", async () => {
      const zest = { id: "p2", name: `${HOUSE} - Zest`, variantName: "Zest", nameIsWhole: true };
      for (const siblings of [[], [zest]]) {
        prisma.product.update.mockClear();
        const page = { stored: "Zest", name: `${HOUSE} - Special` };
        await link(`${HOUSE} - 12 pack`, "", siblings, page);
        expect(await after()).toMatchObject({ name: `${HOUSE} - Special`, nameIsWhole: true });
      }
    });

    it("a name nobody typed still takes its new flavor", async () => {
      await link(`${HOUSE} - 12 pack`, "Cola", [], { stored: "Zest" });
      expect(await after()).toMatchObject({ name: `${HOUSE} - Cola`, variantName: "Cola" });
    });

    it("two products that would show one name are still refused with the same words", async () => {
      const short = { id: "p2", name: "Mint", variantName: "Mint", nameIsWhole: false };
      const out = await link(`${HOUSE} - Mint`, "Mint", [short]);
      expect(out.failed).toEqual([
        { id: "prod-1", reason: 'A variant named "Mint" already exists for this product' },
      ]);
    });

    describe("an existing member", () => {
      const member = (row: Record<string, unknown>) => {
        seed("fam", null);
        prisma.product.findUnique.mockResolvedValue({
          ...PRODUCT,
          kind: "VARIANT",
          parentProductId: "fam",
          parent: { ...FAMILY, name: HOUSE },
          ...row,
        });
        prisma.product.findFirst.mockImplementation(async ({ where }: any) =>
          where?.id === "fam"
            ? { ...FAMILY, name: HOUSE }
            : where?.id === "prod-1"
              ? { parentProductId: "fam", category: "Produce" }
              : null,
        );
      };
      const whole = { name: `${HOUSE} China - Mint`, variantName: "Mint", nameIsWhole: true };
      const save = (dto: Record<string, unknown>) =>
        service.update("prod-1", dto as never, {
          packPrecondition: "internal",
          reparentVia: "editor",
        });

      it("an old tab that saves the flavor as the name does not lose the whole name", async () => {
        member(whole);
        await save({ name: "Mint", variantName: "Mint", parentProductId: "fam" });
        expect(written()).not.toHaveProperty("name"); // a name another save typed meanwhile stays
        expect(written().nameIsWhole).not.toBe(false);
      });

      it("the mark is never taken from the request", async () => {
        member({ name: "Mint", variantName: "Mint", nameIsWhole: false });
        await save({ name: "Berry", nameIsWhole: true });
        expect(written()).toMatchObject({ name: "Berry", variantName: "Berry" });
        expect(written().nameIsWhole).not.toBe(true);
      });

      it.each([
        ["stays", { variantName: "Berry" }, `${HOUSE} China - Berry`],
        ["leaves", { parentProductId: null }, whole.name],
      ])("a blank name counts as not sent when it %s", async (_, sent, name) => {
        member(whole);
        await save({ name: "  ", ...sent });
        expect(written().name ?? whole.name).toBe(name);
      });

      it("unlinking a short row gives it the name people saw", async () => {
        member({ name: "Mint", variantName: "Mint", nameIsWhole: false });
        await service.unlinkFromParent("prod-1", { via: "editor" });
        expect(written()).toMatchObject({ name: `${HOUSE} - Mint`, parentProductId: null });
      });

      it("the page's own unlink, which sends the short name back, does the same", async () => {
        member({ name: "Mint", variantName: "Mint", nameIsWhole: false });
        await save({ name: "Mint", parentProductId: null });
        expect(written()).toMatchObject({ name: `${HOUSE} - Mint`, parentProductId: null });
      });

      it.each([
        ["a short row", { name: "Mint", variantName: "Mint", nameIsWhole: false }],
        ["a whole name", { name: `${HOUSE} - Mint`, variantName: "Mint", nameIsWhole: true }],
      ])("unlinking when another product has that name: %s gets the short name", async (_, row) => {
        member(row);
        const base = prisma.product.findFirst.getMockImplementation()!;
        prisma.product.findFirst.mockImplementation(async (a: any) =>
          a.where?.name?.equals === `${HOUSE} - Mint` ? { id: "other" } : base(a),
        );
        const out = await service.unlinkFromParent("prod-1", { via: "editor" });
        expect(written().name ?? "Mint").toBe("Mint");
        expect(out).toMatchObject({ keptShortName: true });
      });
    });
  });

  it("T16: update() throws a plain Error when parentProductId changes without reparentVia, and writes no row", async () => {
    seed(null);
    const err = await service
      .update("prod-1", { parentProductId: "fam" } as never, { packPrecondition: "internal" })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toHaveProperty("getStatus");
    expect((err as Error).message).toMatch(/reparentVia/);
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(committed).toBe(false);
  });

  it("T16 twin: create() under a parent without reparentVia throws a plain Error and writes nothing", async () => {
    const err = await service
      .create({
        name: "Grape",
        variantName: "Grape",
        parentProductId: "fam",
        unit: "each",
        pricePerUnit: "1",
      } as never)
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toHaveProperty("getStatus");
    expect((err as Error).message).toMatch(/reparentVia/);
    expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    expect(prisma.product.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("create() under a parent writes the row in its own create transaction with fromParentId null (via from the caller)", async () => {
    const PARENT = {
      isActive: true,
      kind: "FAMILY",
      parentProductId: null,
      pricePerUnit: 1,
      priceTier2: 1,
      priceTier3: 1,
      priceTier4: 1,
      priceTier5: 1,
      category: null,
      unitsPerBox: 1,
      costingMethod: "AVCO",
      standardCost: 1,
      isTobacco: false,
      trackedCategoryId: null,
      trackedSubcategoryId: null,
      regItemType: null,
      regUomCase: null,
      regUomUnit: null,
    };
    prisma.product.findFirst.mockImplementation(({ where }: any) =>
      Promise.resolve(where?.id === "fam" ? PARENT : null),
    );
    prisma.product.create.mockResolvedValue({
      ...PRODUCT,
      id: "new-v",
      variantName: "Grape",
      parentProductId: "fam",
      category: null,
    });
    await service.create(
      {
        name: "Grape",
        variantName: "Grape",
        parentProductId: "fam",
        unit: "each",
        pricePerUnit: "1",
      } as never,
      { reparentVia: "import", actorId: "u3" },
    );
    expect(familyRows()).toEqual([
      expect.objectContaining({
        tenantId: TENANT,
        userId: "u3",
        entityId: "new-v",
        meta: {
          productId: "new-v",
          fromParentId: null,
          toParentId: "fam",
          variantName: "Grape",
          via: "import",
        },
      }),
    ]);
  });

  it("control: an update that does not touch the parent needs no reparentVia and writes no row", async () => {
    seed("fam", "fam");
    await service.update("prod-1", { description: "y" } as never, {
      packPrecondition: "internal",
    });
    expect(familyRows()).toHaveLength(0);
  });

  it("MUST 3: findOne sees parent X, the locked re-read sees Y, the dto sends X with no reparentVia -> update throws inside the tx; no family_assigned row and no commit", async () => {
    seed("fam-x", "fam-x");
    prisma.product.findFirst.mockImplementation(async (args: { where?: { id?: string } }) => {
      const id = args?.where?.id;
      if (id === "prod-1")
        return { parentProductId: "fam-y", unitsPerBox: null, category: "Produce" };
      return id === "fam-x" || id === "fam-y" ? { ...FAMILY, id } : null;
    });
    const err = await service
      .update("prod-1", { parentProductId: "fam-x" } as never, { packPrecondition: "internal" })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/without options\.reparentVia/);
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1); // it got past the pre-tx guard and failed INSIDE the tx
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(committed).toBe(false);
  });
});
