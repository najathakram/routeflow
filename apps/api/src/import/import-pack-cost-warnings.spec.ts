/**
 * PR-4a of the import-stock decision (live ruling 2026-12-02): the warnings a products-import row owes about its pack
 * and cost. The write is unchanged; these only say what the row does.
 * - C6/S8: a new product whose Cost (per piece) x Units Per Box is above its Rate (per box).
 * - S2: introducing a pack keeps stock and cost as they are; the stock is named, and the standard cost is checked
 *   when there is no average cost.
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
import { PACK_COST_ABOVE_PIECE_WARNING } from "./import-pack-reading";
import { packCostAboveRateWarning } from "./import-price-ladder";

describe("products import: pack and cost warnings (PR-4a: C6, S8, S2)", () => {
  let service: ImportService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let productsService: Record<string, jest.Mock>;
  let familyImport: Record<string, jest.Mock>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    productsService = {
      create: jest.fn().mockResolvedValue({ id: "prod-new" }),
      update: jest.fn().mockResolvedValue({ id: "prod-cola" }),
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
      recordLinks: jest.fn().mockResolvedValue(undefined),
      summarize: jest.fn().mockReturnValue({}),
      recordApplied: jest.fn().mockResolvedValue(undefined),
    };
    const mod = await Test.createTestingModule({
      providers: [
        ImportService,
        {
          provide: SellingRestrictionsService,
          useValue: { judgeStaffWrite: jest.fn() },
        },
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

  const preview = (csv: string) =>
    service.importProducts(Buffer.from(csv), "user-1", { dryRun: true });

  describe("C6/S8: a new product with a pack", () => {
    it.each([
      [
        "C6: cost entered per case",
        "QA Cola 24pk B,QA-COLA24B,36.00,24,24.00",
        "Cost 24 x Units Per Box 24 = 576.00 is above the Rate 36.00",
      ],
      [
        "S8: rate entered per piece",
        "QA Cola 24pk C,QA-COLA24C,1.50,24,1.00",
        "Cost 1 x Units Per Box 24 = 24.00 is above the Rate 1.50",
      ],
    ])("%s: the row warns and still creates", async (_name, line, said) => {
      stubProductCatalog(prisma, []);
      const out = await preview(`Item Name,SKU,Rate,Units Per Box,Cost\n${line}\n`);

      expect(out.rows[0]).toMatchObject({
        action: "create",
        warnings: [expect.stringContaining(said)],
      });
      expect(out.warnings).toEqual(expect.arrayContaining([expect.stringContaining(said)]));
    });

    it("a cost at or below Rate / Units Per Box says nothing", async () => {
      stubProductCatalog(prisma, []);
      const out = await preview(
        "Item Name,SKU,Rate,Units Per Box,Cost\nQA Cola 24pk D,QA-COLA24D,36.00,24,1.50\n",
      );

      expect(out.rows[0].warnings).toBeUndefined();
    });
  });

  describe("S2: an import that introduces a pack", () => {
    const loose = {
      name: "QA Cola Loose",
      sku: "QA-COLA-L",
      barcode: null,
      kind: "STANDARD",
      parentProductId: null,
      unit: "case",
      unitsPerBox: null,
      currentStock: 10,
      pricePerUnit: 36,
      standardCost: 24,
      averageCost: null,
      trackedSubcategoryId: null,
    };

    it("names the stock it keeps as pieces, and checks the standard cost when there is no average cost", async () => {
      stubProductCatalog(prisma, loose);
      const out = await preview("SKU,Units Per Box\nQA-COLA-L,24\n");

      expect(out.rows[0]).toMatchObject({
        action: "update",
        changes: { unitsPerBox: { from: null, to: 24 } },
      });
      expect(out.rows[0].warnings).toEqual([
        expect.stringContaining("Stock 10 is kept as 10 pieces"),
        PACK_COST_ABOVE_PIECE_WARNING,
      ]);
    });

    it("no stock and a cost below the piece price: nothing to say", async () => {
      stubProductCatalog(prisma, { ...loose, currentStock: 0, standardCost: 1 });
      const out = await preview("SKU,Units Per Box\nQA-COLA-L,24\n");

      expect(out.rows[0].warnings).toBeUndefined();
    });
  });

  describe("W-3404: a first box size keeps the Rate, which now counts for the box", () => {
    const widget = {
      name: "Widget",
      sku: "W-1",
      barcode: null,
      kind: "STANDARD",
      parentProductId: null,
      unit: "each",
      unitsPerBox: null,
      currentStock: 0,
      pricePerUnit: 15,
      priceTier2: 13,
      standardCost: null,
      averageCost: null,
      trackedSubcategoryId: null,
    };
    const warned = async (product: object, csv: string) => {
      stubProductCatalog(prisma, { ...widget, ...product });
      return (await preview(csv)).rows[0].warnings;
    };

    it.each([
      ["Rate left out", "SKU,Units Per Box\nW-1,5\n"],
      ["Rate blank", "SKU,Rate,Units Per Box\nW-1,,5\n"],
      ["the same Rate", "SKU,Rate,Units Per Box\nW-1,15.00,5\n"],
    ])("A1: %s: the row says what the Rate counts for now", async (_name, csv) => {
      expect(await warned({}, csv)).toEqual([
        "Rate 15.00 is kept and now counts for a box of 5 (3.00 each). If it was the price of one piece, put 75.00 in Rate, and T2 to T5 the same way, then import again.",
      ]);
    });

    it.each([
      ["the row changes Rate", {}, "SKU,Rate,Units Per Box\nW-1,75.00,5\n"],
      ["the row sets no size", {}, "SKU,Item Name\nW-1,Widget B\n"],
      ["a size was there already", { unitsPerBox: 5 }, "SKU,Units Per Box\nW-1,6\n"],
      ["the price was per case all along", { unit: "case" }, "SKU,Units Per Box\nW-1,5\n"],
    ])("A1 guard: %s: no such note", async (_name, product, csv) => {
      expect(((await warned(product, csv)) ?? []).join(" ")).not.toContain("now counts for");
    });
  });

  describe("W-2407 B-a/B-b: a plain Cost that looks like a whole box says so, on every path", () => {
    const boxed = {
      name: "acme-cola",
      sku: null,
      barcode: null,
      kind: "STANDARD",
      parentProductId: null,
      unit: "box",
      unitsPerBox: 5,
      currentStock: 0,
      pricePerUnit: 30,
      standardCost: 4.95,
      averageCost: null,
      trackedSubcategoryId: null,
    };

    it("T11 B-a: an update row typing Cost 24.75 on an already-boxed product warns and counts", async () => {
      stubProductCatalog(prisma, boxed);
      const out = await preview("Name,Cost,Units Per Box\nacme-cola,24.75,5\n");

      expect(out.rows[0]).toMatchObject({
        action: "update",
        changes: { standardCost: { from: 4.95, to: 24.75 } },
        warnings: [
          "Cost is above the price of one piece (Rate divided by Units Per Box). The cost may be for a whole box, or the Rate for one piece. Put a whole-box cost in the Cost per box column, and the price of a whole box in Rate, then import again.",
        ],
      });
      expect(out.warnings).toEqual(
        expect.arrayContaining([
          "1 product has a cost above the price per piece. Check Cost and Units Per Box on those rows, then import again.",
        ]),
      );
    });

    it("T12 B-b: a variant create inheriting the family pack 5 with Cost 24.75, Rate 30 warns", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.findFirst.mockImplementation((a?: { where?: { id?: string } }) =>
        Promise.resolve(
          a?.where?.id === "fam-1"
            ? { id: "fam-1", unitsPerBox: 5, priceTier2: null, priceTier3: null }
            : null,
        ),
      );
      familyImport.planRows.mockResolvedValue({
        decisions: new Map([
          [
            0,
            {
              existing: null,
              target: { key: "acme-soda", name: "Acme Soda", id: "fam-1", state: "existing" },
              label: "Cola",
              regroups: true,
              names: { name: "Acme Soda - Cola", variantName: "Cola", nameIsWhole: true },
              shown: "Acme Soda - Cola",
              info: {
                matchedBy: null,
                name: "Acme Soda",
                state: "existing",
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
      const out = await preview(
        "Name,Family,Variant Name,Rate,Cost\nacme-cola,Acme Soda,Cola,30,24.75\n",
      );

      expect(out.rows[0].warnings).toEqual([
        "Cost 24.75 x Units Per Box 5 = 123.75 is above the Rate 30.00. Cost is for one piece. If 24.75 is the cost of the whole box, put it in the Cost per box column.",
      ]);
      expect(out.warnings).toEqual(
        expect.arrayContaining([
          "1 product has a cost above the price per piece. Check Cost and Units Per Box on those rows, then import again.",
        ]),
      );
    });

    it("a per-box row whose box cost is above the Rate gets its own line, never the Cost x Units Per Box line", async () => {
      stubProductCatalog(prisma, []);
      const out = await preview("Name,Rate,Units Per Box,Cost per box\nacme-cola,20,5,24.75\n");

      expect(out.rows[0].warnings).toEqual([
        "A box cost of 24.75 is above the Rate 20.00. Check both figures in the file, then import again.",
      ]);
    });
  });

  describe("W-2410: a note says what happened, then what to do", () => {
    it("pack cost above rate returns a note with a next step", () => {
      const note = packCostAboveRateWarning({
        unitsPerBox: 24,
        standardCost: 1,
        pricePerUnit: 1.5,
      });
      expect(note).toEqual({
        text: expect.stringContaining("is above the Rate 1.50"),
        next: expect.stringMatching(/^\S+(\s+\S+){2,}/),
      });
      expect(note?.next).not.toMatch(/^(please )?try again\.?$/i);
    });

    it("preview rows carry notes and the joined warning", async () => {
      stubProductCatalog(prisma, []);
      const out = await preview(
        "Item Name,SKU,Rate,Units Per Box,Cost\nQA Cola 24pk C,QA-COLA24C,1.50,24,1.00\n",
      );

      const notes = out.rows[0].notes ?? [];
      expect(notes).toHaveLength(1);
      expect(out.rows[0].warnings).toEqual(notes.map((n) => `${n.text} ${n.next}`));
      expect(out.notes.map((n) => n.text)).toEqual(
        expect.arrayContaining([`Row 1 (QA Cola 24pk C): ${notes[0].text}`]),
      );
    });
  });
});
