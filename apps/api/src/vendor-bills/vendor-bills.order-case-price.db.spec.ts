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
import { IdempotencyService } from "../common/idempotency.service";
import { InventoryService } from "../inventory/inventory.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { BatchImportService } from "../import/batch-import.service";
import { VendorBillsController } from "./vendor-bills.controller";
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
        IdempotencyService,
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
    await prisma.tenantConfig.deleteMany({ where: { tenantId } });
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
    const scanPaper = async (
      qty: number,
      unitCost: number,
      read: Record<string, unknown> = {},
      bytes: string = slug,
    ): Promise<any> => {
      (global as any).__scanRead = {
        supplier: supplier.name,
        invoiceNumber: null,
        invoiceDate: "2026-01-10",
        items: [{ extractedName: "Widget", qty, unitCost }],
        total: qty * unitCost,
        ...read,
      };
      // The scan screen's own route: the only one that says which bill may already hold this paper.
      return run(() =>
        new VendorBillsController(bills).scanInvoice(
          [
            {
              buffer: Buffer.from(bytes),
              mimetype: "image/jpeg",
              originalname: "paper.jpg",
            } as any,
          ],
          { id: user.id },
        ),
      );
    };
    return {
      run,
      line,
      supplierId: supplier.id,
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
      scan: async (qty: number, unitCost: number): Promise<string> =>
        (await scanPaper(qty, unitCost)).scanId,
      /** The whole scan answer; `read` changes what was read, `bytes` which file it is. */
      scanPaper,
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

  describe("W-3070: a second scan of a posted bill says which bill", () => {
    /** A paper scanned and posted: 5 cases at 10.00 on Jan 10. */
    async function posted() {
      const w = await world();
      const first = await w.scanPaper(5, 10, { invoiceNumber: "INV-1001" });
      const bill = await w.bill([w.line(60, 10 / 12)], {
        scanId: first.scanId,
        supplierInvoiceNumber: "INV-1001",
      });
      return { w, bill };
    }
    const second = { invoiceDate: "2026-02-10" };

    it.each([
      ["the number misread", { invoiceNumber: "INV-7007" }],
      ["no number and another date", second],
    ])("%s: names the earlier bill, and the new scan still saves", async (_name, read) => {
      const { w, bill } = await posted();
      const again = await w.scanPaper(5, 10, read, randomUUID());
      expect(again.sameLinesBills).toEqual([
        {
          billId: bill.id,
          number: bill.billNumber,
          date: bill.billDate,
          total: 50,
          supplierId: w.supplierId,
        },
      ]);
      await expect(
        w.bill([w.line(60, 10 / 12)], {
          scanId: again.scanId,
          billDate: "2026-02-10",
          supplierInvoiceNumber: "INV-7007",
        }),
      ).resolves.toMatchObject({ status: expect.any(String) });
    });

    it("never names itself, and says nothing while neither scan is posted", async () => {
      const w = await world();
      const a = await w.scanPaper(5, 10, {}, randomUUID());
      const b = await w.scanPaper(5, 10, second, randomUUID());
      expect(b.sameLinesBills).toEqual([]);
      await w.bill([w.line(60, 10 / 12)], { scanId: a.scanId });
      const bytes = randomUUID();
      const c = await w.scanPaper(5, 10, second, bytes);
      await w.bill([w.line(60, 10 / 12)], { scanId: c.scanId, billDate: "2026-02-10" });
      const reopened = await w.scanPaper(5, 10, second, bytes);
      expect(reopened.priorScan.scanId).toBe(c.scanId);
      expect(reopened.sameLinesBills).toHaveLength(1);
      expect(reopened.sameLinesBills[0].billId).not.toBe(reopened.priorScan.vendorBillId);
    });

    it("a voided bill, a deleted bill and another business's bill say nothing", async () => {
      const voided = await posted();
      await prisma.vendorBill.update({ where: { id: voided.bill.id }, data: { status: "VOID" } });
      expect((await voided.w.scanPaper(5, 10, second, randomUUID())).sameLinesBills).toEqual([]);

      const deleted = await posted();
      await prisma.vendorBillItem.deleteMany({ where: { vendorBillId: deleted.bill.id } });
      await prisma.vendorBill.delete({ where: { id: deleted.bill.id } });
      expect((await deleted.w.scanPaper(5, 10, second, randomUUID())).sameLinesBills).toEqual([]);

      await posted();
      const other = await world();
      expect((await other.scanPaper(5, 10, second, randomUUID())).sameLinesBills).toEqual([]);
    });

    it("a lookup that fails never fails the scan", async () => {
      const { w } = await posted();
      const broken = jest
        .spyOn(prisma, "tenantTransaction")
        .mockRejectedValueOnce(new Error("boom"));
      const scan = await w.scanPaper(5, 10, second, randomUUID());
      expect(broken).toHaveBeenCalled();
      expect(scan.scanId).toBeTruthy();
      expect(scan.sameLinesBills).toEqual([]);
      broken.mockRestore();
    });

    it("with the bills table locked, 12 scans finish and leave no query or connection behind", async () => {
      const { w } = await posted();
      const stored = await w.scanPaper(5, 10, second, randomUUID());
      expect(stored.sameLinesBills).toHaveLength(1);
      // The bills table is held by its own transaction while 12 scans ask at once.
      let locked!: () => void;
      let release!: () => void;
      const isLocked = new Promise<void>((done) => (locked = done));
      const holding = prisma.$transaction(
        async (holder) => {
          await holder.$executeRawUnsafe(`LOCK TABLE "VendorBill" IN ACCESS EXCLUSIVE MODE`);
          locked();
          await new Promise<void>((done) => (release = done));
        },
        { timeout: 25000 },
      );
      await isLocked;
      try {
        const asked = Promise.all(
          Array.from({ length: 12 }, () =>
            w.run(() => bills.sameLinesBills(stored.scanId)).catch(() => "no answer"),
          ),
        );
        // Another request still gets a connection while they wait.
        await expect(prisma.supplier.count({ where: { id: w.supplierId } })).resolves.toBe(1);
        await expect(asked).resolves.toEqual(Array(12).fill("no answer"));
        const [{ waiting }] = await prisma.$queryRawUnsafe<{ waiting: number }[]>(
          `SELECT count(*)::int AS waiting FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock'`,
        );
        expect(waiting).toBe(0);
      } finally {
        release();
        await holding;
      }
    }, 30000);

    it("the batch import neither asks nor keeps it", async () => {
      const { w, bill } = await posted();
      const look = jest.spyOn(bills, "sameLinesBills");
      const { item } = await w.importOne({
        invoiceNumber: null,
        invoiceDate: "2026-02-10",
        items: [{ extractedName: "Widget", qty: 5, unitCost: 10 }],
        total: 50,
      });
      expect(look).not.toHaveBeenCalled();
      expect(JSON.stringify(item)).not.toContain("sameLinesBills");
      expect(JSON.stringify(item)).not.toContain(bill.billNumber);
      look.mockRestore();
    });

    it("names no bill whose saved total is not the paper's", async () => {
      const w = await world();
      const first = await w.scanPaper(5, 10, {}, randomUUID());
      await w.bill([w.line(84, 13 / 12)], { scanId: first.scanId });
      expect((await w.scanPaper(5, 10, second, randomUUID())).sameLinesBills).toEqual([]);
    });

    it("keeps the picked supplier's bill behind 21 newer ones of another supplier", async () => {
      const { w, bill } = await posted();
      const mine = await prisma.invoiceScan.findFirstOrThrow({ where: { vendorBillId: bill.id } });
      const { tenantId } = mine;
      const other = await prisma.supplier.create({ data: { tenantId: tenantId!, name: "Other" } });
      for (let i = 0; i < 21; i++) {
        // eslint-disable-next-line no-await-in-loop
        await prisma.vendorBill.create({
          data: {
            tenantId,
            billNumber: `OTHER-${RUN}-${seq}-${i}`,
            supplierId: other.id,
            totalOwed: 50,
            scans: {
              create: {
                tenantId,
                fileHash: randomUUID(),
                extractedPayload: {},
                status: "POSTED",
                lineFingerprint: mine.lineFingerprint,
              },
            },
          },
        });
      }
      const again = await w.scanPaper(5, 10, second, randomUUID());
      expect(again.sameLinesBills).toHaveLength(2);
      expect(again.sameLinesBills.map((b: any) => b.billId)).toContain(bill.id);
    }, 30000);
  });

  describe.each([
    ["Chicago 8 PM", "America/Chicago", "2026-12-25T02:00:00.000Z", "2026-12-24"],
    ["Sydney 9 AM", "Australia/Sydney", "2026-12-24T22:00:00.000Z", "2026-12-25"],
  ])("W-3087: an undated batch bill, %s", (_name, zone, now, day) => {
    afterEach(() => jest.useRealTimers());

    /** Posts one undated 5 case invoice at `now`; `drift` breaks the product's stock count first. */
    async function postUndated(
      drift = false,
      post?: (batchId: string, w: Awaited<ReturnType<typeof world>>) => Promise<unknown>,
    ) {
      const w = await world();
      const tenantId = tenantIds.at(-1)!;
      await prisma.tenantConfig.create({ data: { tenantId, timezone: zone } });
      const product = await prisma.product.findFirstOrThrow({ where: { tenantId } });
      if (drift) {
        await prisma.product.update({ where: { id: product.id }, data: { currentStock: 7 } });
      }
      jest.useFakeTimers({
        now: new Date(now),
        doNotFake: [
          "nextTick",
          "queueMicrotask",
          "setImmediate",
          "clearImmediate",
          "setInterval",
          "clearInterval",
          "setTimeout",
          "clearTimeout",
        ],
      });
      const { batchId } = await w.importOne({
        invoiceNumber: null,
        invoiceDate: null,
        items: [
          {
            extractedName: "Widget",
            matchedProductId: product.id,
            confidence: "high",
            qty: 5,
            unitCost: 10,
          },
        ],
        total: 50,
      });
      if (post) await post(batchId, w);
      else await w.run(() => batches.postBatch(batchId, w.userId));
      const bill = await prisma.vendorBill.findFirstOrThrow({ where: { tenantId } });
      return { w, tenantId, product, bill, batchId };
    }

    it("dates the bill on the business's day and books stock at the posting moment", async () => {
      const { tenantId, bill } = await postUndated();
      expect(bill.billDate).toEqual(new Date(`${day}T00:00:00.000Z`));
      const lot = await prisma.stockLot.findFirstOrThrow({ where: { tenantId } });
      const movement = await prisma.stockMovement.findFirstOrThrow({ where: { tenantId } });
      expect(lot.purchaseDate).toEqual(new Date(now));
      expect(movement.effectiveAt).toEqual(new Date(now));
    }, 30_000);

    it("a product whose count does not add up still takes the next purchase", async () => {
      const { w, product } = await postUndated(true);
      jest.setSystemTime(new Date(new Date(now).getTime() + 60_000));
      await expect(
        w.run(() =>
          inventory.recordPurchase({ productId: product.id, quantity: 1, unitCost: 1 }, w.userId),
        ),
      ).resolves.toBeDefined();
    }, 30_000);

    it("two posts at once make one bill and book stock once, with no invoice number", async () => {
      const { w, tenantId, batchId } = await postUndated(false, async (batchId, w) => {
        await Promise.allSettled([
          w.run(() => batches.postBatch(batchId, w.userId)),
          w.run(() => batches.postBatch(batchId, w.userId)),
        ]);
      });
      await w.run(() => batches.postBatch(batchId, w.userId));
      expect(await prisma.vendorBill.count({ where: { tenantId } })).toBe(1);
      expect(await prisma.stockLot.count({ where: { tenantId } })).toBe(1);
    }, 30_000);

    it("a number read from an old bill's notes asks: pressed = saved, posted twice = one new bill", async () => {
      const w = await world();
      const tenantId = tenantIds.at(-1)!;
      const old = await w.bill([w.line(5, 10)], { notes: "Supplier invoice #A-1" });
      await prisma.vendorBill.update({
        where: { id: old.id },
        data: { supplierInvoiceNumber: null, billDate: new Date() },
      });
      const { batchId, item } = await w.importOne({
        invoiceNumber: "A-1",
        invoiceDate: null,
        items: [{ extractedName: "Acme other", qty: 5, unitCost: 10 }],
        total: 50,
      });
      expect(item.status).toBe("DUPLICATE");
      await w.run(() => batches.resolveItem(item.id));
      await prisma.importQueueItem.update({ where: { id: item.id }, data: { status: "CLEAN" } });
      await w.run(() => batches.postBatch(batchId, w.userId));
      await w.run(() => batches.postBatch(batchId, w.userId));
      expect(await prisma.vendorBill.count({ where: { tenantId } })).toBe(2);
    }, 30_000);

    it("voiding the bill removes the lot it created", async () => {
      const { w, tenantId, bill } = await postUndated();
      await w.run(() => bills.voidBill(bill.id, w.userId));
      const lots = await prisma.stockLot.findMany({ where: { tenantId } });
      expect(lots.filter((l) => Number(l.remainingQty) > 0)).toEqual([]);
    }, 30_000);
  });
});
