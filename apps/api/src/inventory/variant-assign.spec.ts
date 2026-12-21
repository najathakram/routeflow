import { Test, TestingModule } from "@nestjs/testing";
import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { InventoryService } from "./inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { wireStockHelper, StockHelperMock } from "./testing/stock-helper-mock";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { PRODUCT_PARENT_REASONS } from "../products/product-parent";
import { readFileSync } from "fs";
import { join } from "path";

/**
 * PR-D: InventoryService.assignToVariants — moving stock atomically from a
 * generic parent product to its variants. See
 * .claude/pipeline/plans/2026-08-20-pr-d-variant-split.md WP1 for the spec
 * this file pins.
 */

const D = (n: number | string) => new Prisma.Decimal(n);

const parent = (overrides: Record<string, unknown> = {}) => ({
  id: "parent-1",
  name: "Cola 24pk",
  unit: "case",
  parentProductId: null,
  currentStock: D(20),
  averageCost: D(4),
  standardCost: null,
  costingMethod: "AVCO",
  unitsPerBox: 12,
  pricePerUnit: D(30),
  priceTier2: D(28),
  priceTier3: D(26),
  priceTier4: D(24),
  priceTier5: D(22),
  category: "Beverages",
  isTobacco: false,
  trackedCategoryId: null,
  trackedSubcategoryId: null,
  regItemType: null,
  regUomCase: null,
  regUomUnit: null,
  ...overrides,
});

const variant = (overrides: Record<string, unknown> = {}) => ({
  id: "variant-1",
  name: "Cola 24pk - Cherry",
  variantName: "Cherry",
  parentProductId: "parent-1",
  currentStock: D(0),
  averageCost: null,
  costingMethod: "AVCO",
  ...overrides,
});

