/**
 * B1567 PR-3 (decision 2026-12-02-import-stock, Q5-O2): the products export and the products import
 * agree on every column. Each export header is either an import alias or a named read-only column,
 * never silently dropped; `Price per unit` is read against the pack the export was taken with.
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
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import {
  PRODUCT_COLUMNS,
  PRODUCT_EXPORT_READ_ONLY_HEADERS,
  normalizeHeader,
  resolveColumns,
} from "./import-columns";
import { PRODUCTS_EXPORT_HEADER } from "../products/products-export.service";
import { READ_ONLY_COLUMN_HOME } from "./product-export-round-trip";

describe("products export <-> products import symmetry (B1567 PR-3, Q5-O2)", () => {
  describe("header = aliases ∪ read-only", () => {
    const aliased = (h: string) => resolveColumns([h], PRODUCT_COLUMNS).unknownColumns.length === 0;
    const readOnly = new Set(PRODUCT_EXPORT_READ_ONLY_HEADERS.map(normalizeHeader));

    it("every export header is an import alias or a read-only column, never both", () => {
      for (const h of PRODUCTS_EXPORT_HEADER) {
        expect({ h, aliased: aliased(h), readOnly: readOnly.has(normalizeHeader(h)) }).toEqual({
          h,
          aliased: !readOnly.has(normalizeHeader(h)),
          readOnly: !aliased(h),
        });
      }
    });

    it("the read-only list names only export headers (set-equal partition)", () => {
      const header = new Set(PRODUCTS_EXPORT_HEADER.map(normalizeHeader));
      const union = new Set([
        ...PRODUCTS_EXPORT_HEADER.filter(aliased).map(normalizeHeader),
        ...readOnly,
      ]);
      expect([...union].sort()).toEqual([...header].sort());
    });

    it("every read-only column says where it is changed instead", () => {
      expect(Object.keys(READ_ONLY_COLUMN_HOME).sort()).toEqual(
        [...PRODUCT_EXPORT_READ_ONLY_HEADERS].sort(),
      );
    });

    it("Avg cost never aliases Cost", () => {
      expect(resolveColumns(["Avg cost"], PRODUCT_COLUMNS).byField.standardCost).toBeUndefined();
    });
  });

  describe("round trip through the import", () => {
    let service: ImportService;
    let prisma: ReturnType<typeof createMockPrisma>;
    let productsService: Record<string, jest.Mock>;

    const stored = {
      id: "prod-cola",
      name: "Cola 24pk",
      sku: "COLA-24",
      barcode: null,
      unitSku: null,
      kind: "STANDARD",
      isActive: true,
      parentProductId: null,
      parent: null,
      unit: "case",
      packLabel: null,
      baseUnitLabel: null,
      currentStock: 50,
      category: "Drinks",
      pricePerUnit: 36,
      priceTier2: 36,
      standardCost: null,
      msrp: null,
      isTobacco: false,
      trackedSubcategoryId: null,
    };

    /** The catalog the import sees, by any lookup it makes (id, code or name; one page or a prefetch). */
    const catalog = (rows: Record<string, unknown>[]) => {
      const hit = (where: any) =>
        rows.filter(
          (r) =>
            !where ||
            ((where.id === undefined || r.id === where.id) &&
              (where.sku === undefined || r.sku === where.sku) &&
              (where.barcode === undefined || r.barcode === where.barcode)),
        );
      prisma.product.findFirst.mockImplementation(async (a: any) => hit(a?.where)[0] ?? null);
      prisma.product.findUnique.mockImplementation(async (a: any) => hit(a?.where)[0] ?? null);
      prisma.product.findMany.mockImplementation(async (a: any) =>
        a?.where?.name ? [] : a?.cursor ? [] : hit(a?.where),
      );
    };

    const exportRow = (cells: Record<string, string>) => {
      const quote = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
      const line = PRODUCTS_EXPORT_HEADER.map((h) => quote(cells[h] ?? "")).join(",");
      return Buffer.from(`${PRODUCTS_EXPORT_HEADER.map(quote).join(",")}\n${line}\n`);
    };

    const colaCells = (over: Record<string, string>) => ({
      Name: "Cola 24pk",
      SKU: "COLA-24",
      Category: "Drinks",
      Unit: "case",
      "Price per unit": "36.00",
      "Avg cost": "1.10",
      "Units per case": "24",
      Stock: "50",
      Active: "Yes",
      Tobacco: "No",
      "Units sold": "3",
      "Net sales": "108.00",
      "Last sold date": "2026-12-01",
      "Product ID": "prod-cola",
      ...over,
    });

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

    it("export, edit price, import: the price moves and nothing else does", async () => {
      catalog([{ ...stored, unitsPerBox: 24 }]);

      const out = await service.importProducts(
        exportRow(colaCells({ "Price per unit": "40.00" })),
        "user-1",
      );

      expect(out.updated).toBe(1);
      expect(productsService.update).toHaveBeenCalledTimes(1);
      expect(productsService.update.mock.calls[0][1]).toEqual(
        expect.objectContaining({ pricePerUnit: 40 }),
      );
      expect(Object.keys(productsService.update.mock.calls[0][1])).toEqual(["pricePerUnit"]);
    });

    it("the read-only columns are named once with where each goes, never as unknown (N3)", async () => {
      catalog([{ ...stored, unitsPerBox: 24 }]);

      const out = await service.importProducts(exportRow(colaCells({})), "user-1", {
        dryRun: true,
      });

      expect(out.unknownColumns).toEqual([]);
      const rows = out.notes.filter((n) => n.text.startsWith("These export columns are ignored"));
      expect(rows).toHaveLength(1);
      const [note] = rows;
      for (const h of PRODUCT_EXPORT_READ_ONLY_HEADERS) expect(note.text).toContain(h);
      expect(note.text.length).toBeLessThanOrEqual(140);
      expect(note.text).not.toMatch(/ledger/i);
      expect(note.next).toBe(
        "To change one, use the product editor for Unit SKU and Active, and the inventory import for Stock. RouteFlow works out the rest.",
      );
    });

    it("export taken before a pack was added: the price is skipped, the row says why", async () => {
      catalog([{ ...stored, unitsPerBox: 24 }]);

      const out = await service.importProducts(
        exportRow(colaCells({ "Price per unit": "1.50", "Units per case": "" })),
        "user-1",
      );

      expect(productsService.update).not.toHaveBeenCalled();
      expect(out.unchanged).toBe(1);
      expect(out.warnings).toEqual(
        expect.arrayContaining([expect.stringContaining("pack changed since this export")]),
      );
    });

    it("a pack changed between export and import skips the price, keeps the row's other cells", async () => {
      catalog([{ ...stored, unitsPerBox: 12 }]);

      const out = await service.importProducts(
        exportRow(colaCells({ "Price per unit": "40.00", "Units per case": "", Category: "Soda" })),
        "user-1",
        { dryRun: true },
      );

      expect(out.rows[0]).toMatchObject({
        action: "update",
        changes: { category: { from: "Drinks", to: "Soda" } },
        warnings: [expect.stringContaining("pack changed since this export")],
      });
      expect(out.rows[0].changes).not.toHaveProperty("pricePerUnit");
    });

    it("R-1128 F1: a row that ADDS a pack keeps its Price per unit; the pack is never written alone", async () => {
      catalog([{ ...stored, unitsPerBox: null, unit: "each", pricePerUnit: 1.5, priceTier2: 1.5 }]);

      const out = await service.importProducts(
        exportRow(colaCells({ "Units per case": "24", "Price per unit": "36.00", Unit: "each" })),
        "user-1",
      );

      expect(productsService.update).toHaveBeenCalledTimes(1);
      const data = productsService.update.mock.calls[0][1];
      // r2-b's run before the fix: { unitsPerBox: 24, packReading: "piece" }, the price dropped.
      expect(data).toEqual({ unitsPerBox: 24, packReading: "piece", pricePerUnit: 36 });
      expect(out.warnings.join("\n")).not.toContain("pack changed since this export");
    });

    it("a plain Rate column is not pack-anchored (only the export's Price per unit is)", async () => {
      catalog([{ ...stored, unitsPerBox: 24 }]);

      await service.importProducts(Buffer.from("SKU,Rate\nCOLA-24,40.00\n"), "user-1");

      expect(productsService.update.mock.calls[0][1]).toEqual(
        expect.objectContaining({ pricePerUnit: 40 }),
      );
    });

    it("C10: a SKU in another case updates that product, never creates a second; its SKU keeps its case", async () => {
      catalog([{ ...stored, unitsPerBox: 24 }]);

      const out = await service.importProducts(
        Buffer.from("SKU,Item Name,Rate\ncola-24,Cola 24 New,38.00\n"),
        "user-1",
      );

      expect(productsService.create).not.toHaveBeenCalled();
      expect(out.updated).toBe(1);
      expect(productsService.update.mock.calls[0][0]).toBe("prod-cola");
      expect(productsService.update.mock.calls[0][1]).toEqual({
        name: "Cola 24 New",
        pricePerUnit: 38,
      });
    });

    it("an ID-matched row never rewrites SKU or name", async () => {
      catalog([{ ...stored, unitsPerBox: 24 }]);

      await service.importProducts(
        exportRow(colaCells({ Name: "Renamed", SKU: "NEW-SKU", "Price per unit": "40.00" })),
        "user-1",
      );

      expect(productsService.update.mock.calls[0][1]).toEqual({ pricePerUnit: 40 });
    });
  });
});
