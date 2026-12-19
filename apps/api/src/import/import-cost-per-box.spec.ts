/**
 * W-2407 (panel decision 2026-12-18): the product import's optional "Cost per box" column. The cell is divided once,
 * by the pack the row leaves with, into the per-piece standardCost, before the plan and before every write door, so
 * the dry run and the apply see one figure (L-425). Acme products, tenant qa-cost-per-box; nothing here touches a
 * live tenant. T1-T10 and T13 live here; T11/T12 are in import-pack-cost-warnings.spec.ts, T14 in
 * import-column-aliases.spec.ts, T15 in import-columns.spec.ts and T16 in the commercial-columns DB spec.
 */
import { Test } from "@nestjs/testing";
import { ImportService } from "./import.service";
import { ProductFamilyImportService } from "./product-family-import.service";
import { PrismaService } from "../prisma/prisma.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { CustomersService } from "../customers/customers.service";
import { NumberingService } from "./numbering.service";
import { ExternalRefService } from "./external-ref.service";
import { ProductsService } from "../products/products.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { stubProductCatalog } from "../testing/product-catalog-stub";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";

const NO_PACK =
  "Cost per box needs Units Per Box. Add it to this row or to the product, or put the cost of one piece in Cost.";

describe("products import: Cost per box column (W-2407)", () => {
  let service: ImportService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let productsService: Record<string, jest.Mock>;
  let familyImport: Record<string, jest.Mock>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    productsService = {
      create: jest.fn().mockResolvedValue({ id: "prod-new" }),
      update: jest.fn().mockResolvedValue({ id: "prod-1" }),
      emitCatalogBulkChanged: jest.fn(),
      assertCanFlagTobacco: jest.fn().mockResolvedValue(undefined),
      assertMsrpAllowed: jest.fn().mockResolvedValue(undefined),
      assertIdentityAvailable: jest.fn().mockResolvedValue(undefined),
      assertReorderAllowed: jest.fn().mockResolvedValue(undefined),
    };
    familyImport = {
      currentFamilyNoops: jest.fn().mockResolvedValue(new Set()),
      assertRowCap: jest.fn(),
      assertPricingOff: jest.fn().mockResolvedValue(undefined),
      planRows: jest.fn().mockResolvedValue({
        decisions: new Map(),
        newFamilies: new Map(),
        created: new Map(),
      }),
      deactivateEmpty: jest.fn().mockResolvedValue([]),
      summarize: jest.fn().mockReturnValue({}),
      recordApplied: jest.fn().mockResolvedValue(undefined),
    };
    const mod = await Test.createTestingModule({
      providers: [
        ImportService,
        { provide: SellingRestrictionsService, useValue: { judgeStaffWrite: jest.fn() } },
        { provide: ProductFamilyImportService, useValue: familyImport },
        { provide: PrismaService, useValue: prisma },
        { provide: VendorBillsService, useValue: {} },
        { provide: CustomersService, useValue: {} },
        { provide: NumberingService, useValue: {} },
        {
          provide: ExternalRefService,
          useValue: { findLocalId: jest.fn().mockResolvedValue(null), record: jest.fn() },
        },
        { provide: ProductsService, useValue: productsService },
      ],
    }).compile();
    service = mod.get(ImportService);
  });

  const run = (csv: string, dryRun: boolean) =>
    service.importProducts(Buffer.from(csv), "user-1", { dryRun });

  const cola = {
    name: "acme-cola",
    sku: null,
    barcode: null,
    kind: "STANDARD",
    parentProductId: null,
    unit: "box",
    unitsPerBox: 5,
    currentStock: 0,
    pricePerUnit: 30,
    standardCost: 4,
    averageCost: null,
    trackedSubcategoryId: null,
  };

  it("T1 create: Cost per box 24.75, Units Per Box 5, Rate 30 stores 4.95 and no cost-above warning", async () => {
    stubProductCatalog(prisma, []);
    const csv = "Name,Rate,Units Per Box,Cost per box\nacme-cola-5pk,30.00,5,24.75\n";

    const preview = await run(csv, true);
    expect(preview.rows[0]).toMatchObject({
      action: "create",
      changes: { standardCost: { from: null, to: 4.95 } },
    });
    expect(preview.rows[0].changes).not.toHaveProperty("costPerBox");
    expect(preview.warnings.join("|")).not.toContain("is above the Rate");

    await run(csv, false);
    const dto = productsService.create.mock.calls[0][0];
    expect(dto.standardCost).toBe(4.95);
    expect(dto).not.toHaveProperty("costPerBox");
  });

  it.each([
    ["10", 3, 3.3333],
    ["100", 7, 14.2857],
    ["24.12345", 5, 4.8247],
  ])("T2 4 dp: %s / %i stores %f (the cell string is divided once)", async (cell, n, stored) => {
    stubProductCatalog(prisma, []);
    await run(`Name,Rate,Units Per Box,Cost per box\nacme-x,500,${n},${cell}\n`, false);

    expect(productsService.create.mock.calls[0][0].standardCost).toBe(stored);
  });

  it("T3 no pack anywhere: a Cost per box cell on a product with no pack is refused", async () => {
    stubProductCatalog(prisma, { ...cola, unitsPerBox: null });
    const out = await run("Name,Cost per box\nacme-cola,24.75\n", false);

    expect(out.rows[0]).toMatchObject({ action: "skip", reason: NO_PACK });
    expect(productsService.update).not.toHaveBeenCalled();
  });

  it("T4 update row with a blank Units Per Box uses the stored pack 5", async () => {
    stubProductCatalog(prisma, cola);
    const out = await run("Name,Cost per box\nacme-cola,24.75\n", true);

    expect(out.rows[0]).toMatchObject({
      action: "update",
      changes: { standardCost: { from: 4, to: 4.95 } },
    });
    expect(out.rows[0].warnings).toEqual([
      "Cost per box 24.75 was divided by this product's Units Per Box (5): 4.95 per piece. If that per-piece cost is wrong, correct Cost per box or Units Per Box in the file and import again.",
    ]);
  });

  it("T5 a stored pack of 0 is refused; a pack of 1 keeps the figure as typed", async () => {
    stubProductCatalog(prisma, [
      { ...cola, name: "acme-a", unitsPerBox: 0 },
      { ...cola, name: "acme-b", unitsPerBox: 1 },
    ]);
    const out = await run("Name,Cost per box\nacme-a,24.75\nacme-b,24.75\n", true);

    expect(out.rows[0]).toMatchObject({ action: "skip", reason: NO_PACK });
    expect(out.rows[1]).toMatchObject({
      action: "update",
      changes: { standardCost: { from: 4, to: 24.75 } },
    });
  });

  it("F2 a pack of 1 rounds the figure to 4 dp like every cost write", async () => {
    stubProductCatalog(prisma, { ...cola, unitsPerBox: 1 });
    const out = await run("Name,Cost per box\nacme-cola,24.12345\n", true);

    expect(out.rows[0]).toMatchObject({ changes: { standardCost: { from: 4, to: 24.1235 } } });
  });

  it("T6 Cost and Cost per box disagree: refused; agree at 4 dp: accepted", async () => {
    stubProductCatalog(prisma, []);
    const out = await run(
      "Name,Rate,Units Per Box,Cost,Cost per box\nacme-a,30,5,24.75,24.75\nacme-b,30,3,3.3333,10\n",
      true,
    );

    expect(out.rows[0]).toMatchObject({
      action: "skip",
      reason:
        "Cost 24.75 and Cost per box 24.75 don't match: 24.75 / 5 = 4.95 per piece. Fill in only one of them.",
    });
    expect(out.rows[1]).toMatchObject({
      action: "create",
      changes: { standardCost: { from: null, to: 3.3333 } },
    });
  });

  it("T7 re-import of the same per-box file is unchanged and writes nothing", async () => {
    stubProductCatalog(prisma, { ...cola, standardCost: "4.9500" });
    const out = await run("Name,Cost per box\nacme-cola,24.75\n", false);

    expect(out.unchanged).toBe(1);
    expect(out.rows[0].changes).toEqual({});
    expect(productsService.update).not.toHaveBeenCalled();
  });

  it("T8 introducing the pack and Cost per box in one row: one division, no costPerBox key", async () => {
    stubProductCatalog(prisma, { ...cola, unitsPerBox: null, standardCost: null });
    await run("Name,Units Per Box,Cost per box\nacme-cola,5,24.75\n", false);

    expect(productsService.update.mock.calls[0][1]).toEqual({
      unitsPerBox: 5,
      standardCost: 4.95,
      packReading: "piece",
    });
  });

  describe("variant rows (the family pack)", () => {
    const variantDecision = (id: string | null) => ({
      decisions: new Map([
        [
          0,
          {
            existing: null,
            target: { key: "acme-soda", name: "Acme Soda", id, state: id ? "existing" : "new" },
            label: "Cola",
            info: {
              matchedBy: null,
              name: "Acme Soda",
              state: id ? "existing" : "new",
              variantName: "Cola",
              displayName: "Acme Soda - Cola",
              movesFrom: null,
            },
          },
        ],
      ]),
      newFamilies: new Map(),
      created: new Map(),
    });
    const stubFamily = (unitsPerBox: number | null) => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.findFirst.mockImplementation((a?: { where?: { id?: string } }) =>
        Promise.resolve(
          a?.where?.id === "fam-1"
            ? { id: "fam-1", unitsPerBox, priceTier2: null, priceTier3: null }
            : null,
        ),
      );
    };
    const csv = "Name,Family,Variant Name,Rate,Cost per box\nacme-cola,Acme Soda,Cola,30,24.75\n";

    it("T9 a variant divides by the family pack and says so", async () => {
      stubFamily(5);
      familyImport.planRows.mockResolvedValue(variantDecision("fam-1"));
      const out = await run(csv, true);

      expect(out.rows[0]).toMatchObject({
        action: "create",
        changes: { standardCost: { from: null, to: 4.95 } },
      });
      expect(out.rows[0].warnings).toContain(
        "Cost per box 24.75 was divided by the family's Units Per Box (5): 4.95 per piece. If that per-piece cost is wrong, correct Cost per box or Units Per Box in the file and import again.",
      );
    });

    it("F1 a Family file without the column reads the family once per variant row, not twice", async () => {
      stubFamily(5);
      // a real read takes time: the answer lands after the row's other awaits
      const read = prisma.product.findFirst.getMockImplementation()!;
      prisma.product.findFirst.mockImplementation((a?: unknown) =>
        new Promise((r) => setTimeout(r, 5)).then(() => read(a)),
      );
      familyImport.planRows.mockResolvedValue(variantDecision("fam-1"));
      await run("Name,Family,Variant Name,Rate\nacme-cola,Acme Soda,Cola,30\n", true);

      const reads = prisma.product.findFirst.mock.calls.filter(
        ([a]) => (a as { where?: { id?: string } })?.where?.id === "fam-1",
      );
      expect(reads).toHaveLength(1);
    });

    it("T9 a new family with no pack in the file refuses the row, never stores 24.75", async () => {
      stubFamily(null);
      familyImport.planRows.mockResolvedValue(variantDecision(null));
      const out = await run(csv, true);

      expect(out.rows[0]).toMatchObject({ action: "skip", reason: NO_PACK });
    });
  });

  it("T10 the bound is on the derived figure, not the cell", async () => {
    stubProductCatalog(prisma, []);
    const out = await run(
      "Name,Rate,Units Per Box,Cost per box\nacme-a,2000000,24,1200000\nacme-b,2000000,2,99999999\n",
      true,
    );

    expect(out.rows[0]).toMatchObject({
      action: "create",
      changes: { standardCost: { from: null, to: 50000 } },
    });
    expect(out.rows[1]).toMatchObject({
      action: "skip",
      reason:
        "Cost per box 99999999 / 2 = 49999999.5 per piece. The cost of one piece must be 999999.9999 or less.",
    });
  });

  it("T13 big pack: 0.84 / 1000 stores 0.0008 and says it shows as 0.80 per box; 24.75 / 5 says nothing", async () => {
    stubProductCatalog(prisma, []);
    const out = await run(
      "Name,Rate,Units Per Box,Cost per box\nacme-gum,5,1000,0.84\nacme-cola,30,5,24.75\n",
      true,
    );

    expect(out.rows[0]).toMatchObject({
      action: "create",
      changes: { standardCost: { from: null, to: 0.0008 } },
    });
    expect(out.rows[0].warnings).toEqual([
      "Cost per box 0.84 is saved as 0.0008 per piece, which shows as 0.80 per box. If that box figure is wrong, correct Cost per box or Units Per Box in the file and import again.",
    ]);
    expect(out.rows[1].warnings).toBeUndefined();
  });
});
