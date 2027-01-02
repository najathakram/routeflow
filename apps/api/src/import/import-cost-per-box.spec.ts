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
  it("reads the rows chosen as a box cost; nothing sent is nothing", () => {
    expect(parseCostRows("2,13")).toEqual([2, 13]);
    expect(parseCostRows(undefined)).toBeUndefined();
    expect(parseCostRows("")).toBeUndefined();
  });

  it.each(["box", "2,", ",2", "2;3", "-1", '{"2":"box"}'])("refuses %s", (raw) => {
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
      recordLinks: jest.fn().mockResolvedValue(undefined),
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
            regroups: true,
            names: { name: "Acme Soda - Cola", variantName: "Cola", nameIsWhole: true },
            shown: "Acme Soda - Cola",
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
      "A box cost of 0.84 is saved as 0.0008 per piece, which shows as 0.80 per box. If that box figure is wrong, correct it or Units Per Box in the file and import again.",
    ]);
    expect(out.rows[1].warnings).toBeUndefined();
  });

  /**
   * W-3297: a Cost that is too high for one piece is listed in the preview, and Box on its row divides it, the same in
   * the preview and in the import. RouteFlow never turns a Cost nobody chose: without a choice the import does what it
   * always did.
   */
  describe("products import: Box or Piece on a row whose Cost looks like a box cost (W-3297)", () => {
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
    const preview = (csv: string, costRows?: number[]): Promise<any> =>
      service.importProducts(Buffer.from(csv), "user-1", { dryRun: true, costRows });
    const apply = (csv: string, costRows?: number[]): Promise<any> =>
      service.importProducts(Buffer.from(csv), "user-1", { costRows });
    const costOf = (row: any) => row.changes?.standardCost?.to;
    const saved = () => [
      ...productsService.update.mock.calls.map(([, d]) => d.standardCost),
      ...productsService.create.mock.calls.map(([d]) => d.standardCost),
    ];

    const HEAD = "Name,Rate,Units Per Box,Cost\n";
    // both look like box costs, and only the first one is: acme-cheap really costs 3.50 a piece and sells below cost
    const TWO = `${HEAD}acme-grape,48,12,47\nacme-cheap,40,12,3.50\nacme-fine,48,12,3.92\n`;

    it("lists the rows that are too high for one piece, beside the import's own warnings", async () => {
      stubProductCatalog(prisma, []);
      const out = await preview(TWO);
      expect(out.costRows).toEqual([
        { row: 1, name: "acme-grape", per: "piece", piece: 47, box: 564 },
        { row: 2, name: "acme-cheap", per: "piece", piece: 3.5, box: 42 },
      ]);
      expect(out.warnings[0]).toContain("2 products have a cost above the price per piece.");
      await apply(TWO);
      expect(saved()).toEqual([47, 3.5, 3.92]);
    });

    it("Box on one row turns that one only, in the preview and in the import", async () => {
      stubProductCatalog(prisma, []);
      const out = await preview(TWO, [1]);
      expect(out.rows.map(costOf)).toEqual([3.9167, 3.5, 3.92]);
      expect(out.costRows).toEqual([
        { row: 1, name: "acme-grape", per: "box", piece: 3.9167, box: 47 },
        { row: 2, name: "acme-cheap", per: "piece", piece: 3.5, box: 42 },
      ]);
      expect(out.warnings[0]).toContain("1 product has a cost above the price per piece.");
      await apply(TWO, [1]);
      expect(saved()).toEqual([3.9167, 3.5, 3.92]);
    });

    it("a choice for a row with no pack changes nothing", async () => {
      stubProductCatalog(prisma, []);
      await apply(`${HEAD}acme-a,48,,5\nacme-b,4,1,5\n`, [1, 2, 99]);
      expect(saved()).toEqual([5, 5]);
    });

    it("a box cost above the price of the box is still named", async () => {
      stubProductCatalog(prisma, stored({ standardCost: "3.9000" }));
      expect((await preview("Name,Rate,Cost\nacme-cola,48,50\n", [1])).warnings).toContain(
        "Row 1 (acme-cola): A box cost of 50 is above the Rate 48.00. Check both figures in the file, then import again.",
      );
    });

    it("read from the Cost column, no line names a Cost per box column the file doesn't have", async () => {
      stubProductCatalog(prisma, []);
      const { warnings } = await preview(`${HEAD}acme-a,1.2,480,1\nacme-b,48,12,50\n`, [1, 2]);
      expect(warnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining("A box cost of 1 is saved as 0.0021 per piece"),
          expect.stringContaining("A box cost of 50 is above the Rate 48.00."),
        ]),
      );
      expect(warnings.join()).not.toContain("Cost per box");
    });

    // the file's Rate and Cost, the pack, the stored cost and box price
    it.each([
      ["divided once by mistake, sold far below cost", 10, 7.5, 4, "1.8750", 10],
      ["divided once by mistake, Rate and price per piece", 4, 2, 12, "0.1667", 4],
      ["divided once by mistake, 3.50 at 4.00", 4, 3.5, 12, "0.2917", 4],
      ["the box cost, stored and repeated", 48, 47, 12, "47.0000", 48],
      ["right", 48, 47, 12, "3.9167", 48],
    ])(
      "stored cost %s: no choice saves the Cost as written; Box saves the figure it shows",
      async (_w, rate, cost, unitsPerBox, standardCost, pricePerUnit) => {
        stubProductCatalog(prisma, stored({ standardCost, pricePerUnit, unitsPerBox }));
        const csv = `Name,Rate,Cost\nacme-cola,${rate},${cost}\n`;
        const ends = async (costRows?: number[]) => {
          productsService.update.mockClear();
          const [row] = (await preview(csv, costRows)).costRows;
          await apply(csv, costRows);
          expect(saved()[0] ?? Number(standardCost)).toBe(row.piece);
          return row;
        };
        expect(await ends()).toMatchObject({ per: "piece", piece: cost });
        const box = await ends([1]);
        expect(box).toMatchObject({ per: "box", box: cost });
        expect(box.piece).toBeCloseTo(cost / unitsPerBox, 4);
      },
    );

    describe("the costs moved to Cost per box and the old column left empty, as the line above the list says", () => {
      const HEADERS = "Name,Rate,Units Per Box,Purchase Rate,Cost per box";
      const LINES =
        "acme-new,48,12,,47\nacme-had,48,12,,47\nacme-box,48,12,,47\nacme-off,48,12,,47\n";
      const ids = (costs: Record<string, string>) =>
        stubProductCatalog(
          prisma,
          Object.entries(costs).map(([name, standardCost]) =>
            stored({ id: name, name, standardCost }),
          ) as never,
        );

      it("new, stored, a stored box cost and one divided twice: all right, nothing to choose", async () => {
        ids({ "acme-had": "3.5000", "acme-box": "47.0000", "acme-off": "0.3264" });
        const out = await apply(`${HEADERS}\n${LINES}`);
        expect(saved()).toEqual([3.9167, 3.9167, 3.9167, 3.9167]);
        expect(out).toMatchObject({ created: 1, updated: 3, skipped: 0, warnings: [] });
        expect(out).not.toHaveProperty("costRows");
      });

      it("the same file again changes nothing", async () => {
        const right = "3.9167";
        ids({ "acme-new": right, "acme-had": right, "acme-box": right, "acme-off": right });
        expect(await apply(`${HEADERS}\n${LINES}`)).toMatchObject({ unchanged: 4, skipped: 0 });
      });

      it("no Units Per Box: the row is left out and says why", async () => {
        stubProductCatalog(prisma, []);
        const out = await preview(`${HEADERS}\nacme-new,48,,,47\n`);
        expect(out.skippedRows).toMatchObject([{ row: 1, reason: NO_PACK }]);
      });
    });

    // the costs of master 5ad6949e10: of two columns with one name the last cell counts, and an empty one saves nothing
    it.each([
      ["no pack", "5,,3.10,,", undefined],
      ["not a number", "5,12,abc,,", undefined],
      ["it doesn't match Cost", "50,12,50,,3.92", 3.92],
      ["both filled", "50,12,40,47,", 3.9167],
    ])("Cost per box twice, %s: every row is saved as on master", async (_w, cells, cost) => {
      const csv = `Name,Rate,Units Per Box,Cost per box,Cost per box,Cost\nacme-cola,${cells}\n`;
      const unitsPerBox = Number(cells.split(",")[1]) || null;
      for (const products of [[], stored({ unitsPerBox, standardCost: "4.0000" })]) {
        stubProductCatalog(prisma, products as never);
        productsService.create.mockClear();
        productsService.update.mockClear();
        expect(costOf((await preview(csv)).rows[0])).toBe(cost);
        expect(await apply(csv)).toMatchObject({ skipped: 0, warnings: [] });
        expect(saved()).toEqual([cost]);
      }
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
      expect(costOf(before.rows[0])).toBe(36.25); // what an import with no choice still writes
      expect(before.costRows).toHaveLength(1);
      const out = await apply(csv, [1]);
      expect(out.unchanged).toBe(1);
      expect(productsService.update).not.toHaveBeenCalled();
    });

    it("a right piece cost on a product whose stored average is a box cost is not listed", async () => {
      stubProductCatalog(
        prisma,
        stored({ unitsPerBox: 5, pricePerUnit: 50, averageCost: "37.5000" }),
      );
      expect(await preview("Name,Cost\nacme-cola,7.5\n")).not.toHaveProperty("costRows");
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
        // Box on the row is about a filled Cost column; no other result may depend on it
        const cost = headers.split(",").findIndex((h) => h === "Cost" || h === "Purchase Rate");
        const listed = cost >= 0 && cells.split(",")[cost] !== "";
        const answers = listed ? [undefined] : [undefined, [1]];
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
          if (!listed) expect(plan).not.toHaveProperty("costRows");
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
        `The cost of one piece, ${cost}, was not saved: one piece sells for less (a box of 12 sells for 48.00). If ${cost} is the cost of a box, put it in Cost per box. If one piece really costs ${cost}, put it in Cost, or use Set cost on the product.`;

      it("a file from the new template: 3.92 is saved, 47 is not, and nothing is listed", async () => {
        const file =
          "Name,Rate,Units Per Box,Cost (per piece),Cost per box\nacme-a,48,12,47,\nacme-b,48,12,3.92,\n";
        stubProductCatalog(prisma, []);
        expect(await preview(file, [1, 2])).not.toHaveProperty("costRows");
        const out = await apply(file, [1, 2]);
        expect(out).toMatchObject({ created: 2, skipped: 0 });
        expect(out.warnings).toEqual([`Row 1 (acme-a): ${HIGH(47)}`]);
        expect(saved()).toEqual([undefined, 3.92]);
      });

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

      it("a cost that ends right on master ends right here: every pack, price and stored cost", async () => {
        const RIGHT = [4, 6]; // real piece costs; 47 is the box, 4700 and 0.01 are nonsense
        const wrong: unknown[] = [];
        let read = 0;
        for (const pack of ["", 1, 2, 3, 6, 12])
          for (const rate of [50, 0])
            for (const was of [null, "4.0000"])
              for (const column of ["Cost", "Cost (per piece)"])
                for (const cost of [...RIGHT, 47, 4700, 0.01]) {
                  // master writes the Cost cell as it stands and doesn't read the piece column
                  const master = column === "Cost" ? cost : Number(was);
                  if (!RIGHT.includes(master)) continue;
                  const own = { unitsPerBox: pack || null, pricePerUnit: rate };
                  const product = stored({ ...own, standardCost: was, averageCost: was });
                  stubProductCatalog(prisma, was ? product : []);
                  const csv = `Name,Rate,Units Per Box,${column}\nacme-cola,${rate},${pack},${cost}\n`;
                  const row = (await preview(csv)).rows[0];
                  const here = row.action === "skip" ? "skipped" : (costOf(row) ?? Number(was));
                  read++;
                  if (!RIGHT.includes(here)) wrong.push({ pack, rate, was, column, cost, here });
                }
        expect(read).toBe(108);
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
    ])("does not list: %s", async (_why, csv) => {
      stubProductCatalog(prisma, []);
      expect(await preview(csv)).not.toHaveProperty("costRows");
    });

    it("a row that is left out anyway is not listed (its pack differs from the stored one)", async () => {
      stubProductCatalog(prisma, stored({ unitsPerBox: 10 }));
      const out = await preview(`${HEAD}acme-cola,48,12,47\n`);
      expect(out.rows[0].action).toBe("skip");
      expect(out).not.toHaveProperty("costRows");
    });

    it("a variant with no pack of its own is judged and divided by the family's", async () => {
      prisma.product.findMany.mockResolvedValue([]);
      prisma.product.findFirst.mockResolvedValue({ id: "fam-1", unitsPerBox: 12 });
      const target = { key: "acme-soda", name: "Acme Soda", id: "fam-1", state: "existing" };
      familyImport.planRows.mockResolvedValue({
        decisions: new Map([
          [
            0,
            {
              existing: null,
              target,
              label: "Cola",
              regroups: true,
              names: { name: "Acme Soda - Cola" },
              info: {},
            },
          ],
        ]),
        newFamilies: new Map(),
        created: new Map(),
      });
      const csv = "Name,Family,Variant Name,Rate,Cost\nacme-cola,Acme Soda,Cola,48,47\n";
      expect(costOf((await preview(csv)).rows[0])).toBe(47);
      const out = await preview(csv, [1]);
      expect(costOf(out.rows[0])).toBe(3.9167);
      expect(out.costRows).toMatchObject([{ per: "box", piece: 3.9167, box: 47 }]);
    });
  });
});
