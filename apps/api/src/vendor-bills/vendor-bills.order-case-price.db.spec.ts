/**
 * W-3052, DB lane: a bill at the order's real case price saves against an order stored a rounding below it (9.9996 for
 * 12 at 10.00), and the duplicate check still asks about an exact repeat. Real VendorBillsService, InventoryService and
 * DuplicateMatchService; the AI reader is stubbed and the app's own scan code stores what it answers.
 */
jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    messages: {
      create: jest.fn(async () => ({
        content: [{ type: "text", text: JSON.stringify((global as any).__scanRead) }],
        usage: {},
      })),
    },
  })),
}));
jest.mock("sharp", () => ({ __esModule: true, default: jest.fn(() => ({})) }));

import { Test } from "@nestjs/testing";
import { randomUUID } from "crypto";
import { costPerSellingUnit, roundUnitCost } from "@routeflow/pricing";
import { VendorBillsService } from "./vendor-bills.service";
import { InventoryService } from "../inventory/inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { BatchImportService } from "../import/batch-import.service";
import { StorageService } from "../storage/storage.service";
import { ProductAliasService } from "../import/product-alias.service";
import { StockAlertService } from "../stock-alerts/stock-alert.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("vendor bill at the order's case price — real Postgres (W-3052)", () => {
  let prisma: PrismaService;
  let tenantCtx: TenantContextService;
  let bills: VendorBillsService;
  let inventory: InventoryService;
  let batches: BatchImportService;
  let dup: DuplicateMatchService;
  const tenantIds: string[] = [];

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
        { provide: PrismaService, useValue: prisma },
        { provide: TenantContextService, useValue: tenantCtx },
        {
          provide: StockAlertService,
          useValue: { fireForProducts: jest.fn().mockResolvedValue(undefined) },
        },
        {
          provide: PlatformConfigService,
          useValue: {
            requireAiTenant: jest.fn(),
            prepareAiCall: jest
              .fn()
              .mockResolvedValue({ key: "stub", model: "stub", source: "routeflow" }),
            recordAiUsage: jest.fn(),
          },
        },
        {
          provide: SystemConfigService,
          useValue: {
            get: jest.fn().mockResolvedValue(null),
            getAll: jest.fn().mockResolvedValue({}),
          },
        },
        { provide: StorageService, useValue: { upload: jest.fn().mockResolvedValue("k") } },
        {
          provide: ProductAliasService,
          useValue: {
            resolveMany: jest.fn().mockResolvedValue(new Map()),
            learn: jest.fn(),
            unlearn: jest.fn(),
          },
        },
      ],
    }).compile();
    bills = module.get(VendorBillsService);
    inventory = module.get(InventoryService);
    batches = module.get(BatchImportService);
    dup = module.get(DuplicateMatchService);
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanup(tenantId).catch(() => {});
    }
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
    await prisma.importQueueItem.deleteMany({ where: { tenantId } });
    await prisma.importBatch.deleteMany({ where: { tenantId } });
    await prisma.invoiceScan.deleteMany({ where: { tenantId } });
    const rows = await prisma.vendorBill.findMany({ where: { tenantId }, select: { id: true } });
    await prisma.vendorBillItem.deleteMany({
      where: { vendorBillId: { in: rows.map((b) => b.id) } },
    });
    await prisma.vendorBill.deleteMany({ where: { tenantId } });
    const pos = await prisma.purchaseOrder.findMany({ where: { tenantId }, select: { id: true } });
    await prisma.purchaseOrderItem.deleteMany({ where: { poId: { in: pos.map((p) => p.id) } } });
    await prisma.purchaseOrder.deleteMany({ where: { tenantId } });
    await prisma.stockLot.deleteMany({ where: { tenantId } });
    await prisma.stockMovement.deleteMany({ where: { tenantId } });
    await prisma.product.deleteMany({ where: { tenantId } });
    await prisma.supplier.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
  }

  /** One product bought at `paid` a case of `pack`, and its supplier. */
  async function world(pack = 12, paid = 10) {
    const slug = assertTestTenant(
      `qa-case-price-${RUN}-${++seq}`,
      "vendor-bills.order-case-price.db.spec.ts",
    );
    const tenant = await prisma.tenant.create({ data: { slug, name: slug } });
    tenantIds.push(tenant.id);
    const user = await prisma.user.create({
      data: {
        email: `${slug}@example.invalid`,
        username: slug,
        role: "OPERATOR",
        tenantId: tenant.id,
      },
    });
    const supplier = await prisma.supplier.create({
      data: { name: `Acme ${slug}`, tenantId: tenant.id },
    });
    const average = roundUnitCost(paid / pack);
    const product = await prisma.product.create({
      data: {
        name: "Widget",
        unit: "ea",
        pricePerUnit: 40,
        unitsPerBox: pack,
        currentStock: 0,
        averageCost: average,
        costingMethod: "AVCO",
        tenantId: tenant.id,
      },
    });
    const run = <T>(fn: () => Promise<T>) => tenantCtx.run(tenant.id, fn);
    const line = (qty: number, unitCost: number) => ({
      productId: product.id,
      description: "Widget",
      qty,
      unitCost,
      packSize: pack,
    });
    /** A line as the New bill form now fills it: cents, carrying the case size it was filled for. */
    const filled = (qty: number, unitCost: number) => ({
      ...line(qty, unitCost),
      filledPack: pack,
    });
    return {
      run,
      line,
      filled,
      supplierId: supplier.id,
      supplierName: supplier.name,
      /** One batch-import file read as `read`; returns its queue row. */
      importOne: async (read: Record<string, unknown>) => {
        (global as any).__scanRead = { supplier: supplier.name, notes: null, ...read };
        const batch = await run(() => batches.createBatch({} as any));
        const item: any = await run(() =>
          batches.scanAndRecord(
            batch.id,
            [{ buffer: Buffer.from(randomUUID()), mimeType: "image/jpeg" }],
            "a.jpg",
          ),
        );
        return { batchId: batch.id, item };
      },
      /** What the New bill form fills in for this product today. */
      formFill: costPerSellingUnit(average, pack),
      order: async (caseCost: number, cases: number): Promise<string> => {
        const po: any = await run(() =>
          inventory.createPurchaseOrder(
            {
              supplierId: supplier.id,
              items: [
                {
                  productId: product.id,
                  qtyOrdered: cases * pack,
                  unitCost: roundUnitCost(caseCost / pack),
                  packSize: pack,
                  caseCost,
                  cases,
                },
              ],
            },
            user.id,
          ),
        );
        return po.id;
      },
      poLines: (poId: string) => prisma.purchaseOrderItem.findMany({ where: { poId } }),
      userId: user.id,
      bill: (items: unknown[], extra: Record<string, unknown> = {}): Promise<any> =>
        run(() =>
          bills.create({ supplierId: supplier.id, billDate: "2026-01-10", items, ...extra }),
        ),
      /** The app's own scan of a one-line paper; returns the scan id the bill is posted with. */
      scan: async (qty: number, unitCost: number): Promise<string> => {
        (global as any).__scanRead = {
          supplier: supplier.name,
          invoiceNumber: null,
          invoiceDate: "2026-01-10",
          items: [{ extractedName: "Widget", qty, unitCost }],
          total: qty * unitCost,
        };
        const result: any = await run(() =>
          bills.scanInvoice([
            { buffer: Buffer.from(slug), mimeType: "image/jpeg", fileName: "paper.jpg" },
          ]),
        );
        return result.scanId;
      },
    };
  }

  const code = (c: string) => ({ response: expect.objectContaining({ code: c }) });

  it("asks 'already recorded' when a scanned bill the order check now lets through is typed again", async () => {
    const w = await world();
    const po = await w.order(9.9996, 100);
    const first = await w.bill([w.line(100, 10)], {
      purchaseOrderId: po,
      scanId: await w.scan(100, 10),
    });
    expect(Number(first.totalOwed)).toBe(1000);

    await expect(w.bill([w.line(100, 10)])).rejects.toMatchObject(code("DUPLICATE_VENDOR_BILL"));
    await expect(w.bill([w.line(100, 10)], { purchaseOrderId: po })).rejects.toMatchObject(
      code("DUPLICATE_VENDOR_BILL"),
    );
  });

  it.each([
    [12, 10, 100, 1000],
    [48, 25, 10, 250],
  ])(
    "saves a case of %i at %i against the order stored a rounding below it",
    async (pack, paid, cases, total) => {
      const w = await world(pack, paid);
      const po = await w.order(w.formFill, cases);
      const saved = await w.bill([w.line(cases, paid)], { purchaseOrderId: po });
      expect(Number(saved.totalOwed)).toBe(total);
    },
  );

  it("saves 40 cases at 10.00 after 480 of 1,200 pieces were received", async () => {
    const w = await world();
    const po = await w.order(9.9996, 100);
    await w.run(() => inventory.sendPurchaseOrder(po));
    const [ordered] = await w.poLines(po);
    await w.run(() =>
      inventory.receivePurchaseOrder(
        po,
        { items: [{ id: ordered.id, qtyReceived: 480 }] },
        w.userId,
      ),
    );
    const saved = await w.bill([w.line(40, 10)], { purchaseOrderId: po });
    expect(Number(saved.totalOwed)).toBe(400);
  });

  it("saves at 10.00 after the first bill on the order was voided", async () => {
    const w = await world();
    const po = await w.order(9.9996, 100);
    const first = await w.bill([w.line(100, 9.9996)], { purchaseOrderId: po });
    await w.run(() => bills.voidBill(first.id, w.userId));
    const again = await w.bill([w.line(100, 10)], {
      purchaseOrderId: po,
      billDate: "2026-02-10",
    });
    expect(Number(again.totalOwed)).toBe(1000);
  });

  it("saves a linked draft edited to 10.00", async () => {
    const w = await world();
    const po = await w.order(9.9996, 100);
    const draft = await w.bill([w.line(100, 9.9996)], { purchaseOrderId: po });
    const edited: any = await w.run(() =>
      bills.update(draft.id, { items: [w.line(100, 10)] } as any),
    );
    expect(Number(edited.totalOwed)).toBe(1000);
  });

  it.each([
    [12, 10, 100, 10, 10.01],
    [12, 10, 100, 9.9996, 10.01],
    [48, 25, 10, 25, 25.01],
    [12, 11, 100, 11, 11.01],
  ])(
    "still refuses (pack %i, paid %i, %i cases) an order at %d billed at %d",
    async (pack, paid, cases, ordered, billed) => {
      const w = await world(pack, paid);
      const po = await w.order(ordered, cases);
      await expect(w.bill([w.line(cases, billed)], { purchaseOrderId: po })).rejects.toMatchObject(
        code("BILL_EXCEEDS_PO"),
      );
    },
  );

  it("does not ask about next month's delivery typed with the form's own fill", async () => {
    const w = await world(12, 11);
    await w.bill([w.line(10, 11)], { scanId: await w.scan(10, 11) });
    const next = await w.bill([w.line(10, roundUnitCost(w.formFill))], {
      billDate: "2026-02-10",
    });
    expect(Number(next.totalOwed)).toBe(110);
  });

  // ── W-3069: the form fills 10.00 ───────────────────────────────────────────

  const asks = code("DUPLICATE_VENDOR_BILL");

  it("saves a monthly delivery with the fill after a scanned one, and stores the real total", async () => {
    const w = await world();
    await w.bill([w.line(100, 10)], { scanId: await w.scan(100, 10) });
    const next = await w.bill([w.filled(100, 10)], { billDate: "2026-02-10" });
    expect(Number(next.totalOwed)).toBe(1000);
    const [stored] = await prisma.vendorBillItem.findMany({ where: { vendorBillId: next.id } });
    expect(Number(stored.unitCost)).toBe(10);
    expect(stored).not.toHaveProperty("filledPack");
    // An older tab, or a price typed by hand, is judged as typed: 10.00 repeats the scanned paper.
    await expect(w.bill([w.line(100, 10)], { billDate: "2026-03-10" })).rejects.toMatchObject(asks);
  });

  it("answers a fill of a scanned 9.9996 paper as master did, at the new quantity and pack", async () => {
    const w = await world();
    await w.bill([w.line(100, 9.9996)], { scanId: await w.scan(100, 9.9996) });
    await expect(w.bill([w.filled(100, 10)])).rejects.toMatchObject(asks);
    await expect(w.bill([w.filled(99, 10)])).resolves.toBeDefined();
    await expect(w.bill([{ ...w.filled(100, 10), packSize: 24 }])).rejects.toMatchObject(asks);
    await expect(w.bill([w.filled(100, 11)])).resolves.toBeDefined();
  });

  it("asks on mixed marked and typed lines with tax as master did", async () => {
    const w = await world();
    const lines = (first: object) => [first, w.line(2, 5)];
    await w.bill(lines(w.line(100, 9.9996)), { taxAmount: 3, scanId: await w.scan(100, 9.9996) });
    const before = lines(w.line(100, 9.9996));
    await w.bill(before, { taxAmount: 3, supplierInvoiceNumber: "A-1" });
    const saved = await w.bill(lines(w.filled(100, 10)), {
      taxAmount: 3,
      billDate: "2026-02-10",
    });
    expect(Number(saved.totalOwed)).toBe(1013);
    await expect(
      w.bill(lines(w.filled(100, 10)), { supplierInvoiceNumber: "a-1" }),
    ).rejects.toMatchObject(asks);
    const items = [w.line(100, 10), w.line(2, 5)];
    await w.run(() => bills.update(saved.id, { items } as any));
  });

  it.each([0, -12, "abc", 1e12])(
    "lets an odd mark %p change nothing that is owed, stored or asked",
    async (filledPack) => {
      const w = await world();
      await w.bill([w.line(100, 10)], { scanId: await w.scan(100, 10) });
      const odd = { ...w.line(100, 10), filledPack };
      await expect(w.bill([odd])).rejects.toMatchObject(asks);
      const saved = await w.bill([{ ...w.line(3, 10), filledPack }]);
      expect(Number(saved.totalOwed)).toBe(30);
    },
  );

  /** A second bill with number INV-9, checked with no supplier named (where the total is the proof). */
  it.each([
    [9.9996, 999.96, "exact"],
    [9.9996, 1000, "none"],
    [10, 999.96, "second"],
    [10, 1000, "exact"],
  ])("number without a supplier: saved at %d, asked with %d: %s", async (price, total, kind) => {
    const w = await world();
    await w.bill([w.line(100, price)], { supplierInvoiceNumber: "INV-9" });
    const hit = await w.run(() => dup.findVendorBillDuplicate({ number: "INV-9", total }));
    expect(hit ? (hit.onlyAtPieceCost ? "second" : "exact") : "none").toBe(kind);
  });

  it.each([
    [9.9996, 999.96, "exact"],
    [9.9996, 1000, "none"],
    [10, 999.96, "second"],
    [10, 1000, "exact"],
  ])("number only in the notes: saved at %d, asked with %d: %s", async (price, total, kind) => {
    const w = await world();
    const old = await w.bill([w.line(100, price)], { notes: "Supplier invoice #OLD-1" });
    await prisma.vendorBill.update({
      where: { id: old.id },
      data: { supplierInvoiceNumber: null },
    });
    const hit = await w.run(() =>
      dup.findVendorBillDuplicate({
        supplierId: w.supplierId,
        number: "OLD-1",
        total,
        issueDate: new Date("2026-01-10"),
      }),
    );
    expect(hit ? (hit.onlyAtPieceCost ? "second" : "exact") : "none").toBe(kind);
  });

  it("asks when an edit sets the number of a saved bill that differs only by the rounding", async () => {
    const w = await world();
    await w.bill([w.line(100, 9.9996)], {
      notes: "Supplier invoice #E-1",
      billDate: "2026-01-10",
    });
    await prisma.vendorBill.updateMany({
      where: { supplierId: w.supplierId },
      data: { supplierInvoiceNumber: null },
    });
    const draft = await w.bill([w.filled(100, 10)]);
    await expect(
      w.run(() => bills.update(draft.id, { supplierInvoiceNumber: "E-1" } as any)),
    ).rejects.toMatchObject(asks);
    await expect(
      w.run(() =>
        bills.update(draft.id, { supplierInvoiceNumber: "E-1", allowDuplicate: true } as any),
      ),
    ).resolves.toBeDefined();
  });

  // ── W-3069: batch import ───────────────────────────────────────────────────

  const paper = (number: string | null) => ({
    invoiceNumber: number,
    invoiceDate: "2026-01-10",
    items: [{ extractedName: "Widget", qty: 100, unitCost: 10, packSize: 12 }],
    total: 1000,
  });

  /** The row reads CLEAN whatever the catalog match said, so only the earlier bill is in question. */
  async function reviewed(w: Awaited<ReturnType<typeof world>>, itemId: string) {
    const [product] = await w.run(() => prisma.forTenant().product.findMany());
    await w.run(() =>
      batches.updateItemLines(itemId, {
        supplierId: w.supplierId,
        lines: [{ index: 0, productId: product.id }],
      }),
    );
  }

  it("holds a same-supplier, date and total row for review and one Mark resolved imports it", async () => {
    const w = await world();
    await w.bill([w.line(100, 10)]);
    const { batchId, item } = await w.importOne(paper(null));
    expect(item.status).toBe("NEEDS_REVIEW");
    expect(item.errorMessage).toMatch(/BILL-\d{4}-\d+, 2026-01-10, \$1000\.00/);
    await reviewed(w, item.id);
    expect(await w.run(() => batches.postBatch(batchId))).toMatchObject({ posted: 0 });
    expect(await prisma.vendorBill.count({ where: { supplierId: w.supplierId } })).toBe(1);

    await w.run(() => batches.resolveItem(item.id));
    expect(await w.run(() => batches.postBatch(batchId))).toMatchObject({ posted: 1 });
    const saved = await prisma.vendorBill.findFirstOrThrow({
      where: { supplierId: w.supplierId },
      orderBy: { createdAt: "desc" },
      include: { items: true },
    });
    expect([Number(saved.totalOwed), saved.items.length]).toEqual([1000, 1]);
    expect(saved.billDate?.toISOString().slice(0, 10)).toBe("2026-01-10");
  });

  it("imports a real second delivery with its own number without a question", async () => {
    const w = await world();
    await w.bill([w.filled(100, 10)], { supplierInvoiceNumber: "N-1" });
    const { item } = await w.importOne(paper("N-2"));
    expect(item.errorMessage).toBeNull();
    expect(item.status).not.toBe("DUPLICATE");
    await expect(
      w.bill([w.filled(100, 10)], { supplierInvoiceNumber: "N-3", scanId: await w.scan(100, 10) }),
    ).resolves.toBeDefined();
  });

  // ── W-3069 fix round 1 ───────────────────────────────────────────────────────

  /** A bill holding its number only in the notes, with `others` such bills of another number saved before it. */
  async function amongNotesBills(others: number, otherTotal: number) {
    const w = await world();
    const { tenantId } = await prisma.supplier.findUniqueOrThrow({ where: { id: w.supplierId } });
    await prisma.vendorBill.createMany({
      data: Array.from({ length: others }, (_, i) => ({
        tenantId,
        billNumber: `OTHER-${RUN}-${seq}-${i}`,
        supplierId: w.supplierId,
        billDate: new Date("2026-01-10"),
        totalOwed: otherTotal,
        notes: `Batch import — Supplier invoice #X-${i}`,
      })),
    });
    const old = await w.bill([w.line(100, 10)], { notes: "Supplier invoice #OLD-5" });
    await prisma.vendorBill.update({
      where: { id: old.id },
      data: { supplierInvoiceNumber: null },
    });
    const ask = (total: number, supplierId: string | null) =>
      w.run(() =>
        dup.findVendorBillDuplicate({
          supplierId,
          number: "OLD-5",
          total,
          issueDate: new Date("2026-01-10"),
        }),
      );
    return { w, old, ask };
  }

  it.each([50, 150, 210, 450])(
    "R-4660 fault 1: an exact repeat is found among %i other notes bills",
    async (others) => {
      const { w, old, ask } = await amongNotesBills(others, 500);
      expect((await ask(1000, w.supplierId))?.id).toBe(old.id);
      expect((await ask(1000, null))?.id).toBe(old.id);
    },
  );

  it.each([50, 150, 210, 450])(
    "a match on the second figure is found among %i other notes bills in range",
    async (others) => {
      const { w, old, ask } = await amongNotesBills(others, 1000);
      for (const supplierId of [w.supplierId, null]) {
        // eslint-disable-next-line no-await-in-loop
        expect(await ask(999.96, supplierId)).toMatchObject({ id: old.id, onlyAtPieceCost: true });
      }
    },
  );

  it("R-4660 fault 2: an exact match in the notes wins over a second-figure match in the column", async () => {
    const w = await world();
    await w.bill([w.line(100, 10)], { supplierInvoiceNumber: "INV-9" });
    const b = await w.bill([w.line(100, 9.9996)], {
      notes: "Supplier invoice #INV-9",
      allowDuplicate: true,
    });
    await prisma.vendorBill.update({ where: { id: b.id }, data: { supplierInvoiceNumber: null } });
    const hit = await w.run(() =>
      dup.findVendorBillDuplicate({
        number: "INV-9",
        total: 999.96,
        issueDate: new Date("2026-01-10"),
      }),
    );
    expect(hit?.id).toBe(b.id);
    expect(hit?.onlyAtPieceCost).toBeUndefined();
  });

  it("leaves a void bill out when only its second figure matches", async () => {
    const { w, old, ask } = await amongNotesBills(0, 0);
    await prisma.vendorBill.update({ where: { id: old.id }, data: { status: "VOID" } });
    expect(await ask(999.96, w.supplierId)).toBeNull();
  });

  it("known limit: a filled line with its case size cleared is not asked about", async () => {
    const w = await world();
    await w.bill([{ ...w.line(100, 9.9996), packSize: undefined }], {
      notes: "Supplier invoice #C-1",
    });
    await prisma.vendorBill.updateMany({
      where: { supplierId: w.supplierId },
      data: { supplierInvoiceNumber: null },
    });
    const newer = await w.bill([{ ...w.line(100, 10), packSize: undefined }]);
    await expect(
      w.run(() => bills.update(newer.id, { supplierInvoiceNumber: "C-1" } as any)),
    ).resolves.toBeDefined();
  });

  // ── W-3069: a match only the second figure finds can always be passed ──────

  async function oldNotesOnly(w: Awaited<ReturnType<typeof world>>) {
    const old = await w.bill([w.line(100, 10)], { notes: "Supplier invoice #OLD-2" });
    await prisma.vendorBill.update({
      where: { id: old.id },
      data: { supplierInvoiceNumber: null },
    });
  }

  it("New bill and the scan screen ask, and Create anyway saves", async () => {
    const w = await world();
    await oldNotesOnly(w);
    const again = [w.filled(100, 10)];
    const extra = { supplierInvoiceNumber: "OLD-2" };
    await expect(w.bill(again, extra)).rejects.toMatchObject(asks);
    const check: any = await w.run(() =>
      bills.checkDuplicate({
        supplierId: w.supplierId,
        supplierInvoiceNumber: "OLD-2",
        total: 999.96,
        billDate: "2026-01-10",
      }),
    );
    expect(check.duplicate?.matchedBy).toBe("number");
    await expect(w.bill(again, { ...extra, allowDuplicate: true })).resolves.toBeDefined();
  });

  it("an internal import, which has no question, gains no match", async () => {
    const w = await world();
    await w.bill([w.line(100, 10)], { supplierInvoiceNumber: "INV-6" });
    const internal = (price: number) =>
      w.run(() =>
        bills.create({
          requireSupplier: false,
          supplierInvoiceNumber: "INV-6",
          billDate: "2026-01-10",
          items: [w.line(100, price)],
        }),
      );
    await expect(internal(10)).rejects.toMatchObject(asks);
    await expect(internal(9.9996)).resolves.toBeDefined();
  });

  it("an import holds that match for review and Mark resolved imports it, number and all", async () => {
    const w = await world();
    await w.bill([w.line(100, 10)], { supplierInvoiceNumber: "INV-7" });
    const { batchId, item } = await w.importOne({
      ...paper("INV-7"),
      supplier: null,
      items: [{ extractedName: "Widget", qty: 100, unitCost: 9.9996, packSize: 12 }],
      total: 999.96,
    });
    expect(item.status).toBe("NEEDS_REVIEW");
    expect(item.errorMessage).toContain("Same invoice number as BILL-");
    const [product] = await w.run(() => prisma.forTenant().product.findMany());
    await w.run(() =>
      batches.updateItemLines(item.id, { lines: [{ index: 0, productId: product.id }] }),
    );
    await w.run(() => batches.resolveItem(item.id));
    expect(await w.run(() => batches.postBatch(batchId))).toMatchObject({ posted: 1, adopted: 0 });
    const numbers = await w.run(() =>
      prisma.forTenant().vendorBill.findMany({ where: { supplierInvoiceNumber: "INV-7" } }),
    );
    expect(numbers.map((b) => Number(b.totalOwed)).sort()).toEqual([1000, 999.96].sort());
  });
});
