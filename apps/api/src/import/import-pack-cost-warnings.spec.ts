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

describe("products import: pack and cost warnings (PR-4a: C6, S8, S2)", () => {
  let service: ImportService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let productsService: Record<string, jest.Mock>;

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
    const mod = await Test.createTestingModule({
      providers: [
        ImportService,
        {
          provide: SellingRestrictionsService,
          useValue: { judgeStaffWrite: jest.fn() },
        },
        {
          provide: ProductFamilyImportService,
          useValue: {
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
          },
        },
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
});
