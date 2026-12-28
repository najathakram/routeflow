/**
 * W-2407 (panel decision 2026-12-18): the product import's optional "Cost per box" column. The cell is divided once,
 * by the pack the row leaves with, into the per-piece standardCost, before the plan and before every write door, so
 * the dry run and the apply see one figure (L-425). Acme products, tenant qa-cost-per-box; nothing here touches a
 * live tenant. T1-T10 and T13 live here; T11/T12 are in import-pack-cost-warnings.spec.ts, T14 in
 * import-column-aliases.spec.ts, T15 in import-columns.spec.ts and T16 in the commercial-columns DB spec.
 */
import { Test } from "@nestjs/testing";
import { parseCostRows } from "./import-cost-per-box";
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

describe("parseCostRows (W-3297)", () => {
  it("reads the choices per row; nothing sent is nothing", () => {
    expect(parseCostRows('{"2":"box","3":"piece"}')).toEqual({ 2: "box", 3: "piece" });
    expect(parseCostRows(undefined)).toBeUndefined();
    expect(parseCostRows("")).toBeUndefined();
  });

  it.each([
    "{",
    "null",
    "3",
    "[]",
    '["box"]',
    '{"2":"case"}',
    '{"x":"box"}',
    '{"__proto__":"box"}',
  ])("refuses %s", (raw) => {
    expect(() => parseCostRows(raw)).toThrow(
      expect.objectContaining({
        status: 400,
        response: expect.objectContaining({ code: "IMPORT_COST_ROWS_INVALID" }),
      }),
    );
  });
});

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

  /**
   * W-3297 (panel decision 2026-12-27): a Cost column that looks like box costs is asked about once, and the answer reads
   * the column the same way in the preview and in the import. Without an answer the import does what it always did.
   */
  describe("products import: is the Cost column per box or per piece? (W-3297)", () => {
    const stored = (over: Record<string, unknown> = {}) => ({
      name: "acme-cola",
      sku: null,
      barcode: null,
      kind: "STANDARD",
      parentProductId: null,
      unit: "box",
      unitsPerBox: 12,
      currentStock: 0,
      pricePerUnit: 48,
      standardCost: null,
      averageCost: null,
      trackedSubcategoryId: null,
      ...over,
    });
    type Answer = "box" | "piece";
    type Rows = Record<number, "box" | "piece">;
    const preview = (csv: string, costIsPer?: Answer, costRows?: Rows): Promise<any> =>
      service.importProducts(Buffer.from(csv), "user-1", { dryRun: true, costIsPer, costRows });
    const apply = (csv: string, costIsPer?: Answer, costRows?: Rows): Promise<any> =>
      service.importProducts(Buffer.from(csv), "user-1", { costIsPer, costRows });
    const costOf = (row: any) => row.changes?.standardCost?.to;

    const HEAD = "Name,Rate,Units Per Box,Cost\n";
    const BOX = `${HEAD}acme-cola,48,12,47\n`;
    const MIXED = `${HEAD}acme-a,48,12,47\nacme-b,48,12,3.92\n`;

    it("Cost 47, box of 12, sells 48, answer box: 3.9167 in the preview and in the import", async () => {
      stubProductCatalog(prisma, []);
      const seen = await preview(BOX, "box");
      expect(costOf(seen.rows[0])).toBe(3.9167);
      expect(seen.warnings).toEqual([]);

      await apply(BOX, "box");
      expect(productsService.create.mock.calls[0][0].standardCost).toBe(3.9167);
    });

    it("asks once, with the figures of the first row that looks wrong", async () => {
      stubProductCatalog(prisma, []);
      expect((await preview(BOX)).costQuestion).toEqual({
        doubtful: 1,
        boxed: 1,
        example: { cost: 47, pack: 12, price: 48, turns: true },
        rows: [
          {
            row: 1,
            name: "acme-cola",
            per: "piece",
            piece: 47,
            box: 564,
            doubtful: true,
            different: false,
          },
        ],
      });
      expect((await preview(MIXED, "box")).costQuestion).toMatchObject({
        answer: "box",
        doubtful: 1,
        boxed: 2,
        example: { cost: 47, pack: 12, price: 48 },
      });
      expect((await preview(MIXED, "box")).costQuestion.rows).toMatchObject([
        { row: 2, name: "acme-b", per: "piece", piece: 3.92, box: 47.04, doubtful: false },
        { row: 1, name: "acme-a", per: "box", piece: 3.9167, box: 47, doubtful: true },
      ]);
    });

    describe("each product has its own choice", () => {
      // both look wrong, and only the first one is: acme-cheap really costs 3.50 a piece and sells below cost
      const TWO = `${HEAD}acme-grape,48,12,47\nacme-cheap,40,12,3.50\n`;
      const saved = () => productsService.create.mock.calls.map(([d]) => d.standardCost);
      const said = (out: any) => JSON.stringify([out.warnings, out.rows]);
      const OLD = /above the price|Cost per box column|import again/;

      it("for a box, but the second is for a piece: 3.9167 and 3.50, in the preview and in the import", async () => {
        stubProductCatalog(prisma, []);
        const out = await preview(TWO, "box", { 2: "piece" });
        expect(out.rows.map(costOf)).toEqual([3.9167, 3.5]);
        expect(out.costQuestion).toMatchObject({
          answer: "box",
          rows: [
            { row: 2, name: "acme-cheap", per: "piece", piece: 3.5, box: 42, chosen: true },
            { row: 1, name: "acme-grape", per: "box", piece: 3.9167, box: 47 },
          ],
        });
        expect(out.costQuestion.rows[1]).not.toHaveProperty("chosen");
        await apply(TWO, "box", { 2: "piece" });
        expect(saved()).toEqual([3.9167, 3.5]);
      });

      it("one product chosen and no answer for the rest: only that one changes", async () => {
        stubProductCatalog(prisma, []);
        await apply(TWO, undefined, { 1: "box" });
        expect(saved()).toEqual([3.9167, 3.5]);
        expect((await preview(TWO, undefined, { 1: "box" })).costQuestion).not.toHaveProperty(
          "answer",
        );
      });

      it("a choice for a row that has no question changes nothing", async () => {
        stubProductCatalog(prisma, []);
        await apply(`${HEAD}acme-a,48,,5\n`, undefined, { 1: "box", 99: "box" });
        expect(saved()).toEqual([5]);
      });

      describe("the products to check come first", () => {
        // six box costs, then two real piece costs, which "for a box" leaves as they are
        const EIGHT = `${HEAD}${[1, 2, 3, 4, 5, 6].map((i) => `acme-${i},48,12,47\n`).join("")}acme-cheap,40,12,3.50\nacme-fine,48,12,3.92\n`;
        const list = async (csv: string, answer?: Answer, rows?: Rows) => {
          stubProductCatalog(prisma, []);
          const all = (await preview(csv, answer, rows)).costQuestion.rows;
          return {
            names: all.map((r: any) => r.name),
            different: all.filter((r: any) => r.different).map((r: any) => r.name),
          };
        };

        it("for a box: both products it leaves are the first two, and marked", async () => {
          const { names, different } = await list(EIGHT, "box");
          expect(names.slice(0, 3)).toEqual(["acme-cheap", "acme-fine", "acme-1"]);
          expect(different).toEqual(["acme-cheap", "acme-fine"]);
        });

        it("one product put right: it is no longer marked, and no row moves", async () => {
          const before = await list(EIGHT, "box");
          const after = await list(EIGHT, "box", { 7: "piece" });
          expect(after.names).toEqual(before.names);
          expect(after.different).toEqual(["acme-fine"]);
        });

        it("for one piece: the box costs are first, and marked", async () => {
          const { names, different } = await list(EIGHT, "piece");
          expect(names[0]).toBe("acme-1");
          expect(different).toHaveLength(7); // the six at 47, and 3.50 against a piece price of 3.33
        });

        it("no answer: nothing is marked, the doubtful ones are first", async () => {
          const { names, different } = await list(EIGHT);
          expect(names.at(-1)).toBe("acme-fine");
          expect(different).toEqual([]);
        });

        it("a box cost above the price of the box is marked; a normal one isn't", async () => {
          const csv = `${HEAD}acme-a,48,12,47\nacme-b,48,12,30\nacme-c,48,12,50\n`;
          expect(await list(csv, "box")).toEqual({
            names: ["acme-c", "acme-b", "acme-a"],
            different: ["acme-c"],
          });
        });
      });

      describe("for a box: a figure nearer the price of one piece keeps its reading until its own row is answered", () => {
        // a box of 12 at 50.00: one piece sells for 4.17, so 6.00 is a piece cost and 0.50 is not
        const LOSS = `${HEAD}acme-grape,50,12,47\nacme-loss,50,12,6\nacme-free,0,12,3.92\n`;

        it("6.00 stays 6.00, and so does a cost with no price to judge it by; both are marked", async () => {
          stubProductCatalog(prisma, []);
          const out = await preview(LOSS, "box");
          expect(out.rows.map(costOf)).toEqual([3.9167, 6, 3.92]);
          expect(out.costQuestion.rows).toMatchObject([
            { name: "acme-loss", per: "piece", piece: 6, different: true },
            { name: "acme-free", per: "piece", piece: 3.92, different: true },
            { name: "acme-grape", per: "box", piece: 3.9167, different: false },
          ]);
          await apply(LOSS, "box");
          expect(saved()).toEqual([3.9167, 6, 3.92]);
        });

        it("chosen on its own row it is a box cost", async () => {
          stubProductCatalog(prisma, []);
          await apply(LOSS, "box", { 2: "box" });
          expect(saved()).toEqual([3.9167, 0.5, 3.92]);
        });

        it("the import still warns about the 6.00 nobody chose", async () => {
          stubProductCatalog(prisma, []);
          expect((await apply(LOSS, "box")).warnings).toEqual(
            expect.arrayContaining([expect.stringContaining("Row 2 (acme-loss): Cost 6 x")]),
          );
          expect(said(await apply(LOSS, "box", { 2: "piece" }))).not.toContain("Row 2");
        });

        it("the question shows a figure the answer turns, not the 6.00", async () => {
          stubProductCatalog(prisma, []);
          const csv = `${HEAD}acme-loss,50,12,6\nacme-grape,50,12,47\n`;
          expect((await preview(csv)).costQuestion.example).toMatchObject({
            cost: 47,
            turns: true,
          });
        });

        it("a box of 2 or 3 waits for its own row, and the question shows no figure for it", async () => {
          const small = `${HEAD}acme-two,10,2,8\nacme-three,12,3,7\n`;
          stubProductCatalog(prisma, []);
          const { costQuestion, rows } = await preview(small, "box");
          expect(rows.map(costOf)).toEqual([8, 7]);
          expect(costQuestion.example).toMatchObject({ cost: 8, turns: false });
          expect(costQuestion.rows.map((r: any) => r.different)).toEqual([true, true]);
          const tapped = await preview(small, "box", { 1: "box", 2: "box" });
          expect(tapped.rows.map(costOf)).toEqual([4, 2.3333]);
        });

        // the file's Rate and Cost, the stored cost and box price (12 in a box), what "for a box" gives
        it.each([
          ["the Rate typed per piece", 4, 3.5, "3.5000", 48, 3.5],
          ["the same, and the cost went up by a third", 4, 4.7, "3.5000", 48, 4.7],
          ["a stored cost that is itself a box cost proves nothing", 48, 46, "47.0000", 48, 3.8333],
          ["a stored cost of one piece: 47 is a box", 48, 47, "3.9200", 48, 3.9167],
        ])("%s", async (_w, rate, cost, was, price, saves) => {
          stubProductCatalog(prisma, stored({ standardCost: was, pricePerUnit: price }));
          const out = await preview(`Name,Rate,Cost\nacme-cola,${rate},${cost}\n`, "box");
          expect(out.costQuestion.example.turns).toBe(saves < 4 && saves !== cost);
          expect(out.costQuestion.rows[0]).toMatchObject({ piece: saves, different: cost !== 47 });
        });

        it("a box cost under 40% of the price is marked: it may be the cost of one piece", async () => {
          stubProductCatalog(prisma, []);
          const { rows } = (await preview(`${HEAD}acme-a,10,12,3.33\nacme-b,10,12,4.5\n`, "box"))
            .costQuestion;
          expect(rows.map((r: any) => [r.piece, r.different])).toEqual([
            [0.2775, true],
            [0.375, false],
          ]);
        });

        it("every pack: a cost of one piece up to twice its price is never divided, a usual box cost is", async () => {
          const packs = [2, 3, 4, 5, 6, 10, 12, 24];
          const percents = Array.from({ length: 160 }, (_, i) => 40 + i); // 40% to 199%
          const read = async (pack: number, price: number, costs: number[]) => {
            stubProductCatalog(prisma, []);
            const lines = costs.map((c, i) => `acme-${i},${price},${pack},${c}`);
            const { rows } = await preview(`${HEAD}${lines.join("\n")}\n`, "box");
            return rows.map(costOf) as number[];
          };
          const of = (price: number) => percents.map((x) => Math.round(price * x) / 100);
          const divided: unknown[] = [];
          for (const pack of packs)
            for (const price of [12, 50, 99.9]) {
              const piece = of(price / pack);
              // in a box of 2 or 3 a box cost and a cost above the piece price can be the same figure
              const costs = pack > 3 ? piece : [...piece, ...of(price).slice(0, 71)];
              const saved = await read(pack, price, costs);
              costs.forEach((cost, i) => saved[i] !== cost && divided.push([pack, price, cost]));
              if (pack > 3)
                expect((await read(pack, price, [price * 0.7]))[0]).toBeLessThan(price / pack);
            }
          expect(divided).toEqual([]);
        });
      });

      it.each<[string, Answer | undefined, Rows | undefined]>([
        ["not answered", undefined, undefined],
        ["for a box", "box", undefined],
        ["for one piece", "piece", undefined],
        ["one row on its own", undefined, { 1: "piece" }],
      ])("the list replaces the old warning in the preview: %s", async (_w, answer, rows) => {
        stubProductCatalog(prisma, []);
        expect(said(await preview(TWO, answer, rows))).not.toMatch(OLD);
        stubProductCatalog(prisma, stored());
        const csv = "Name,Cost\nacme-cola,47\n";
        expect(said(await preview(csv, answer, rows))).not.toMatch(OLD);
      });

      it("an import with no answer warns as before, and an answered one doesn't", async () => {
        stubProductCatalog(prisma, []);
        expect(said(await apply(TWO))).toContain(
          "2 products have a cost above the price per piece.",
        );
        expect(said(await apply(TWO, undefined, { 1: "piece" }))).toContain(
          "1 product has a cost above the price per piece.",
        );
        expect(said(await apply(TWO, "piece"))).not.toMatch(OLD);
      });

      it("a box cost above the price of the box is still named after the answer", async () => {
        stubProductCatalog(prisma, []);
        const out = await preview(`${HEAD}acme-a,48,12,50\n`, "box");
        expect(out.warnings).toEqual([
          "Row 1 (acme-a): Cost per box 50 is above the Rate 48.00. Check both figures in the file, then import again.",
        ]);
      });

      it("a pack that meets a too high stored average still warns: that figure is not in the list", async () => {
        stubProductCatalog(prisma, stored({ unitsPerBox: null, standardCost: 3, averageCost: 47 }));
        const out = await preview("Name,Units Per Box,Cost\nacme-cola,12,3\n");
        expect(said(out)).toContain("Cost is above the price of one piece");
      });
    });

    it("no answer, or one piece: stores 47, as before", async () => {
      stubProductCatalog(prisma, []);
      await apply(BOX);
      await apply(BOX, "piece");
      expect(productsService.create.mock.calls.map(([d]) => d.standardCost)).toEqual([47, 47]);
    });

    it("a mixed file, for a box: 47 becomes 3.9167 and 3.92 stays", async () => {
      stubProductCatalog(prisma, []);
      const out = await preview(MIXED, "box");
      expect(out.rows.map(costOf)).toEqual([3.9167, 3.92]);
      await apply(MIXED, "box");
      expect(productsService.create.mock.calls.map(([d]) => d.standardCost)).toEqual([
        3.9167, 3.92,
      ]);
    });

    it("no pack on the row, or a pack of 1: Cost 5 stays 5 with answer box, and is not counted", async () => {
      stubProductCatalog(prisma, []);
      const out = await preview(`${HEAD}acme-a,48,12,47\nacme-b,4,,5\nacme-c,4,1,5\n`, "box");
      expect(out.rows.map(costOf)).toEqual([3.9167, 5, 5]);
      expect(out.skipped).toBe(0);
      expect(out.costQuestion).toMatchObject({ doubtful: 1, boxed: 1 });
    });

    it("stored 47, file 47: asks although nothing changes; answer box repairs it", async () => {
      stubProductCatalog(prisma, stored({ standardCost: "47.0000" }));
      const csv = "Name,Cost\nacme-cola,47\n";
      const out = await preview(csv);
      expect(out.unchanged).toBe(1);
      expect(out.costQuestion).toMatchObject({
        doubtful: 1,
        example: { cost: 47, pack: 12, price: 48 },
      });
      expect(costOf((await preview(csv, "box")).rows[0])).toBe(3.9167);
    });

    it("a hand-corrected 7.25 is not undone: file 36.25 on a pack of 5, no Rate", async () => {
      // the price alone does not give it away (36.25 is under 200 / 5): the stored average x 5 does
      const own = {
        unitsPerBox: 5,
        pricePerUnit: 200,
        averageCost: "7.2500",
        standardCost: "7.2500",
      };
      stubProductCatalog(prisma, stored(own));
      const csv = "Name,Cost\nacme-cola,36.25\n";
      const before = await preview(csv);
      expect(costOf(before.rows[0])).toBe(36.25); // what an unanswered import still writes
      expect(before.costQuestion).toMatchObject({ doubtful: 1 });
      // 36.25 also fits one piece at 40.00, so the answer for the file marks it and its own row turns it
      expect((await preview(csv, "box")).costQuestion.rows).toMatchObject([
        { per: "piece", piece: 36.25, different: true },
      ]);
      const out = await apply(csv, "box", { 1: "box" });
      expect(out.unchanged).toBe(1);
      expect(productsService.update).not.toHaveBeenCalled();
    });

    it("a right piece cost on a product whose stored average is a box cost is not asked about", async () => {
      stubProductCatalog(
        prisma,
        stored({ unitsPerBox: 5, pricePerUnit: 50, averageCost: "37.5000" }),
      );
      expect(await preview("Name,Cost\nacme-cola,7.5\n")).not.toHaveProperty("costQuestion");
    });

    describe("every way a cost comes from a file, beside what master 5ad6949e10 saves", () => {
      type Saved = number | "none" | "skipped"; // none: a stored cost is kept, a new product gets none
      const same = (v: Saved): [Saved, Saved] => [v, v];
      const FILES: [string, string, [master: Saved, here: Saved]][] = [
        ["Cost", "3.92", same(3.92)],
        ["Cost", "47", same(47)],
        ["Cost", "0", same(0)],
        ["Cost", "", same("none")],
        ["Cost", "n/a", same("skipped")],
        ["Cost per box", "47", same(3.9167)],
        ["Cost per box", "600", same(50)],
        ["Cost per box", "0", same(0)],
        ["Cost per box", "", same("none")],
        ["Cost per box", "n/a", same("skipped")],
        ["Cost,Cost per box", "3.9167,47", same(3.9167)],
        ["Cost,Cost per box", "3.92,47", same("skipped")],
        ["Cost,Cost per box", "0,47", same("skipped")],
        ["Cost,Cost per box", ",47", same(3.9167)],
        ["Cost,Cost per box", "47,", same(47)],
        // the piece column alone: master doesn't read it
        ["Cost per piece", "3.92", ["none", 3.92]],
        ["Cost per piece", "47", same("none")], // too high for a piece, whatever is answered
        ["Cost per piece", "0.00", same("none")],
        ["Cost per piece", "", same("none")],
        ["Cost per piece", "n/a", same("none")],
        ["Cost per piece", "-1", same("none")],
        // the piece column beside another cost: the other one is saved, as on master
        ["Cost per piece,Cost per box", "3.92,47", same(3.9167)],
        ["Piece Cost,Case Cost", "3.92,47", same(3.9167)],
        ["Cost (per piece),Cost per box", "3.92,47", same(3.9167)],
        ["Cost per piece,Cost per box", "47,47", same(3.9167)],
        ["Cost per piece,Cost per box", "0,47", same(3.9167)],
        ["Cost per piece,Cost per box", "n/a,47", same(3.9167)],
        ["Cost per piece,Cost per box", ",47", same(3.9167)],
        ["Cost per piece,Cost per box", "3.92,0", same(0)],
        ["Purchase Rate,Cost per piece", "3.50,3.92", same(3.5)],
        ["Cost per piece,Purchase Rate", "3.92,3.50", same(3.5)],
        ["Cost,Piece Cost", "3.50,47", same(3.5)],
        ["Cost,Piece Cost", "3.50,0", same(3.5)],
        ["Cost,Piece Cost", "3.50,-1", same(3.5)],
        ["Cost,Piece Cost", "0,3.92", same(0)],
        ["Cost,Piece Cost", "n/a,3.92", same("skipped")],
        ["Cost,Cost per box,Cost per piece", "3.9167,47,3", same(3.9167)],
        // the piece column beside an empty one
        ["Cost per box,Cost per piece", ",3.92", ["none", 3.92]],
        ["Cost per box,Cost per piece", ",47", same("none")],
        ["Cost per box,Cost per piece", ",0.00", same("none")],
        ["Cost,Piece Cost", ",3.92", ["none", 3.92]],
        ["Cost,Piece Cost", ",0", same("none")],
        ["Cost,Cost per box,Cost per piece", ",,0", same("none")],
      ];
      it.each(FILES)("%s = %s: [master, here] saves %j", async (headers, cells, [, saved]) => {
        // the Rate moves too, so a cost that is not read still leaves a row to write
        const csv = `Name,Rate,Units Per Box,${headers}\nacme-cola,50,12,${cells}\n`;
        const read = (action: string, dto?: { standardCost?: number }) =>
          action === "skip" ? "skipped" : (dto?.standardCost ?? "none");
        // the answer is about a filled Cost column; no other result may depend on it
        const cost = headers.split(",").findIndex((h) => h === "Cost" || h === "Purchase Rate");
        const asked = cost >= 0 && cells.split(",")[cost] !== "";
        const answers = asked ? [undefined] : ([undefined, "box", "piece"] as const);
        const products = [[], stored({ standardCost: "4.0000" })];
        const seen: unknown[] = [];
        for (const [product, answer] of products.flatMap((x) =>
          answers.map((a) => [x, a] as const),
        )) {
          stubProductCatalog(prisma, product as never);
          productsService.create.mockClear();
          productsService.update.mockClear();
          const plan = await preview(csv, answer);
          const row = plan.rows[0];
          if (!asked) expect(plan).not.toHaveProperty("costQuestion");
          seen.push(read(row.action, { standardCost: costOf(row) }));
          const done = (await apply(csv, answer)).rows[0];
          const [created] = productsService.create.mock.calls;
          const [updated] = productsService.update.mock.calls;
          const dto = done.action === "create" ? created?.[0] : updated?.[1];
          seen.push(read(done.action, dto));
          if (done.action !== "skip") {
            expect(dto).toMatchObject({ pricePerUnit: 50 });
            expect(dto).not.toHaveProperty("pieceCost");
          }
        }
        expect(new Set(seen)).toEqual(new Set([saved]));
        expect(seen).toHaveLength(4 * answers.length);
      });

      const HIGH = (cost: number) =>
        `The cost of one piece, ${cost}, was not saved: one piece sells for less (a box of 12 sells for 48.00). If ${cost} is the cost of a box, put it in Cost per box. If one piece really costs ${cost}, put it in Cost and answer "For one piece", or use Set cost on the product.`;

      it.each([
        // [answer, saved for Cost 47 beside Cost per piece 3.92, saved for Cost per piece 1.10 alone]
        [undefined, 47, 1.1],
        ["piece", 47, 1.1],
        ["box", 3.9167, 1.1],
      ] as const)("answer %s covers the Cost column only", async (answer, cost, piece) => {
        const file =
          "Name,Rate,Units Per Box,Cost,Cost per piece\nacme-a,48,12,47,3.92\nacme-b,30,24,,1.10\n";
        stubProductCatalog(prisma, []);
        expect((await preview(file, answer)).rows.map(costOf)).toEqual([cost, piece]);
        await apply(file, answer);
        const costs = productsService.create.mock.calls.map(([dto]) => dto.standardCost);
        expect(costs).toEqual([cost, piece]);
      });

      it.each([undefined, "piece", "box"] as const)(
        "a file from the new template, answer %s: 3.92 is saved, 47 is not, and nothing is asked",
        async (answer) => {
          const file =
            "Name,Rate,Units Per Box,Cost (per piece),Cost per box\nacme-a,48,12,47,\nacme-b,48,12,3.92,\n";
          stubProductCatalog(prisma, []);
          expect(await preview(file, answer)).not.toHaveProperty("costQuestion");
          const out = await apply(file, answer);
          expect(out).toMatchObject({ created: 2, skipped: 0 });
          expect(out.warnings).toEqual([`Row 1 (acme-a): ${HIGH(47)}`]);
          const costs = productsService.create.mock.calls.map(([dto]) => dto.standardCost);
          expect(costs).toEqual([undefined, 3.92]);
        },
      );

      it("a figure too high for a piece on a stored product: the product stays as it is, and the row says why", async () => {
        stubProductCatalog(prisma, stored({ standardCost: "4.0000" }));
        const kept = await apply("Name,Cost per piece\nacme-cola,47\n");
        expect(kept).toMatchObject({ unchanged: 1, skipped: 0 });
        expect(kept.warnings).toEqual([`Row 1 (acme-cola): ${HIGH(47)}`]);
        expect(productsService.update).not.toHaveBeenCalled();
      });

      it.each([
        ["no pack, 47", { unitsPerBox: null }, 47, 4],
        ["a pack of 1, 47", { unitsPerBox: 1 }, 47, 4],
        ["a price of 0, 47", { pricePerUnit: 0 }, 47, 4],
        ["box of 2 at 10.00, 4.00", { unitsPerBox: 2, pricePerUnit: 10 }, 4, 2],
        ["box of 2 at 10.00, 3.75", { unitsPerBox: 2, pricePerUnit: 10 }, 3.75, 7.5],
        ["box of 2 at 48.00, 16.50", { unitsPerBox: 2 }, 16.5, 33],
      ])(
        "%s: a cost of one piece far from the stored one isn't saved, and the row says why; a near one is",
        async (_w, own, cost, was) => {
          stubProductCatalog(prisma, stored({ standardCost: was, ...own }));
          const kept = await apply(`Name,Cost per piece\nacme-cola,${cost}\n`);
          expect(kept).toMatchObject({ unchanged: 1, skipped: 0 });
          expect(kept.warnings).toEqual([
            `Row 1 (acme-cola): The cost of one piece, ${cost}, was not saved: it is far from the stored cost, ${was.toFixed(2)}. If one piece really costs ${cost}, put it in Cost, or use Set cost on the product.`,
          ]);
          expect(productsService.update).not.toHaveBeenCalled();
          if (was > 4) return; // above the price of one piece: the other note
          await apply(`Name,Cost per piece\nacme-cola,${was + 0.25}\n`);
          expect(productsService.update.mock.calls[0][1].standardCost).toBe(was + 0.25);
        },
      );

      it("a cost that ends right on master ends right here: every pack, price, stored cost and answer", async () => {
        const RIGHT = [4, 6]; // real piece costs; 47 is the box, 4700 and 0.01 are nonsense
        const wrong: unknown[] = [];
        let read = 0;
        for (const pack of ["", 1, 2, 3, 6, 12])
          for (const rate of [50, 0])
            for (const was of [null, "4.0000"])
              for (const column of ["Cost", "Cost (per piece)"])
                for (const cost of [...RIGHT, 47, 4700, 0.01])
                  for (const answer of [undefined, "box", "piece"] as const) {
                    // master writes the Cost cell as it stands and doesn't read the piece column
                    const master = column === "Cost" ? cost : Number(was);
                    if (!RIGHT.includes(master)) continue;
                    const own = { unitsPerBox: pack || null, pricePerUnit: rate };
                    const product = stored({ ...own, standardCost: was, averageCost: was });
                    stubProductCatalog(prisma, was ? product : []);
                    const csv = `Name,Rate,Units Per Box,${column}\nacme-cola,${rate},${pack},${cost}\n`;
                    const row = (await preview(csv, answer)).rows[0];
                    const here = row.action === "skip" ? "skipped" : (costOf(row) ?? Number(was));
                    read++;
                    if (!RIGHT.includes(here))
                      wrong.push({ pack, rate, was, column, cost, answer, here });
                  }
        expect(read).toBe(324);
        expect(wrong).toEqual([]);
      });

      it("says so when its figure is left out, and only then", async () => {
        stubProductCatalog(prisma, []);
        const said = async (headers: string, cells: string) =>
          (await preview(`Name,Rate,${headers}\nacme-cola,48,${cells}\n`)).warnings;
        expect(await said("Purchase Rate,Cost per piece", "3.50,3.92")).toEqual([
          "Row 1 (acme-cola): The cost of one piece, 3.92, was not used: another cost column on this row gives 3.5. If 3.92 is right, clear the other cost on this row and import again.",
        ]);
        expect(await said("Cost per piece", "n/a")).toEqual([
          "Row 1 (acme-cola): The cost of one piece was not read: it is not a plain amount. Put an amount such as 3.92 in the file and import again, or leave the cell empty.",
        ]);
        expect(await said("Units Per Box,Cost per piece,Cost per box", "12,3.92,47")).toEqual([]);
        expect(await said("Purchase Rate,Cost per piece", "3.50,n/a")).toEqual([]);
      });
    });

    it.each([
      ["price 0", `${HEAD}acme-a,0,12,47\n`],
      ["the cost is exactly the price of one piece", `${HEAD}acme-a,48,12,4\n`],
      ["no pack", `${HEAD}acme-a,48,,47\n`],
      ["a pack of 1", `${HEAD}acme-a,40,1,47\n`],
      ["no Cost", `${HEAD}acme-a,48,12,\n`],
      ["Cost per box filled in", "Name,Rate,Units Per Box,Cost per box\nacme-a,40,12,47\n"],
    ])("does not ask: %s", async (_why, csv) => {
      stubProductCatalog(prisma, []);
      expect(await preview(csv)).not.toHaveProperty("costQuestion");
    });

    it("a row that is left out anyway is not counted (its pack differs from the stored one)", async () => {
      stubProductCatalog(prisma, stored({ unitsPerBox: 10 }));
      const out = await preview(BOX);
      expect(out.rows[0].action).toBe("skip");
      expect(out).not.toHaveProperty("costQuestion");
    });

    it("a variant with no pack of its own is judged and divided by the family's", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.findFirst.mockResolvedValue({ id: "fam-1", unitsPerBox: 12 });
      const target = { key: "acme-soda", name: "Acme Soda", id: "fam-1", state: "existing" };
      familyImport.planRows.mockResolvedValue({
        decisions: new Map([[0, { existing: null, target, label: "Cola", info: {} }]]),
        newFamilies: new Map(),
        created: new Map(),
      });
      const csv = "Name,Family,Variant Name,Rate,Cost\nacme-cola,Acme Soda,Cola,48,47\n";
      const out = await preview(csv, "box");
      expect(costOf(out.rows[0])).toBe(3.9167);
      expect(out.costQuestion).toMatchObject({
        boxed: 1,
        example: { cost: 47, pack: 12, price: 48 },
      });
    });
  });
});
