import { Test, TestingModule } from "@nestjs/testing";
import { Prisma } from "@prisma/client";
import { VendorBillsService } from "./vendor-bills.service";
import { PrismaService } from "../prisma/prisma.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { StorageService } from "../storage/storage.service";
import { InventoryService } from "../inventory/inventory.service";
import { ProductAliasService } from "../import/product-alias.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";

jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({ messages: { create: jest.fn() } })),
}));
jest.mock("sharp", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    rotate: jest.fn().mockReturnThis(),
    jpeg: jest.fn().mockReturnThis(),
    toBuffer: jest.fn(),
  })),
}));

/**
 * W-2427: a bill linked to a purchase order retries a busy PO row (55P03): 3 attempts in all, through retryStockTx
 * with the 15 s budget, then the coded 503 with the plain sentence. A bill with no PO is unchanged: one attempt, no
 * options. A unique-link race (P2002) is still the 409 PO_LINK_CONFLICT after ONE attempt. A refusal runs once.
 * The sentence is typed out in full on purpose.
 */
const SENTENCE =
  "Someone else is updating this purchase order. Nothing was saved. Try again in a moment.";
const D = (n: number | string) => new Prisma.Decimal(n);
const lockTimeout = () => Object.assign(new Error("lock timeout"), { code: "55P03" });
const po = (o: Record<string, unknown> = {}) => ({
  id: "po-1",
  poNumber: "PO-2026-0001",
  supplierId: "sup-1",
  status: "SENT",
  items: [{ id: "poi-1", productId: "prod-1", qtyOrdered: D(24), unitCost: D(1.25) }],
  ...o,
});
const line = () => ({
  productId: "prod-1",
  description: "Widget 24pk",
  qty: 1,
  unitCost: 30,
  packSize: 24,
  sku: "W-24",
});
const linkedDto = () => ({ supplierId: "sup-1", purchaseOrderId: "po-1", items: [line()] });
const plainDto = () => ({ supplierId: "sup-1", items: [line()] });
const outcome = (p: Promise<any>) =>
  p.then(
    (value) => ({ value, error: null as any }),
    (error) => ({ value: null, error }),
  );

describe("W-2427: VendorBillsService.create retries a busy purchase order row", () => {
  let service: VendorBillsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let lockAttempts: number;
  let failLocks: number;

  beforeEach(async () => {
    prisma = createMockPrisma();
    wireStockHelper(prisma);
    lockAttempts = 0;
    failLocks = 0;
    prisma.txExecuteRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      const sql = Array.isArray(strings) ? strings.join("?") : String(strings);
      if (/"PurchaseOrder"[\s\S]*FOR UPDATE/.test(sql)) {
        lockAttempts += 1;
        if (lockAttempts <= failLocks) throw lockTimeout();
      }
      return 0;
    });
    prisma.supplier.findMany.mockImplementation(async (args: any) =>
      (args?.where?.id?.in ?? []).map((id: string) => ({ id })),
    );
    prisma.product.findMany.mockImplementation(async (args: any) =>
      (args?.where?.id?.in ?? []).map((id: string) => ({ id })),
    );
    prisma.purchaseOrder.findUnique.mockResolvedValue(po());
    prisma.vendorBill.create.mockResolvedValue({ id: "bill-new" });
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        VendorBillsService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: PlatformConfigService,
          useValue: {
            prepareAiCall: jest.fn().mockResolvedValue({
              key: null,
              source: "routeflow",
              model: "",
              tenantId: "test-tenant",
            }),
            requireAiTenant: jest.fn(),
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
        {
          provide: DuplicateMatchService,
          useValue: {
            normalizeNumber: (raw: string) => (raw ?? "").toUpperCase().replace(/\s+/g, ""),
            findVendorBillDuplicate: jest.fn().mockResolvedValue(null),
            findScanDuplicate: jest.fn().mockResolvedValue(null),
          },
        },
        { provide: StorageService, useValue: { upload: jest.fn(), presignedUrl: jest.fn() } },
        {
          provide: InventoryService,
          useValue: {
            recomputeProductInTx: jest.fn(),
            lockProducts: jest.fn(),
            fireStockAlerts: jest.fn(),
            createDraftPurchaseOrderInTx: jest.fn(),
          },
        },
        {
          provide: ProductAliasService,
          useValue: { resolveMany: jest.fn(), learn: jest.fn(), unlearn: jest.fn() },
        },
      ],
    }).compile();
    service = module.get(VendorBillsService);
  });

  it("a linked bill: a lock timeout on attempt 1 is retried: 2 attempts, one bill written", async () => {
    failLocks = 1;
    const r = await outcome(service.create(linkedDto() as never));
    expect(r.error).toBeNull();
    expect(lockAttempts).toBe(2);
    expect(prisma.vendorBill.create).toHaveBeenCalledTimes(1);
  });

  it("a linked bill: the transaction gets the stock budget (Prisma's 5 s default equals the lock timeout)", async () => {
    await outcome(service.create(linkedDto() as never));
    expect(prisma.tenantTransaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 15_000,
    });
  });

  it("a linked bill: every attempt times out: 3 attempts, the coded 503 with the plain sentence, no bill", async () => {
    failLocks = 99;
    const r = await outcome(service.create(linkedDto() as never));
    expect(lockAttempts).toBe(3);
    expect(r.error?.getStatus?.()).toBe(503);
    expect(r.error?.getResponse?.()).toMatchObject({ code: "LOCK_UNAVAILABLE", message: SENTENCE });
    expect(prisma.vendorBill.create).not.toHaveBeenCalled();
  });

  it("a linked bill: a unique-link race (P2002) is still 409 PO_LINK_CONFLICT after ONE attempt", async () => {
    prisma.vendorBill.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "x" }),
    );
    const r = await outcome(service.create(linkedDto() as never));
    expect(r.error?.getStatus?.()).toBe(409);
    expect(r.error?.getResponse?.()).toMatchObject({ code: "PO_LINK_CONFLICT" });
    expect(prisma.vendorBill.create).toHaveBeenCalledTimes(1);
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
  });

  it.each(["CLOSED", "CANCELLED"])(
    "a linked bill on a %s PO is a 400 that runs once",
    async (status) => {
      prisma.purchaseOrder.findUnique.mockResolvedValue(po({ status }));
      const r = await outcome(service.create(linkedDto() as never));
      expect(r.error?.getStatus?.()).toBe(400);
      expect(lockAttempts).toBe(1);
      expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
    },
  );

  it("a bill with NO purchase order: a lock timeout is not retried, and the transaction gets no options", async () => {
    prisma.vendorBill.create.mockRejectedValue(lockTimeout());
    const r = await outcome(service.create(plainDto() as never));
    expect(r.error?.code).toBe("55P03");
    expect(prisma.vendorBill.create).toHaveBeenCalledTimes(1);
    expect(prisma.tenantTransaction).toHaveBeenCalledTimes(1);
    expect(prisma.tenantTransaction.mock.calls[0]).toHaveLength(1);
  });
});
