/**
 * W-3478 on a real Postgres: what a scanned bill owes when the scan read a tax, and one refused bill that doesn't stop
 * the others. The real VendorBillsService, InventoryService and DuplicateMatchService post rows stored as the scan
 * stores them; only the AI reader is left out.
 */
import { ConflictException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { BatchImportService } from "./batch-import.service";
import { DuplicateMatchService } from "./duplicate-match.service";
import { ProductAliasService } from "./product-alias.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { IdempotencyService } from "../common/idempotency.service";
import { InventoryService } from "../inventory/inventory.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { PrismaService } from "../prisma/prisma.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { lineFingerprint } from "../vendor-bills/invoice-scan.fingerprint";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

type Read = {
  /** [qty, price] of each line the scan read. */
  lines: [number, number][];
  tax?: number;
  subtotal?: number;
  total?: number;
};

const left = (amount: string) => `Tax ${amount} was read but not added`;

/** 79 lines of 1.26 and a last one of `last`. */
const eighty = (last: number): [number, number][] =>
  Array.from({ length: 80 }, (_, i) => [1, i < 79 ? 1.26 : last]);

/** `master` is what the same row owed before W-3478. */
const TABLE: [string, Read, { master: number; owed: number; tax?: number; note?: string }][] = [
  [
    "tax on top of the lines",
    { lines: [[10, 10]], tax: 8, total: 108 },
    { master: 100, owed: 108, tax: 8 },
  ],
  [
    "the lines already hold the tax",
    { lines: [[10, 10.8]], tax: 8, total: 108 },
    { master: 108, owed: 108 },
  ],
  [
    "tax and freight on top",
    { lines: [[10, 10]], tax: 8, total: 113 },
    { master: 100, owed: 108, tax: 8 },
  ],
  [
    "one line 0.05 above the paper: rounding",
    { lines: [[1, 100.05]], tax: 8, total: 108 },
    { master: 100.05, owed: 108.05, tax: 8 },
  ],
  [
    "one line 0.06 above the paper: more than rounding",
    { lines: [[1, 100.06]], tax: 8, total: 108 },
    { master: 100.06, owed: 100.06, note: left("8.00") },
  ],
  [
    "one line 0.80 above the paper",
    { lines: [[144, 0.7]], tax: 8, total: 108 },
    { master: 100.8, owed: 100.8, note: left("8.00") },
  ],
  [
    "80 lines 0.80 above the paper: one cent a line",
    { lines: eighty(1.26), tax: 8, total: 108 },
    { master: 100.8, owed: 108.8, tax: 8 },
  ],
  [
    "80 lines 0.81 above the paper",
    { lines: eighty(1.27), tax: 8, total: 108 },
    { master: 100.81, owed: 100.81, note: left("8.00") },
  ],
  [
    "a tax read a little too high",
    { lines: [[10, 10]], tax: 15, total: 108 },
    { master: 100, owed: 100, note: left("15.00") },
  ],
  [
    "no total, subtotal = lines",
    { lines: [[10, 10]], tax: 8, subtotal: 100 },
    { master: 100, owed: 108, tax: 8 },
  ],
  [
    "no total, lines that hold the tax, subtotal below them",
    { lines: [[10, 10.8]], tax: 8, subtotal: 100 },
    { master: 108, owed: 108, note: left("8.00") },
  ],
  [
    "no total, no subtotal",
    { lines: [[10, 10]], tax: 8 },
    { master: 100, owed: 100, note: left("8.00") },
  ],
  [
    "misread tax 200, total 108",
    { lines: [[10, 10]], tax: 200, total: 108 },
    { master: 100, owed: 100, note: left("200.00") },
  ],
  [
    "misread tax 200, no total, subtotal = lines",
    { lines: [[10, 10]], tax: 200, subtotal: 100 },
    { master: 100, owed: 100, note: left("200.00") },
  ],
  [
    "a tax above the total",
    { lines: [[1, 5]], tax: 60, total: 50 },
    { master: 5, owed: 5, note: left("60.00") },
  ],
  [
    "a discount of 10 the scan can't read",
    { lines: [[10, 10]], tax: 7.2, total: 97.2 },
    { master: 100, owed: 100, note: left("7.20") },
  ],
  [
    "a tie: the tax read as double",
    { lines: [[10, 10]], tax: 8, total: 104 },
    { master: 100, owed: 100, note: left("8.00") },
  ],
  ["no lines", { lines: [], tax: 8, total: 108 }, { master: 108, owed: 108 }],
  [
    "no lines, no total",
    { lines: [], tax: 8, subtotal: 100 },
    { master: 0, owed: 0, note: left("8.00") },
  ],
  ["no tax read", { lines: [[10, 10]], total: 108 }, { master: 100, owed: 100 }],
];

describeDb("W-3478 scanned bills: the tax, and one refused bill", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let bills: VendorBillsService;
  let batches: BatchImportService;
  const tenantIds: string[] = [];
  let n = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    const module = await Test.createTestingModule({
      providers: [
        VendorBillsService,
        InventoryService,
        DuplicateMatchService,
        BatchImportService,
        IdempotencyService,
        { provide: PrismaService, useValue: prisma },
        { provide: TenantContextService, useValue: tenantCtx },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: PlatformConfigService, useValue: {} },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: StorageService, useValue: {} },
        { provide: ProductAliasService, useValue: {} },
      ],
    }).compile();
    bills = module.get(VendorBillsService);
    batches = module.get(BatchImportService);
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      const where = { where: { tenantId } };
      await prisma.importQueueItem.deleteMany(where);
      await prisma.importBatch.deleteMany(where);
      await prisma.invoiceScan.deleteMany(where);
      await prisma.vendorBillItem.deleteMany({ where: { vendorBill: { tenantId } } });
      await prisma.vendorBill.deleteMany(where);
      await prisma.stockLot.deleteMany(where);
      await prisma.stockMovement.deleteMany(where);
      await prisma.tobaccoReport.deleteMany(where);
      await prisma.product.deleteMany(where);
      await prisma.supplier.deleteMany(where);
      await prisma.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await prisma?.$disconnect();
  });

  async function world() {
    const slug = assertTestTenant(
      `qa-w3478-${randomUUID().slice(0, 8)}`,
      "batch-bill-tax.w3478.db.spec.ts",
    );
    const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(tenantId);
    const supplier = await prisma.supplier.create({ data: { tenantId, name: "Acme Foods" } });
    const product = (name: string, isTobacco = false) =>
      prisma.product.create({
        data: { tenantId, name, unit: "ea", pricePerUnit: 40, isTobacco, costingMethod: "AVCO" },
      });
    const goods = await product("Acme Cola");
    const batch = await prisma.importBatch.create({ data: { tenantId, kind: "BATCH_BILLS" } });
    const run = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
    return {
      tenantId,
      supplierId: supplier.id,
      goods,
      product,
      /** A Clean row, as the scan stores it. */
      row: (read: Read, extra: { productId?: string; supplierId?: null; date?: string } = {}) => {
        const { lines, total, ...printed } = read;
        const items = lines.map(([qty, unitCost]) => ({
          extractedName: "Acme Cola",
          matchedProductId: extra.productId ?? goods.id,
          confidence: "high",
          qty,
          unitCost,
        }));
        return prisma.importQueueItem.create({
          data: {
            tenantId,
            batchId: batch.id,
            status: "CLEAN",
            supplierMatchId: extra.supplierId === null ? null : supplier.id,
            invoiceNumber: `A-${++n}`,
            total: total ?? 0,
            extractedPayload: {
              ...printed,
              total: total ?? null,
              invoiceDate: extra.date ?? "2026-03-10",
              items,
            },
          },
        });
      },
      post: (into = batch.id) => run(() => batches.postBatch(into)),
      newBatch: async () =>
        (await prisma.importBatch.create({ data: { tenantId, kind: "BATCH_BILLS" } })).id,
      /** A paper of 100 and 8 of tax through the real scan check; `printed` is what this reading differs in. */
      scan: async (into: string, printed: Record<string, unknown>) => {
        const read = {
          ...{ supplier: "Acme Foods", invoiceDate: "2026-03-10", tax: 8, total: 108 },
          items: [{ extractedName: "Acme Cola", confidence: "high", qty: 10, unitCost: 10 }],
          ...printed,
        };
        const items = read.items.map((line) => ({ ...line, matchedProductId: goods.id }));
        jest.spyOn(bills, "scanInvoice").mockResolvedValueOnce({ ...read, items } as never);
        return run(() =>
          batches.scanAndRecord(into, [{ buffer: Buffer.from(""), mimeType: "image/jpeg" }]),
        );
      },
      held: async (into: string) =>
        (await run(() => batches.getBatch(into))).items.map((i) => [i.status, i.canDismiss]),
      run,
      rows: () =>
        prisma.importQueueItem.findMany({
          where: { tenantId },
          orderBy: { invoiceNumber: "asc" },
        }),
      bills: () => prisma.vendorBill.findMany({ where: { tenantId } }),
      lots: () => prisma.stockLot.findMany({ where: { tenantId } }),
    };
  }
  const hundred: Read = { lines: [[10, 10]], total: 100 };

  it.each(TABLE)(
    "%s",
    async (_name, read, want) => {
      const w = await world();
      await w.row(read);
      await w.post();
      const [bill] = await w.bills();
      const [row] = await w.rows();
      expect({
        owed: Number(bill.totalOwed),
        tax: bill.taxAmount && Number(bill.taxAmount),
        status: row.status,
        note: row.errorMessage,
      }).toEqual({
        owed: want.owed,
        tax: want.tax ?? null,
        status: "POSTED",
        note: want.note ?? null,
      });
      // The tax is owed, never part of what the goods cost.
      expect((await w.lots()).map((l) => Number(l.unitCost)).sort()).toEqual(
        read.lines.map(([, price]) => price).sort(),
      );
      // Never further from the printed total than master.
      if (read.total)
        expect(Math.abs(read.total - want.owed)).toBeLessThanOrEqual(
          Math.abs(read.total - want.master),
        );
    },
    30_000,
  );

  it.each(["when it is made", "when its goods come in"])(
    "the middle bill is refused %s: the others post, it keeps its reason, and posts later",
    async (when) => {
      const w = await world();
      const late = when !== "when it is made";
      const cigars = await w.product("Acme Cigars", true);
      // This month's tobacco report is filed already, so these goods can't come in now.
      const now = new Date();
      const report = await prisma.tobaccoReport.create({
        data: {
          tenantId: w.tenantId,
          ...{ periodYear: now.getUTCFullYear(), periodMonth: now.getUTCMonth() + 1, rows: [] },
          periodStart: new Date(Number(now) - 40 * 86_400_000),
          periodEnd: new Date(Number(now) + 40 * 86_400_000),
        },
      });
      await w.row(hundred);
      const refused = await w.row(
        hundred,
        late
          ? { productId: cigars.id, date: now.toISOString().slice(0, 10) }
          : { productId: randomUUID() },
      );
      await w.row(hundred);

      // Pressed twice at once.
      const [first] = await Promise.all([w.post(), w.post()]);
      expect(first).toHaveProperty("failed");
      const find = () => prisma.importQueueItem.findUniqueOrThrow({ where: { id: refused.id } });
      const kept = await find();
      expect(kept.status).toBe("CLEAN");
      expect(kept.errorMessage).toMatch(late ? /filed/i : /^Product not found$/);
      expect((await w.rows()).filter((r) => r.status === "POSTED")).toHaveLength(2);
      expect(await w.bills()).toHaveLength(late ? 3 : 2);
      expect(await w.lots()).toHaveLength(2);

      if (late) await prisma.tobaccoReport.delete({ where: { id: report.id } });
      else
        await prisma.importQueueItem.update({
          where: { id: refused.id },
          data: {
            extractedPayload: {
              ...(kept.extractedPayload as object),
              items: [{ matchedProductId: w.goods.id, confidence: "high", qty: 10, unitCost: 10 }],
            },
          },
        });
      await Promise.all([w.post(), w.post()]);
      await w.post();
      const done = await find();
      expect(done).toMatchObject({ status: "POSTED", errorMessage: null });
      if (late) expect(done.vendorBillId).toBe(kept.vendorBillId);
      expect(await w.bills()).toHaveLength(3);
      expect(await w.lots()).toHaveLength(3);
    },
    30_000,
  );

  it("counts: two posted, one not; a fault that is no refusal is not shown in its own words", async () => {
    const w = await world();
    for (let i = 0; i < 3; i++) await w.row(hundred);
    const real = bills.receive.bind(bills);
    let calls = 0;
    jest.spyOn(bills, "receive").mockImplementation(async (...args: any[]) => {
      if (++calls === 2) throw new Error('column "secret" does not exist');
      return (real as any)(...args);
    });
    await expect(w.post()).resolves.toMatchObject({ posted: 2, adopted: 0, failed: 1 });
    const kept = (await w.rows()).filter((r) => r.status === "CLEAN");
    expect(kept.map((r) => r.errorMessage)).toEqual([
      "This bill couldn't be posted. Post it again.",
    ]);
  });

  it("every bill refused: the answer is the refusal, as on master, and each row has its reason", async () => {
    const w = await world();
    for (let i = 0; i < 2; i++) await w.row(hundred, { productId: randomUUID() });
    await expect(w.post()).rejects.toThrow("Product not found");
    expect((await w.rows()).map((r) => [r.status, r.errorMessage])).toEqual([
      ["CLEAN", "Product not found"],
      ["CLEAN", "Product not found"],
    ]);
  });

  const taxed: Read = { lines: [[10, 10]], tax: 8, total: 108 };
  const OWN: [string, Read, number | null, string | null][] = [
    ["made without the tax", taxed, null, left("8.00")],
    [
      "made without the tax, no total printed",
      { lines: [[10, 10]], tax: 8, subtotal: 100 },
      null,
      left("8.00"),
    ],
    ["made with the tax", taxed, 8, null],
    ["its lines hold the tax", { lines: [[10, 10.8]], tax: 8, total: 108 }, null, null],
  ];
  describe.each([
    ["the row knows its bill", true],
    ["only the key of its post knows its bill", false],
  ])("a row whose own bill is there already, its goods not in; %s", (_way, linked) => {
    it.each(OWN)("%s", async (_name, read, taxAmount, note) => {
      const w = await world();
      const row = await w.row(read);
      const [[qty, unitCost]] = read.lines;
      const bill = (await w.run(() =>
        bills.create(
          {
            ...{ requireSupplier: false, supplierId: w.supplierId },
            supplierInvoiceNumber: row.invoiceNumber,
            billDate: new Date("2026-03-10"),
            ...(taxAmount ? { taxAmount } : {}),
            items: [{ name: "Acme Cola", productId: w.goods.id, qty, unitCost }],
          },
          undefined,
          `batch-item:${row.id}:`,
        ),
      )) as { id: string; totalOwed: unknown };
      if (linked)
        await prisma.importQueueItem.update({
          where: { id: row.id },
          data: { vendorBillId: bill.id },
        });
      await expect(w.post()).resolves.toMatchObject({ posted: 0, adopted: 1, failed: 0 });
      expect(await w.rows()).toMatchObject([
        { status: "POSTED", vendorBillId: bill.id, errorMessage: note },
      ]);
      // No amount changes, and the goods come in once.
      expect((await w.bills()).map((b) => Number(b.totalOwed))).toEqual([Number(bill.totalOwed)]);
      expect(await w.lots()).toHaveLength(1);
    });
  });

  it("a bill made here with its tax and refused at receiving posts later without the sentence", async () => {
    const w = await world();
    await w.row(taxed);
    jest.spyOn(bills, "receive").mockRejectedValueOnce(new ConflictException("The month is filed"));
    await expect(w.post()).rejects.toThrow("The month is filed");
    expect(await w.rows()).toMatchObject([{ status: "CLEAN", errorMessage: "The month is filed" }]);
    await w.post();
    expect(await w.rows()).toMatchObject([{ status: "POSTED", errorMessage: null }]);
    expect((await w.bills()).map((b) => Number(b.totalOwed))).toEqual([108]);
  });

  describe("a paper scanned again in a new batch, its first bill posted with the tax", () => {
    const numbered = { supplier: null, invoiceNumber: "A-77" };
    it.each<[string, Record<string, unknown>, Record<string, unknown>, number]>([
      ["supplier known, no number", {}, { invoiceDate: "2026-03-11" }, 108],
      ["a number, no supplier", numbered, {}, 108],
      ["a number, no supplier, its tax not read", numbered, { tax: null }, 100],
    ])("%s: held, one press, posts as its own bill", async (_name, paper, second, owed) => {
      const w = await world();
      const first = await w.newBatch();
      expect(await w.scan(first, paper)).toMatchObject({ status: "CLEAN" });
      await expect(w.post(first)).resolves.toMatchObject({ posted: 1 });

      const next = await w.newBatch();
      const { id } = await w.scan(next, { ...paper, ...second });
      expect(await w.held(next)).toEqual([["DUPLICATE", true]]);
      // Nobody presses: it stays one bill.
      await expect(w.post(next)).resolves.toMatchObject({ posted: 0, adopted: 0 });
      expect(await w.bills()).toHaveLength(1);

      await w.run(() => batches.resolveItem(id));
      expect(await w.held(next)).toEqual([["CLEAN", false]]);
      await expect(w.post(next)).resolves.toMatchObject({ posted: 1, duplicates: 0, failed: 0 });
      expect((await w.bills()).map((b) => Number(b.totalOwed)).sort()).toEqual([owed, 108].sort());
      expect(await w.lots()).toHaveLength(2);
    });

    it("a number, no supplier, the first bill still a draft and deleted since: one press frees it", async () => {
      const w = await world();
      const [first, next] = [await w.newBatch(), await w.newBatch()];
      await w.scan(first, numbered);
      jest
        .spyOn(bills, "receive")
        .mockRejectedValueOnce(new ConflictException("The month is filed"));
      await expect(w.post(first)).rejects.toThrow("The month is filed");
      const { id } = await w.scan(next, numbered);
      const [draft] = await w.bills();
      await w.run(() => bills.delete(draft.id));
      expect(await w.held(next)).toEqual([["DUPLICATE", true]]);
      await w.run(() => batches.resolveItem(id));
      await expect(w.post(next)).resolves.toMatchObject({ posted: 1, failed: 0 });
      expect((await w.bills()).map((b) => Number(b.totalOwed))).toEqual([108]);
    });

    it("both scanned before either is posted: both post, as on master", async () => {
      const w = await world();
      const two = [await w.newBatch(), await w.newBatch()];
      for (const into of two) expect(await w.scan(into, {})).toMatchObject({ status: "CLEAN" });
      for (const into of two) await expect(w.post(into)).resolves.toMatchObject({ posted: 1 });
      expect((await w.bills()).map((b) => Number(b.totalOwed))).toEqual([108, 108]);
    });
  });

  describe("two photos of one paper in one drop, the same number, no supplier read", () => {
    const paper = { supplier: null, invoiceNumber: "A-88" };
    const noTotal = { total: null, tax: null };
    const line = (qty: number, unitCost: number) => ({
      ...{ extractedName: "Acme Cola", confidence: "high", qty, unitCost },
    });
    const handMade = (w: Awaited<ReturnType<typeof world>>, taxAmount: number) =>
      w.run(() =>
        bills.create({
          ...{ requireSupplier: false, allowDuplicate: true, supplierInvoiceNumber: "A-88" },
          ...{ taxAmount, billDate: new Date("2026-03-10") },
          items: [{ name: "Acme Cola", productId: w.goods.id, qty: 10, unitCost: 10 }],
        }),
      );
    const cents = eighty(1.26).map(([qty, unitCost]) => line(qty, unitCost));
    it.each<[string, Record<string, unknown>, Record<string, unknown>, number[]]>([
      ["only the first has the tax: one bill", {}, { tax: null }, [108]],
      ["only the second has the tax: one bill, as on master", { tax: null }, {}, [100]],
      ["no total on the second: one bill, as on master", {}, noTotal, [108]],
      [
        "freight, only the first has the tax: one bill, as on master",
        { total: 113 },
        { total: 113, tax: null },
        [108],
      ],
      [
        "no total on both, no lines on the first: two bills, as on master",
        { ...noTotal, items: [] },
        noTotal,
        [0, 100],
      ],
      [
        "80 lines a cent a line above the paper, only the first has the tax: one bill, as on master",
        { items: cents },
        { items: cents, tax: null },
        [108.8],
      ],
      [
        "other lines, the same printed total: two bills, as on master",
        {},
        { items: [line(10, 9)], tax: null },
        [90, 108],
      ],
    ])("%s", async (_name, one, two, owed) => {
      const w = await world();
      const into = await w.newBatch();
      for (const read of [one, two])
        expect(await w.scan(into, { ...paper, ...read })).toMatchObject({ status: "CLEAN" });
      const posted = owed.length;
      await expect(w.post(into)).resolves.toMatchObject({ posted, adopted: 2 - posted, failed: 0 });
      const made = (await w.bills()).map((b) => Number(b.totalOwed));
      expect(made.sort((a, b) => a - b)).toEqual(owed);
      // The goods came in once for each bill with lines.
      const restocked = new Set((await w.lots()).map((l) => l.reference));
      expect(restocked.size).toBe(owed.filter(Boolean).length);
    });

    it("one photo in each of two batches, both read before either is posted: one bill, as on master", async () => {
      const w = await world();
      const two = [await w.newBatch(), await w.newBatch()];
      await w.scan(two[0], paper);
      await w.scan(two[1], { ...paper, tax: null });
      await expect(w.post(two[0])).resolves.toMatchObject({ posted: 1, adopted: 0 });
      await expect(w.post(two[1])).resolves.toMatchObject({ posted: 0, adopted: 1 });
      expect((await w.bills()).map((b) => Number(b.totalOwed))).toEqual([108]);
      expect(await w.lots()).toHaveLength(1);
    });

    it("a freed row is its own bill, or linked to a third bill of its number and total, as on master", async () => {
      const w = await world();
      const [first, next] = [await w.newBatch(), await w.newBatch()];
      await w.scan(first, paper);
      await w.post(first);
      const { id } = await w.scan(next, paper);
      await w.run(() => batches.resolveItem(id));
      await handMade(w, 8);
      await expect(w.post(next)).resolves.toMatchObject({ posted: 0, adopted: 1 });
      expect(await w.bills()).toHaveLength(2);
    });

    it("a taxed bill made by hand with the same number and lines: the row is linked to it", async () => {
      const w = await world();
      const into = await w.newBatch();
      await w.scan(into, { ...paper, tax: null });
      await handMade(w, 8);
      await expect(w.post(into)).resolves.toMatchObject({ posted: 0, adopted: 1 });
      expect((await w.bills()).map((b) => Number(b.totalOwed))).toEqual([108]);
    });

    it("a bill made by hand or from the scan page isn't compared with the printed total", async () => {
      const w = await world();
      const into = await w.newBatch();
      await w.scan(into, paper);
      await w.post(into);
      const items = [{ name: "Acme Cola", productId: w.goods.id, qty: 10, unitCost: 10 }];
      const byHand = { supplierInvoiceNumber: "A-88", totalOwed: 108, items };
      await w.run(() =>
        bills.create({ ...byHand, requireSupplier: false, billDate: new Date("2026-03-10") }),
      );
      expect(await w.bills()).toHaveLength(2);
    });
  });

  it("the same invoice posted before its tax was added is linked, not made twice", async () => {
    const w = await world();
    const row = await w.row(taxed, { supplierId: null });
    await w.run(() =>
      bills.create({
        requireSupplier: false,
        supplierInvoiceNumber: row.invoiceNumber,
        billDate: new Date("2026-03-10"),
        items: [{ name: "Acme Cola", productId: w.goods.id, qty: 10, unitCost: 10 }],
      }),
    );
    await expect(w.post()).resolves.toMatchObject({ posted: 0, adopted: 1 });
    expect((await w.bills()).map((b) => Number(b.totalOwed))).toEqual([100]);
  });

  it("a repeat order with the same lines and tax posts without a question, as on master", async () => {
    const w = await world();
    const first = await w.run(() =>
      bills.create({
        ...{ supplierId: w.supplierId, billDate: new Date("2026-03-03"), taxAmount: 8 },
        items: [{ name: "Acme Cola", productId: w.goods.id, qty: 10, unitCost: 10 }],
      }),
    );
    await prisma.invoiceScan.create({
      data: {
        tenantId: w.tenantId,
        supplierId: w.supplierId,
        vendorBillId: (first as { id: string }).id,
        fileHash: randomUUID(),
        extractedPayload: {},
        status: "POSTED",
        lineFingerprint: lineFingerprint([{ qty: 10, unitCost: 10 }], 108),
      },
    });
    await w.row({ lines: [[10, 10]], tax: 8, total: 108 });
    await expect(w.post()).resolves.toMatchObject({ posted: 1, duplicates: 0 });
  });
});