describe("InventoryService.assignToVariants", () => {
  let service: InventoryService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let stockHelper: StockHelperMock;
  // SA-927: the helper's locked read sees the parent as the spec stubbed it on findUnique, and each
  // target variant as `variantStates` (default: an empty AVCO variant), so one source of state per test.
  let variantStates: Record<string, Record<string, unknown>>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    variantStates = {};
    stockHelper = wireStockHelper(prisma, {
      stateOf: async (ids) => {
        const rows: any[] = [];
        for (const id of ids) {
          if (id === "parent-1") {
            const p = (await prisma.product.findUnique({ where: { id } })) as any;
            if (p) rows.push(p);
          } else rows.push({ ...variant({ id }), ...(variantStates[id] ?? {}), id });
        }
        return rows;
      },
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        InventoryService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }) },
        },
      ],
    }).compile();

    service = module.get<InventoryService>(InventoryService);
  });

  it("throws 400 INSUFFICIENT_UNASSIGNED and writes nothing when the total exceeds the parent's stock", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(10) }));

    const err = await service
      .assignToVariants(
        { parentProductId: "parent-1", assignments: [{ productId: "variant-1", qty: 15 }] } as any,
        "user-1",
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect((err.getResponse() as { code: string }).code).toBe("INSUFFICIENT_UNASSIGNED");

    expect(prisma.product.findFirst).not.toHaveBeenCalled();
    expect(prisma.product.create).not.toHaveBeenCalled();
    expect(prisma.product.update).not.toHaveBeenCalled();
    expect(stockHelper.written()).toHaveLength(0);
    expect(prisma.stockLot.create).not.toHaveBeenCalled();
    expect(prisma.stockLot.update).not.toHaveBeenCalled();
  });

  it("leaves the correct remainder on the parent for a partial assignment", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(20) }));
    prisma.product.findFirst.mockResolvedValue(variant());

    const result = await service.assignToVariants(
      { parentProductId: "parent-1", assignments: [{ productId: "variant-1", qty: 5 }] } as any,
      "user-1",
    );

    expect(result.parentRemaining).toBe(15);
    const parentUpdate = prisma.product.update.mock.calls.find(
      (c: any) => c[0].where.id === "parent-1",
    )!;
    // SA-927: one absolute write of the helper's folded stock (20 - 5), never a decrement
    expect(parentUpdate[0].data.currentStock.toString()).toBe("15");
  });

  it("writes one negative parent ADJUSTMENT for the total and one positive per variant, all sharing one VARIANT_ASSIGN- reference", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(20) }));
    prisma.product.findFirst
      .mockResolvedValueOnce(variant({ id: "variant-1" }))
      .mockResolvedValueOnce(variant({ id: "variant-2", name: "Cola 24pk - Diet" }));

    const result = await service.assignToVariants(
      {
        parentProductId: "parent-1",
        assignments: [
          { productId: "variant-1", qty: 5 },
          { productId: "variant-2", qty: 3 },
        ],
      } as any,
      "user-1",
    );

    expect(result.reference).toMatch(/^VARIANT_ASSIGN-/);
    expect(stockHelper.written()).toHaveLength(3);

    const calls = stockHelper.written();
    expect(calls.every((d: any) => d.type === "ADJUSTMENT")).toBe(true);
    expect(calls.every((d: any) => d.reference === result.reference)).toBe(true);

    const parentMovement = calls.find((d: any) => d.productId === "parent-1")!;
    expect(parentMovement.quantity.toString()).toBe("-8");

    const variantMovements = calls.filter((d: any) => d.productId !== "parent-1");
    expect(variantMovements).toHaveLength(2);
    expect(variantMovements.map((d: any) => d.quantity.toString()).sort()).toEqual(["3", "5"]);
  });

  it("rejects a target that is not a child of this parent with 400", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(20) }));
    prisma.product.findFirst.mockResolvedValue(null);

    const err = await service
      .assignToVariants(
        {
          parentProductId: "parent-1",
          assignments: [{ productId: "unrelated-product", qty: 5 }],
        } as any,
        "user-1",
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
  });

  it("rejects splitting a product that is itself a variant with 400", async () => {
    prisma.product.findUnique.mockResolvedValue(
      parent({ id: "child-1", parentProductId: "grandparent-1" }),
    );

    const err = await service
      .assignToVariants(
        { parentProductId: "child-1", assignments: [{ productId: "variant-1", qty: 1 }] } as any,
        "user-1",
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({
      code: API_ERROR_CODES.PRODUCT_PARENT_INVALID,
      reason: PRODUCT_PARENT_REASONS.VARIANT_PARENT,
    });
    expect(prisma.product.findFirst).not.toHaveBeenCalled();
  });

  it("B1211: a missing parent is the coded PRODUCT_PARENT_INVALID (reason NOT_FOUND), nothing written", async () => {
    prisma.product.findUnique.mockResolvedValue(null);

    const err = await service
      .assignToVariants(
        { parentProductId: "nope", assignments: [{ productId: "variant-1", qty: 1 }] } as any,
        "user-1",
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({
      code: API_ERROR_CODES.PRODUCT_PARENT_INVALID,
      reason: PRODUCT_PARENT_REASONS.NOT_FOUND,
    });
    expect(prisma.product.findFirst).not.toHaveBeenCalled();
    expect(stockHelper.written()).toHaveLength(0);
  });

  it.each([
    ["an inactive product", { isActive: false }, PRODUCT_PARENT_REASONS.INACTIVE],
    ["a product of kind VARIANT", { kind: "VARIANT" }, PRODUCT_PARENT_REASONS.VARIANT_PARENT],
  ])(
    "B1211: %s is an unusable parent: coded 400, nothing is looked up or written",
    async (_name, overrides, reason) => {
      prisma.product.findUnique.mockResolvedValue(parent(overrides));

      const err = await service
        .assignToVariants(
          { parentProductId: "parent-1", assignments: [{ productId: "variant-1", qty: 1 }] } as any,
          "user-1",
        )
        .catch((e) => e);

      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toMatchObject({
        code: API_ERROR_CODES.PRODUCT_PARENT_INVALID,
        reason,
      });
      expect(prisma.product.findFirst).not.toHaveBeenCalled();
      expect(prisma.product.update).not.toHaveBeenCalled();
      expect(stockHelper.written()).toHaveLength(0);
    },
  );

  it("B1211: the parent rule runs in the transaction, after the family lock and the parent read, before any write", () => {
    const src = readFileSync(join(__dirname, "inventory.service.ts"), "utf8");
    const body = src.slice(src.indexOf("async assignToVariants("));
    const lock = body.indexOf("lockFamilyRow(tx");
    const read = body.indexOf("tx.product.findUnique({ where: { id: dto.parentProductId } })");
    const rule = body.indexOf("assertParentUsable(parent)");
    const firstWrite = body.indexOf("tx.product.update(");
    expect(lock).toBeGreaterThan(-1);
    expect(read).toBeGreaterThan(lock);
    expect(rule).toBeGreaterThan(read);
    expect(firstWrite === -1 || rule < firstWrite).toBe(true);
  });

  it("converts a boxed generic's {boxes, pieces} to base units against the parent's unitsPerBox", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(100), unitsPerBox: 12 }));
    prisma.product.findFirst.mockResolvedValue(variant());

    const result = await service.assignToVariants(
      {
        parentProductId: "parent-1",
        assignments: [{ productId: "variant-1", boxes: 2, pieces: 3 }],
      } as any,
      "user-1",
    );

    expect(result.assignments[0].qty).toBe(27); // 2*12 + 3, NOT 2
    const variantMovement = stockHelper.written().find((d: any) => d.productId === "variant-1")!;
    expect(variantMovement.quantity.toString()).toBe("27");
  });

  it("costs a variant at unitCostOverride when given, and at the parent's averageCost otherwise", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(20), averageCost: D(4) }));
    prisma.product.findFirst
      .mockResolvedValueOnce(variant({ id: "variant-1" }))
      .mockResolvedValueOnce(variant({ id: "variant-2" }));
    // Lots covering the whole transfer — variant lots are only opened for the
    // quantity the parent's lots actually gave up.
    prisma.stockLot.findMany.mockResolvedValue([
      { id: "lot-a", remainingQty: D(20), unitCost: D(4) },
    ]);

    const result = await service.assignToVariants(
      {
        parentProductId: "parent-1",
        assignments: [
          { productId: "variant-1", qty: 5, unitCostOverride: 7.5 },
          { productId: "variant-2", qty: 3 },
        ],
      } as any,
      "user-1",
    );

    const overridden = result.assignments.find((a) => a.productId === "variant-1")!;
    const fallback = result.assignments.find((a) => a.productId === "variant-2")!;
    expect(overridden.unitCost).toBe(7.5);
    expect(fallback.unitCost).toBe(4);

    const lotCosts = prisma.stockLot.create.mock.calls.map((c: any) =>
      c[0].data.unitCost.toString(),
    );
    expect(lotCosts.sort()).toEqual(["4", "7.5"]);
  });

  it("never overwrites a STANDARD-costed variant's averageCost", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(20), averageCost: D(4) }));
    prisma.product.findFirst.mockResolvedValue(
      variant({ costingMethod: "STANDARD", averageCost: D(9.99), currentStock: D(2) }),
    );
    variantStates["variant-1"] = {
      costingMethod: "STANDARD",
      averageCost: D(9.99),
      currentStock: D(2),
    };

    await service.assignToVariants(
      { parentProductId: "parent-1", assignments: [{ productId: "variant-1", qty: 5 }] } as any,
      "user-1",
    );

    const variantUpdate = prisma.product.update.mock.calls.find(
      (c: any) => c[0].where.id === "variant-1",
    )!;
    expect(variantUpdate[0].data.averageCost).toBeUndefined();

    // Snapshot carries the UNCHANGED average forward, not the resolved cost.
    const variantMovement = stockHelper.written().find((d: any) => d.productId === "variant-1")!;
    expect(variantMovement.avgCostAfter.toString()).toBe("9.99");
    // The lot/movement unitCost itself still resolves normally (parent's average).
    expect(variantMovement.unitCost.toString()).toBe("4");
  });

  it("GUARD (SA-975, row 646 / SA-814m P2): a transfer after sales costs the child at the parent's AVERAGE, never at the old lots' cost", async () => {
    // Parent average 3. Two lots were received (100 @ 1, then 50 @ 4 = 150 units) and 100 were sold since; sales since
    // #3487 never lower remainingQty, so both lots still read as fully available while currentStock is 50. The lots
    // are chosen so that every lot-derived cost differs from the average AND from each other: oldest lot = 1, weighted
    // blend = (100*1 + 50*4) / 150 = 2.0, unweighted mean of the lot costs = (1 + 4) / 2 = 2.5, newest lot = 4, parent
    // average = 3. A child costed from any of them reads as its own wrong value, never as 3.
    // The child must be costed at the parent's average 3: movement, lot and its own average.
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(50), averageCost: D(3) }));
    prisma.product.findFirst.mockResolvedValueOnce(
      variant({ id: "variant-1", currentStock: D(0), averageCost: null }),
    );
    prisma.stockLot.findMany.mockResolvedValue([
      { id: "lot-old", remainingQty: D(100), unitCost: D(1) },
      { id: "lot-new", remainingQty: D(50), unitCost: D(4) },
    ]);
    const result = await service.assignToVariants(
      { parentProductId: "parent-1", assignments: [{ productId: "variant-1", qty: 10 }] } as any,
      "user-1",
    );
    expect(result.assignments[0].unitCost).toBe(3);
    const movement = prisma.stockMovement.create.mock.calls
      .map((c: any) => c[0].data)
      .find((d: any) => d.productId === "variant-1");
    expect(movement.unitCost.toString()).toBe("3");
    expect(movement.avgCostAfter.toString()).toBe("3");
    expect(prisma.stockLot.create.mock.calls[0][0].data.unitCost.toString()).toBe("3");
    expect(
      prisma.product.update.mock.calls
        .find((c: any) => c[0].where.id === "variant-1")[0]
        .data.averageCost.toString(),
    ).toBe("3");
  });

  it("conserves lots: the parent's lot drawdown sums to exactly what the variant lots gain", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(50) }));
    prisma.product.findFirst
      .mockResolvedValueOnce(variant({ id: "variant-1" }))
      .mockResolvedValueOnce(variant({ id: "variant-2" }));
    prisma.stockLot.findMany.mockResolvedValue([
      { id: "lot-a", remainingQty: D(10), unitCost: D(3) },
      { id: "lot-b", remainingQty: D(20), unitCost: D(5) },
    ]);

    await service.assignToVariants(
      {
        parentProductId: "parent-1",
        assignments: [
          { productId: "variant-1", qty: 6 },
          { productId: "variant-2", qty: 9 },
        ],
      } as any,
      "user-1",
    );

    const drawdown = prisma.stockLot.update.mock.calls.reduce(
      (sum: Prisma.Decimal, c: any) => sum.add(c[0].data.remainingQty.decrement),
      D(0),
    );
    const opened = prisma.stockLot.create.mock.calls.reduce(
      (sum: Prisma.Decimal, c: any) => sum.add(c[0].data.qty),
      D(0),
    );
    expect(drawdown.toString()).toBe("15");
    expect(opened.toString()).toBe("15");
    expect(drawdown.toString()).toBe(opened.toString());
  });

  it("creates a new variant inline that inherits the parent's price tiers, category, unitsPerBox, costing, and regulated fields", async () => {
    prisma.product.findUnique.mockResolvedValue(
      parent({
        currentStock: D(20),
        category: "Beverages",
        unitsPerBox: 12,
        costingMethod: "AVCO",
        trackedCategoryId: "cat-1",
        regUomUnit: "EA",
      }),
    );
    prisma.product.findFirst.mockResolvedValue(null); // no name collision
    prisma.product.create.mockResolvedValue(
      variant({
        id: "new-variant-1",
        variantName: "Zero",
        costingMethod: "AVCO",
        currentStock: D(0),
      }),
    );

    const result = await service.assignToVariants(
      {
        parentProductId: "parent-1",
        assignments: [{ newVariant: { name: "Zero" }, qty: 4 }],
      } as any,
      "user-1",
    );

    expect(prisma.product.create).toHaveBeenCalledTimes(1);
    const createData = prisma.product.create.mock.calls[0][0].data;
    expect(createData.parentProductId).toBe("parent-1");
    expect(createData.variantName).toBe("Zero");
    // B1: a variant stores its BARE label in both columns; the display name is composed at read time.
    expect(createData.name).toBe("Zero");
    expect(createData.category).toBe("Beverages");
    expect(createData.unitsPerBox).toBe(12);
    expect(createData.costingMethod).toBe("AVCO");
    expect(createData.trackedCategoryId).toBe("cat-1");
    expect(createData.regUomUnit).toBe("EA");

    expect(result.assignments[0].created).toBe(true);
    expect(result.assignments[0].productId).toBe("new-variant-1");
  });

  it("B1: a new variant typed as '<parent> - <label>' (any case) is stored bare and collision-checked bare", async () => {
    prisma.product.findUnique.mockResolvedValue(parent());
    prisma.product.findFirst.mockResolvedValue(null);
    prisma.product.create.mockResolvedValue(
      variant({ id: "new-variant-2", variantName: "Zero", currentStock: D(0) }),
    );

    await service.assignToVariants(
      {
        parentProductId: "parent-1",
        assignments: [{ newVariant: { name: "COLA 24PK - Zero" }, qty: 1 }],
      } as any,
      "user-1",
    );

    const createData = prisma.product.create.mock.calls[0][0].data;
    expect(createData.name).toBe("Zero");
    expect(createData.variantName).toBe("Zero");
    // legacy rows of this writer stored the composed spelling in `name`: it still counts as taken
    const probe = prisma.product.findFirst.mock.calls
      .map((c: any[]) => c[0]?.where)
      .find((w: any) => w?.OR);
    expect(probe.OR).toEqual(
      expect.arrayContaining([
        { name: { equals: "Zero", mode: "insensitive" } },
        { name: { equals: "Cola 24pk - Zero", mode: "insensitive" } },
        { variantName: { equals: "Zero", mode: "insensitive" } },
      ]),
    );
  });

  it("B1 R3: a new variant that is only the parent prefix is a coded 400; nothing is created", async () => {
    prisma.product.findUnique.mockResolvedValue(parent());
    prisma.product.findFirst.mockResolvedValue(null);

    const err = await service
      .assignToVariants(
        {
          parentProductId: "parent-1",
          assignments: [{ newVariant: { name: "COLA 24PK - " }, qty: 1 }],
        } as any,
        "user-1",
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: API_ERROR_CODES.VARIANT_NAME_PREFIX_ONLY });
    expect(prisma.product.create).not.toHaveBeenCalled();
  });

  it("costs a STANDARD-costed parent from its standardCost, never $0, when averageCost is null", async () => {
    // recordPurchase never writes averageCost for a STANDARD product, so this
    // is the NORMAL state of a STANDARD generic — not an edge case.
    prisma.product.findUnique.mockResolvedValue(
      parent({
        currentStock: D(20),
        costingMethod: "STANDARD",
        standardCost: D(5),
        averageCost: null,
      }),
    );
    prisma.product.findFirst.mockResolvedValue(variant({ costingMethod: "AVCO" }));

    const result = await service.assignToVariants(
      { parentProductId: "parent-1", assignments: [{ productId: "variant-1", qty: 10 }] } as any,
      "user-1",
    );

    expect(result.assignments[0].unitCost).toBe(5);
    const variantUpdate = prisma.product.update.mock.calls.find(
      (c: any) => c[0].where.id === "variant-1",
    )!;
    expect(variantUpdate[0].data.averageCost.toString()).toBe("5");
  });

  it("leaves the variant's averageCost untouched when no cost is known anywhere", async () => {
    prisma.product.findUnique.mockResolvedValue(
      parent({ currentStock: D(20), averageCost: null, standardCost: null }),
    );
    prisma.product.findFirst.mockResolvedValue(variant());

    await service.assignToVariants(
      { parentProductId: "parent-1", assignments: [{ productId: "variant-1", qty: 10 }] } as any,
      "user-1",
    );

    const variantUpdate = prisma.product.update.mock.calls.find(
      (c: any) => c[0].where.id === "variant-1",
    )!;
    // A fabricated 0 would read as a real "$0 cost" in getValuation and drop
    // the variant off the "no cost set" report.
    expect(variantUpdate[0].data.averageCost).toBeUndefined();
    // W-2014: the movement row carries no cost either: the replay reads a 0 as a real $0 receipt.
    const row = stockHelper.written().find((d: any) => d.productId === "variant-1")!;
    expect(row.unitCost).toBeNull();
  });

  it("only accepts an ACTIVE child as a target", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(20) }));
    prisma.product.findFirst.mockResolvedValue(null);

    const err = await service
      .assignToVariants(
        { parentProductId: "parent-1", assignments: [{ productId: "variant-1", qty: 5 }] } as any,
        "user-1",
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(prisma.product.findFirst.mock.calls[0][0].where).toMatchObject({
      id: "variant-1",
      parentProductId: "parent-1",
      isActive: true,
    });
  });

  it("rejects the same variant twice rather than costing both rows off one stale snapshot", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(20) }));
    prisma.product.findFirst.mockResolvedValue(variant());

    const err = await service
      .assignToVariants(
        {
          parentProductId: "parent-1",
          assignments: [
            { productId: "variant-1", qty: 3 },
            { productId: "variant-1", qty: 4 },
          ],
        } as any,
        "user-1",
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(stockHelper.written()).toHaveLength(0);
    expect(prisma.product.update).not.toHaveBeenCalled();
  });

  it("rejects boxes/pieces for a parent that is not sold in boxes instead of dropping the row", async () => {
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(20), unitsPerBox: null }));

    const err = await service
      .assignToVariants(
        { parentProductId: "parent-1", assignments: [{ productId: "variant-1", boxes: 2 }] } as any,
        "user-1",
      )
      .catch((e) => e);

    expect(err).toBeInstanceOf(BadRequestException);
    expect(stockHelper.written()).toHaveLength(0);
  });

  it("opens variant lots only for the quantity the parent's lots actually covered", async () => {
    // Opening stock imported straight onto currentStock leaves the generic
    // with fewer open lot units than stock — the uncovered share must not be
    // re-lotted onto the variants.
    prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(50) }));
    prisma.product.findFirst
      .mockResolvedValueOnce(variant({ id: "variant-1" }))
      .mockResolvedValueOnce(variant({ id: "variant-2" }));
    prisma.stockLot.findMany.mockResolvedValue([
      { id: "lot-a", remainingQty: D(10), unitCost: D(3) },
    ]);

    await service.assignToVariants(
      {
        parentProductId: "parent-1",
        assignments: [
          { productId: "variant-1", qty: 20 },
          { productId: "variant-2", qty: 10 },
        ],
      } as any,
      "user-1",
    );

    const drawdown = prisma.stockLot.update.mock.calls.reduce(
      (sum: Prisma.Decimal, c: any) => sum.add(c[0].data.remainingQty.decrement),
      D(0),
    );
    const opened = prisma.stockLot.create.mock.calls.reduce(
      (sum: Prisma.Decimal, c: any) => sum.add(c[0].data.qty),
      D(0),
    );
    expect(drawdown.toString()).toBe("10");
    expect(opened.toString()).toBe("10");
  });

  // ── B964-2: a NEW variant's name is user-typed text that becomes Product.name / variantName ──

  it("refuses a formula-led newVariant.name with a coded 400 naming the row, before any transaction or write", async () => {
    const err: any = await service
      .assignToVariants(
        {
          parentProductId: "parent-1",
          assignments: [
            { newVariant: { name: "Cherry" }, qty: 1 },
            { newVariant: { name: "=HYPERLINK(1)" }, qty: 2 },
          ],
        } as any,
        "user-1",
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({
      code: "TEXT_CELL_FORMULA_LEAD",
      field: "variantName",
      index: 1,
      message: "Variant name can't start with =, +, -, @ or a tab/line break",
    });
    expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    expect(prisma.product.create).not.toHaveBeenCalled();
  });
  // ── W-2481: the variant lot's expiry date ──

  describe("expiry date carry (W-2481)", () => {
    const parentLot = (id: string, received: string, expiry: string | null) => ({
      id,
      qty: D(100),
      remainingQty: D(100),
      unitCost: D(3),
      purchaseDate: new Date(`${received}T00:00:00.000Z`),
      createdAt: new Date(`${received}T00:00:00.000Z`),
      expiryDate: expiry ? new Date(`${expiry}T00:00:00.000Z`) : null,
    });
    const assign = async (lots: any[]) => {
      prisma.product.findUnique.mockResolvedValue(parent({ currentStock: D(100) }));
      prisma.product.findFirst.mockResolvedValueOnce(variant({ id: "variant-1" }));
      prisma.stockLot.findMany.mockResolvedValue(lots);
      await service.assignToVariants(
        { parentProductId: "parent-1", assignments: [{ productId: "variant-1", qty: 10 }] } as any,
        "user-1",
      );
      return prisma.stockLot.create.mock.calls[0][0].data;
    };

    it("the variant lot takes the oldest date the oldest-first walk reaches on the parent", async () => {
      const lots = [
        parentLot("lot-old", "2026-10-01", "2026-12-01"),
        parentLot("lot-new", "2026-11-01", "2027-03-01"),
      ];
      const data = await assign(lots);
      expect(data.expiryDate).toEqual(new Date("2027-03-01T00:00:00.000Z"));
    });

    it("writes no date key when the walk reaches no dated lot", async () => {
      const lots = [
        parentLot("lot-old", "2026-10-01", "2026-12-01"),
        parentLot("lot-new", "2026-11-01", null),
      ];
      const data = await assign(lots);
      expect(data).not.toHaveProperty("expiryDate");
    });
  });
});
