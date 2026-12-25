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
  });

  afterAll(async () => {
    for (const tenantId of tenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanup(tenantId).catch(() => {});
    }
    await prisma?.$disconnect();
  });

  async function cleanup(tenantId: string): Promise<void> {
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
    return {
      run,
      line,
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
});
