import { Test, TestingModule } from "@nestjs/testing";
import {
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { VendorBillsService } from "./vendor-bills.service";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { AI_TASKS, type AiTask } from "../platform-admin/ai-models";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { ProductAliasService } from "../import/product-alias.service";
import { StorageService } from "../storage/storage.service";
import { InventoryService } from "../inventory/inventory.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";

let stock!: ReturnType<typeof wireStockHelper>;

const mockAnthropicCreate = jest.fn();
jest.mock("@anthropic-ai/sdk", () => ({
  __esModule: true,
  default: jest.fn(() => ({ messages: { create: mockAnthropicCreate } })),
}));

const mockSharpToBuffer = jest.fn();
jest.mock("sharp", () => ({
  __esModule: true,
  default: jest.fn(() => ({
    rotate: jest.fn().mockReturnThis(),
    jpeg: jest.fn().mockReturnThis(),
    toBuffer: mockSharpToBuffer,
  })),
}));

const D = (n: number | string) => new Prisma.Decimal(n);

const linkedItem = (overrides: Record<string, unknown> = {}) => ({
  id: "item-1",
  productId: "prod-1",
  description: "Flour 25lb",
  qty: D(5),
  unitCost: D(3.5),
  product: { id: "prod-1", name: "Flour 25lb", currentStock: D(10), averageCost: D(2) },
  ...overrides,
});

const bill = (overrides: Record<string, unknown> = {}) => ({
  id: "bill-1",
  billNumber: "BILL-2026-0001",
  supplierId: "sup-1",
  status: "DRAFT",
  billDate: new Date("2026-06-01"),
  items: [linkedItem()],
  supplier: { id: "sup-1", name: "Acme Foods" },
  ...overrides,
});

/** B846: revert reads back the PURCHASE row(s) receive() wrote, then appends one reversal per row. */
const receiptRows = (prisma: any, rows: { qty: Prisma.Decimal; unitCost?: Prisma.Decimal }[]) =>
  prisma.stockMovement.findMany.mockImplementation(async ({ where }: any) =>
    where.notes && typeof where.notes === "object"
      ? []
      : rows.map((r, i) => ({
          id: `mv-${i + 1}`,
          quantity: r.qty,
          unitCost: r.unitCost ?? D(3.5),
          effectiveAt: new Date("2026-06-01"),
        })),
  );

/** An existing bill as the matcher reports it. */
const duplicateMatch = (overrides: Record<string, unknown> = {}) => ({
  id: "vb-9",
  billNumber: "BILL-2026-0009",
  status: "RECEIVED",
  totalOwed: 100,
  billDate: new Date("2026-06-01"),
  receivedDate: new Date("2026-06-02"),
  supplierId: "sup-1",
  itemCount: 4,
  matchedBy: "number" as const,
  totalMatches: true,
  ...overrides,
});

const dupMatch = {
  normalizeNumber: (raw: string) => (raw ?? "").toUpperCase().replace(/\s+/g, ""),
  findVendorBillDuplicate: jest.fn(),
  findScanDuplicate: jest.fn(),
};

const storage = {
  upload: jest.fn(),
  presignedUrl: jest.fn(),
};

const inventory = {
  recomputeProductInTx: jest.fn(),
  lockProducts: jest.fn(),
  fireStockAlerts: jest.fn(),
  createDraftPurchaseOrderInTx: jest.fn(),
};

/**
 * `createMockPrisma` predates InvoiceScan. Graft the model onto the very object
 * `forTenant()` hands back, so a tenant-scoped call and a direct one see the
 * same jest mocks.
 */
function graftInvoiceScan(prisma: ReturnType<typeof createMockPrisma>) {
  const model = {
    findFirst: jest.fn().mockResolvedValue(null),
    findUnique: jest.fn().mockResolvedValue(null),
    findMany: jest.fn().mockResolvedValue([]),
    create: jest.fn().mockResolvedValue({ id: "scan-1" }),
    update: jest.fn().mockResolvedValue({}),
    updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    count: jest.fn().mockResolvedValue(0),
  };
  (prisma as any).invoiceScan = model;
  (prisma.forTenant() as any).invoiceScan = model;
  return model;
}

describe("VendorBillsService", () => {
  let service: VendorBillsService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let invoiceScan: ReturnType<typeof graftInvoiceScan>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    stock = wireStockHelper(prisma, { ample: true });
    // B1236: bill lines are validated against the catalog; by default every named id resolves.
    prisma.product.findMany.mockImplementation(async (args: any) =>
      (args?.where?.id?.in ?? []).map((id: string) => ({ id })),
    );
    // receive() re-reads the bill inside its transaction (B285 row lock): repeat the last bill read
    prisma.vendorBill.findUnique.mockImplementation(
      () =>
        prisma.vendorBill.findUnique.mock.results.filter((r) => r.type === "return").at(-1)?.value,
    );
    invoiceScan = graftInvoiceScan(prisma);
    dupMatch.findVendorBillDuplicate.mockReset();
    dupMatch.findVendorBillDuplicate.mockResolvedValue(null);
    dupMatch.findScanDuplicate.mockReset();
    dupMatch.findScanDuplicate.mockResolvedValue(null);
    storage.upload.mockReset();
    storage.upload.mockImplementation((key: string) => Promise.resolve(key));
    storage.presignedUrl.mockReset();
    storage.presignedUrl.mockResolvedValue("https://files.test/scan");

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
        { provide: DuplicateMatchService, useValue: dupMatch },
        { provide: StorageService, useValue: storage },
        { provide: InventoryService, useValue: inventory },
        // Real ProductAliasService (not a jest mock) wired against the same
        // prisma mock — so the alias tests below exercise its actual
        // resolve/resolveMany/learn/unlearn logic, not a stub.
        ProductAliasService,
      ],
    }).compile();
    inventory.recomputeProductInTx.mockReset();
    inventory.fireStockAlerts.mockReset();
    inventory.createDraftPurchaseOrderInTx.mockReset();
    inventory.createDraftPurchaseOrderInTx.mockResolvedValue({
      id: "po-1",
      poNumber: "PO-2026-0001",
    });

    service = module.get<VendorBillsService>(VendorBillsService);
  });

  // ─── receive ────────────────────────────────────────────────────────────────

  describe("receive", () => {
    it("throws UNLINKED_ITEMS 409 for a bill with no line items", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(bill({ items: [] }));

      await expect(service.receive("bill-1")).rejects.toMatchObject({
        constructor: ConflictException,
        response: expect.objectContaining({ code: "UNLINKED_ITEMS" }),
      });
      expect(prisma.vendorBill.update).not.toHaveBeenCalled();
    });

    it("throws UNLINKED_ITEMS 409 listing partially-unlinked lines", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({
          items: [
            linkedItem(),
            linkedItem({
              id: "item-2",
              productId: null,
              product: null,
              description: "Freight",
              qty: D(1),
              unitCost: D(25),
            }),
          ],
        }),
      );

      await expect(service.receive("bill-1")).rejects.toMatchObject({
        response: expect.objectContaining({
          code: "UNLINKED_ITEMS",
          unlinkedItems: [{ id: "item-2", description: "Freight", qty: 1, unitCost: 25 }],
        }),
      });
    });

    it("receives with acknowledgeUnlinked, syncing only the linked lines", async () => {
      prisma.vendorBill.findUnique.mockResolvedValueOnce(
        bill({
          items: [
            linkedItem(),
            linkedItem({ id: "item-2", productId: null, product: null, description: "Freight" }),
          ],
        }),
      );
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(10), averageCost: D(2) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(10), averageCost: D(2) } })),
      );

      await service.receive("bill-1", { acknowledgeUnlinked: true }, "user-1");

      // One movement + one lot for the single linked line
      expect(prisma.stockMovement.create).toHaveBeenCalledTimes(1);
      expect(prisma.stockLot.create).toHaveBeenCalledTimes(1);
    });

    it("updates the weighted average, creates a StockLot, and stamps snapshots", async () => {
      prisma.vendorBill.findUnique.mockResolvedValueOnce(bill());
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(10), averageCost: D(2) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(10), averageCost: D(2) } })),
      );

      const result = await service.receive("bill-1", undefined, "user-1");

      // (10×2 + 5×3.5) / 15 = 2.5
      const movementArgs = prisma.stockMovement.create.mock.calls[0][0].data;
      expect(movementArgs.type).toBe("PURCHASE");
      expect(movementArgs.unitCost.toString()).toBe("3.5");
      expect(movementArgs.avgCostAfter.toString()).toBe("2.5");
      expect(movementArgs.stockAfter.toString()).toBe("15");
      expect(movementArgs.performedById).toBe("user-1");

      const lotArgs = prisma.stockLot.create.mock.calls[0][0].data;
      expect(lotArgs.reference).toBe("BILL-2026-0001");
      expect(lotArgs.remainingQty.toString()).toBe("5");
      expect(lotArgs.unitCost.toString()).toBe("3.5");

      const productArgs = prisma.product.update.mock.calls[0][0].data;
      expect(productArgs.averageCost.toString()).toBe("2.5");

      // Pre-merge review gate Q3 substance: a clean receive (no ledger gap)
      // reports an empty gapsDetected, not undefined/missing.
      expect((result as any).gapsDetected).toEqual([]);
    });

    it("still rejects double-receive (RF-084)", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ status: "RECEIVED", receivedDate: new Date("2026-06-02") }),
      );

      await expect(service.receive("bill-1")).rejects.toThrow("Bill already received");
    });

    it("G1: rejects receiving a PAID bill that was already received — status alone lies", async () => {
      // recordPayment overwrites status to PAID; the receipt marker is receivedDate.
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ status: "PAID", receivedDate: new Date("2026-06-02") }),
      );

      await expect(service.receive("bill-1")).rejects.toThrow("Bill already received");
      expect(prisma.stockMovement.create).not.toHaveBeenCalled();
    });

    it("G2: converts a case-priced line (packSize) to pieces + per-piece cost", async () => {
      // 2 cases of 6 @ $12/case → 12 pieces @ $2/piece.
      prisma.vendorBill.findUnique.mockResolvedValueOnce(
        bill({ items: [linkedItem({ qty: D(2), unitCost: D(12), packSize: 6 })] }),
      );
      prisma.product.findFirst.mockResolvedValue({
        currentStock: D(0),
        averageCost: null,
        costingMethod: "AVCO",
      });
      stock.setState((ids) =>
        ids.map((id) => ({
          id,
          ...{
            currentStock: D(0),
            averageCost: null,
            costingMethod: "AVCO",
          },
        })),
      );

      await service.receive("bill-1", undefined, "user-1");

      const movementArgs = prisma.stockMovement.create.mock.calls[0][0].data;
      expect(movementArgs.quantity.toString()).toBe("12");
      expect(movementArgs.unitCost.toString()).toBe("2");
      expect(movementArgs.avgCostAfter.toString()).toBe("2");
      const lotArgs = prisma.stockLot.create.mock.calls[0][0].data;
      expect(lotArgs.qty.toString()).toBe("12");
      expect(lotArgs.unitCost.toString()).toBe("2");
      const productArgs = prisma.product.update.mock.calls[0][0].data;
      expect(productArgs.currentStock.toString()).toBe("12");
      expect(productArgs.averageCost.toString()).toBe("2");
    });

    it("G7: a STANDARD product keeps its cost — averageCost untouched by receive", async () => {
      prisma.vendorBill.findUnique.mockResolvedValueOnce(bill());
      prisma.product.findFirst.mockResolvedValue({
        currentStock: D(10),
        averageCost: D(2),
        costingMethod: "STANDARD",
      });
      stock.setState((ids) =>
        ids.map((id) => ({
          id,
          ...{
            currentStock: D(10),
            averageCost: D(2),
            costingMethod: "STANDARD",
          },
        })),
      );

      await service.receive("bill-1", undefined, "user-1");

      const productArgs = prisma.product.update.mock.calls[0][0].data;
      expect(productArgs.averageCost).toBeUndefined();
      const movementArgs = prisma.stockMovement.create.mock.calls[0][0].data;
      expect(movementArgs.avgCostAfter.toString()).toBe("2"); // snapshot of the kept average
    });

    it("G7: stamps the PURCHASE movement at the bill date (matching the lot)", async () => {
      prisma.vendorBill.findUnique.mockResolvedValueOnce(bill());
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(10), averageCost: D(2) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(10), averageCost: D(2) } })),
      );

      await service.receive("bill-1", undefined, "user-1");

      const movementArgs = prisma.stockMovement.create.mock.calls[0][0].data;
      // B562: the bill date is the accounting date (effectiveAt); createdAt stays write-once.
      expect(movementArgs.effectiveAt).toEqual(new Date("2026-06-01"));
      expect(movementArgs.createdAt).toBeUndefined();
      const lotArgs = prisma.stockLot.create.mock.calls[0][0].data;
      expect(lotArgs.purchaseDate).toEqual(new Date("2026-06-01"));
    });

    it("G7: a backdated bill with later movements triggers the replay repair", async () => {
      prisma.vendorBill.findUnique.mockResolvedValueOnce(bill());
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(10), averageCost: D(2) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(10), averageCost: D(2) } })),
      );
      prisma.stockMovement.count.mockResolvedValue(3); // newer movements exist

      await service.receive("bill-1", undefined, "user-1");

      // throwOnGap:false — a gap on this line must flag it, never abort the
      // whole (possibly multi-line) bill transaction. See B562 tests below.
      // B562 PR-3: the correction a backdated bill causes is referenced RECOMPUTE:BILL:<billId>.
      expect(inventory.recomputeProductInTx).toHaveBeenCalledWith(expect.anything(), "prod-1", {
        throwOnGap: false,
        trigger: "BILL:bill-1",
        performedById: "user-1",
      });
      expect(inventory.fireStockAlerts).toHaveBeenCalledWith(["prod-1"]);
    });

    // ─── B562 follow-up: a gapped line must not abort the whole bill ─────────
    describe("B562 — gapped product on one line of a multi-line bill", () => {
      const cleanItem = linkedItem({
        id: "item-1",
        productId: "prod-clean",
        description: "Flour 25lb",
        qty: D(5),
        unitCost: D(3.5),
        product: { id: "prod-clean", name: "Flour 25lb", currentStock: D(10), averageCost: D(2) },
      });
      const gappedItem = linkedItem({
        id: "item-2",
        productId: "prod-gapped",
        description: "Sugar 50lb",
        qty: D(3),
        unitCost: D(9),
        product: {
          id: "prod-gapped",
          name: "Sugar 50lb",
          currentStock: D(15),
          averageCost: D(7),
        },
      });

      /** Mirrors the REAL recomputeProductInTx contract: throws on a gap
       *  unless throwOnGap:false, in which case it resolves with the gap
       *  report instead (see inventory.service.spec.ts). */
      function mockReplayContract() {
        inventory.recomputeProductInTx.mockImplementation(
          (_tx: unknown, productId: string, opts?: { throwOnGap?: boolean }) => {
            if (productId === "prod-gapped") {
              if (opts?.throwOnGap === false) {
                return Promise.resolve({
                  gapDetected: true,
                  stockDrift: 4,
                  oldAvgCost: 7,
                  newAvgCost: null,
                  movementsBackfilled: 0,
                  hasCostfulHistory: true,
                });
              }
              return Promise.reject(
                new ConflictException({
                  code: "INVENTORY_LEDGER_GAP",
                  message: "gap",
                  productId,
                  name: "Sugar 50lb",
                  stockDrift: 4,
                }),
              );
            }
            return Promise.resolve({
              gapDetected: false,
              stockDrift: 0,
              oldAvgCost: 2,
              newAvgCost: 2.5,
              movementsBackfilled: 2,
              hasCostfulHistory: true,
            });
          },
        );
      }

      beforeEach(() => {
        prisma.vendorBill.findUnique.mockResolvedValueOnce(
          bill({ items: [cleanItem, gappedItem] }),
        );
        prisma.product.findFirst.mockImplementation(({ where }: any) => {
          if (where.id === "prod-gapped") {
            return Promise.resolve({ currentStock: D(15), averageCost: D(7) });
          }
          return Promise.resolve({ currentStock: D(10), averageCost: D(2) });
        });
        prisma.stockMovement.count.mockResolvedValue(1); // both lines look backdated
      });

      it("the bill still succeeds: the clean line is re-costed, the gapped line is received but flagged", async () => {
        mockReplayContract();

        // Resolves (does NOT throw) despite the gapped line — that alone is
        // the headline fix: today this rejects and the whole bill aborts.
        const result = await service.receive("bill-1", undefined, "user-1");

        // Both lines were actually received: movement + lot + product-update
        // fired for each, so quantity landed for the gapped line too.
        expect(prisma.stockMovement.create).toHaveBeenCalledTimes(2);
        expect(prisma.stockLot.create).toHaveBeenCalledTimes(2);
        expect(prisma.product.update).toHaveBeenCalledTimes(2);

        // Q3's substance: the gapped line's own immediate weighted-average
        // bump (real currentStock=15, averageCost=7, +3 @ $9 -> 7.3333) still
        // lands on product.update — only the backdated ledger REPLAY is
        // skipped for it, never the cost update from receiving itself.
        const gappedProductCall = prisma.product.update.mock.calls.find(
          (call: any) => call[0].where.id === "prod-gapped",
        );
        expect(gappedProductCall[0].data.averageCost.toString()).toBe("7.3333");

        // The clean product's replay ran and reported no gap — its cost
        // history WAS safely recomputed.
        expect(inventory.recomputeProductInTx).toHaveBeenCalledWith(
          expect.anything(),
          "prod-clean",
          expect.objectContaining({ throwOnGap: false, trigger: "BILL:bill-1" }),
        );
        // The gapped product's replay was also attempted non-throwing...
        expect(inventory.recomputeProductInTx).toHaveBeenCalledWith(
          expect.anything(),
          "prod-gapped",
          expect.objectContaining({ throwOnGap: false, trigger: "BILL:bill-1" }),
        );
        // ...and it alone is reported, same per-line shape as recomputeCosts's gapsDetected.
        expect((result as any).gapsDetected).toEqual([
          { productId: "prod-gapped", name: "Sugar 50lb", stockDrift: 4 },
        ]);

        // Both products were still restocked (low-stock alerts fire for both).
        expect(inventory.fireStockAlerts).toHaveBeenCalledWith(
          expect.arrayContaining(["prod-clean", "prod-gapped"]),
        );
      });

      it("W-1483: an unplaceable landed-cost charge is no gap; it is listed under landedCostUnplaceable", async () => {
        inventory.recomputeProductInTx.mockImplementation((_tx: unknown, productId: string) =>
          Promise.resolve(
            productId === "prod-gapped"
              ? { gapDetected: false, stockDrift: 0, landedCostUnplaceable: true }
              : { gapDetected: false, stockDrift: 0, landedCostUnplaceable: false },
          ),
        );

        const result: any = await service.receive("bill-1", undefined, "user-1");

        expect(result.gapsDetected).toEqual([]);
        expect(result.landedCostUnplaceable).toEqual([
          { productId: "prod-gapped", name: "Sugar 50lb" },
        ]);
      });
    });

    it("G3: partial receive applies only the requested quantity and marks PARTIAL", async () => {
      // 2 of 5 cases (pack 6) arrive: 12 pieces @ $2/piece; the line records 2.
      prisma.vendorBill.findUnique.mockResolvedValueOnce(
        bill({
          items: [linkedItem({ qty: D(5), unitCost: D(12), packSize: 6, qtyReceived: null })],
        }),
      );
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(0), averageCost: null });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(0), averageCost: null } })),
      );

      await service.receive("bill-1", { items: [{ itemId: "item-1", qty: 2 }] }, "user-1");

      const movementArgs = prisma.stockMovement.create.mock.calls[0][0].data;
      expect(movementArgs.quantity.toString()).toBe("12");
      expect(movementArgs.unitCost.toString()).toBe("2");
      const billArgs = prisma.vendorBill.update.mock.calls[0][0].data;
      expect(billArgs.status).toBe("PARTIAL");
      expect(billArgs.receivedDate).toBeInstanceOf(Date);
      // Nested through the parent — items have null tenantId (nested create),
      // so a direct scoped vendorBillItem.update would miss them.
      expect(billArgs.items.update).toEqual([
        { where: { id: "item-1" }, data: { qtyReceived: D("2") } },
      ]);
    });

    it("G3: a top-up receives the remainder, completes the bill, and keeps the first receipt date", async () => {
      const firstReceipt = new Date("2026-06-02");
      prisma.vendorBill.findUnique.mockResolvedValueOnce(
        bill({
          status: "PARTIAL",
          receivedDate: firstReceipt,
          items: [linkedItem({ qty: D(10), qtyReceived: D(4) })],
        }),
      );
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(4), averageCost: D(3.5) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(4), averageCost: D(3.5) } })),
      );

      await service.receive("bill-1", undefined, "user-1");

      const movementArgs = prisma.stockMovement.create.mock.calls[0][0].data;
      expect(movementArgs.quantity.toString()).toBe("6");
      const billArgs = prisma.vendorBill.update.mock.calls[0][0].data;
      expect(billArgs.status).toBe("RECEIVED");
      expect(billArgs.receivedDate).toBe(firstReceipt);
      expect(billArgs.items.update).toEqual([
        { where: { id: "item-1" }, data: { qtyReceived: D("10") } },
      ]);
    });

    it("G3: rejects receiving more than the outstanding quantity", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({
          status: "PARTIAL",
          receivedDate: new Date("2026-06-02"),
          items: [linkedItem({ qty: D(10), qtyReceived: D(4) })],
        }),
      );

      await expect(
        service.receive("bill-1", { items: [{ itemId: "item-1", qty: 7 }] }),
      ).rejects.toThrow(/exceeds the 6/);
      expect(prisma.stockMovement.create).not.toHaveBeenCalled();
    });

    it("G3: a fully-topped-up bill rejects another receive", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({
          status: "RECEIVED",
          receivedDate: new Date("2026-06-02"),
          items: [linkedItem({ qty: D(10), qtyReceived: D(10) })],
        }),
      );

      await expect(service.receive("bill-1")).rejects.toThrow("Bill already received");
    });

    // ── B743: PACK_SIZE_UNKNOWN gate, DARK by default ──────────────────────────
    describe("B743 — PACK_SIZE_UNKNOWN (dark by default)", () => {
      const boxedItem = (overrides: Record<string, unknown> = {}) =>
        linkedItem({
          qty: D(2),
          unitCost: D(125.9),
          packSize: null,
          product: {
            id: "prod-1",
            name: "Flour 25lb",
            currentStock: D(0),
            averageCost: null,
            unitsPerBox: 10,
          },
          ...overrides,
        });

      afterEach(() => {
        delete process.env.PACK_SIZE_GATE_ENFORCED;
      });

      it("repro (dark): qty 2, unitCost 125.90, packSize null, product pack 10 — posts 2 pieces at 125.90 each, TODAY's silent wrong value, on purpose while dark", async () => {
        prisma.vendorBill.findUnique.mockResolvedValueOnce(bill({ items: [boxedItem()] }));
        prisma.product.findFirst.mockResolvedValue({
          currentStock: D(0),
          averageCost: null,
          costingMethod: "AVCO",
        });
        stock.setState((ids) =>
          ids.map((id) => ({
            id,
            ...{
              currentStock: D(0),
              averageCost: null,
              costingMethod: "AVCO",
            },
          })),
        );

        await service.receive("bill-1", undefined, "user-1");

        const movementArgs = prisma.stockMovement.create.mock.calls[0][0].data;
        expect(movementArgs.quantity.toString()).toBe("2");
        expect(movementArgs.unitCost.toString()).toBe("125.9");
      });

      it("Opus review finding 5: PACK_SIZE_GATE_ENFORCED=on alone never refuses — PACK_SIZE_GATE_READY_FOR_ENFORCEMENT stays false until PR D's reviewed diff flips it", async () => {
        // Before the code-constant requirement landed, this env var alone
        // threw PACK_SIZE_UNKNOWN and posted nothing (see pack-size-gate.ts's
        // review comment: an env-var-only switch is exactly the shape that
        // caused a PLAN_FLAG_ENFORCEMENT P0 in production). Now it posts
        // through exactly like dark mode, and still logs the would-deny (see
        // the Logger.prototype.warn spy test below).
        process.env.PACK_SIZE_GATE_ENFORCED = "on";
        prisma.vendorBill.findUnique.mockResolvedValueOnce(bill({ items: [boxedItem()] }));
        prisma.product.findFirst.mockResolvedValue({
          currentStock: D(0),
          averageCost: null,
          costingMethod: "AVCO",
        });
        stock.setState((ids) =>
          ids.map((id) => ({
            id,
            ...{
              currentStock: D(0),
              averageCost: null,
              costingMethod: "AVCO",
            },
          })),
        );

        await service.receive("bill-1", undefined, "user-1");

        const movementArgs = prisma.stockMovement.create.mock.calls[0][0].data;
        expect(movementArgs.quantity.toString()).toBe("2");
        expect(movementArgs.unitCost.toString()).toBe("125.9");
      });

      it("Opus review finding 2: the dark would-deny log fires (Logger.prototype.warn spy) with path, bill, tenant, and the product's own pack hint", async () => {
        const warnSpy = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
        try {
          prisma.vendorBill.findUnique.mockResolvedValueOnce(bill({ items: [boxedItem()] }));
          prisma.product.findFirst.mockResolvedValue({
            currentStock: D(0),
            averageCost: null,
            costingMethod: "AVCO",
          });
          stock.setState((ids) =>
            ids.map((id) => ({
              id,
              ...{
                currentStock: D(0),
                averageCost: null,
                costingMethod: "AVCO",
              },
            })),
          );

          await service.receive("bill-1", undefined, "user-1");

          const call = warnSpy.mock.calls.find(([msg]) =>
            String(msg).includes("PACK_SIZE_UNKNOWN"),
          );
          expect(call).toBeDefined();
          const message = String(call![0]);
          expect(message).toContain("path=receive");
          expect(message).toContain("bill=bill-1(BILL-2026-0001)");
          expect(message).toContain("lines=1");
          expect(message).toContain("prod-1:pack=10");
        } finally {
          warnSpy.mockRestore();
        }
      });

      it("enforced + acknowledgePackSizeUnknown: posts through exactly like dark mode", async () => {
        process.env.PACK_SIZE_GATE_ENFORCED = "on";
        prisma.vendorBill.findUnique.mockResolvedValueOnce(bill({ items: [boxedItem()] }));
        prisma.product.findFirst.mockResolvedValue({
          currentStock: D(0),
          averageCost: null,
          costingMethod: "AVCO",
        });
        stock.setState((ids) =>
          ids.map((id) => ({
            id,
            ...{
              currentStock: D(0),
              averageCost: null,
              costingMethod: "AVCO",
            },
          })),
        );

        await service.receive("bill-1", { acknowledgePackSizeUnknown: true }, "user-1");

        expect(prisma.stockMovement.create).toHaveBeenCalledTimes(1);
      });

      it("enforced: a stated pack (packSize 10) never trips the gate", async () => {
        process.env.PACK_SIZE_GATE_ENFORCED = "on";
        prisma.vendorBill.findUnique.mockResolvedValueOnce(
          bill({ items: [boxedItem({ packSize: 10 })] }),
        );
        prisma.product.findFirst.mockResolvedValue({
          currentStock: D(0),
          averageCost: null,
          costingMethod: "AVCO",
        });
        stock.setState((ids) =>
          ids.map((id) => ({
            id,
            ...{
              currentStock: D(0),
              averageCost: null,
              costingMethod: "AVCO",
            },
          })),
        );

        await service.receive("bill-1", undefined, "user-1");

        expect(prisma.stockMovement.create).toHaveBeenCalledTimes(1);
      });

      it("enforced: a product with NO pack ladder never trips the gate — today's loose-piece line is unaffected", async () => {
        process.env.PACK_SIZE_GATE_ENFORCED = "on";
        prisma.vendorBill.findUnique.mockResolvedValueOnce(
          bill({
            items: [
              linkedItem({
                packSize: null,
                product: { id: "prod-1", name: "Napkins", currentStock: D(0), averageCost: null },
              }),
            ],
          }),
        );
        prisma.product.findFirst.mockResolvedValue({
          currentStock: D(0),
          averageCost: null,
          costingMethod: "AVCO",
        });
        stock.setState((ids) =>
          ids.map((id) => ({
            id,
            ...{
              currentStock: D(0),
              averageCost: null,
              costingMethod: "AVCO",
            },
          })),
        );

        await service.receive("bill-1", undefined, "user-1");

        expect(prisma.stockMovement.create).toHaveBeenCalledTimes(1);
      });

      it("a units_v1 ProductUnit ladder alone (no unitsPerBox) also trips the gate (dark: logs, still posts)", async () => {
        // Opus review finding 5: PACK_SIZE_GATE_ENFORCED alone can no longer
        // throw (see the finding-5 test above) — this now pins that the
        // SERVICE still correctly wires a ProductUnit-ladder-only ambiguous
        // line into the gate at all (classification itself is covered
        // directly in bill-line-pack.spec.ts), observable via the dark log.
        const warnSpy = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
        try {
          prisma.vendorBill.findUnique.mockResolvedValueOnce(
            bill({
              items: [
                boxedItem({
                  product: {
                    id: "prod-1",
                    name: "Flour 25lb",
                    currentStock: D(0),
                    averageCost: null,
                    unitsPerBox: null,
                    units: [{ factorToBase: 24 }],
                  },
                }),
              ],
            }),
          );
          prisma.product.findFirst.mockResolvedValue({
            currentStock: D(0),
            averageCost: null,
            costingMethod: "AVCO",
          });
          stock.setState((ids) =>
            ids.map((id) => ({
              id,
              ...{
                currentStock: D(0),
                averageCost: null,
                costingMethod: "AVCO",
              },
            })),
          );

          await service.receive("bill-1", undefined, "user-1");

          const call = warnSpy.mock.calls.find(([msg]) =>
            String(msg).includes("PACK_SIZE_UNKNOWN"),
          );
          expect(call).toBeDefined();
          expect(prisma.stockMovement.create).toHaveBeenCalledTimes(1);
        } finally {
          warnSpy.mockRestore();
        }
      });

      it("enforced: a line already partly received (top-up) is never re-asked", async () => {
        process.env.PACK_SIZE_GATE_ENFORCED = "on";
        prisma.vendorBill.findUnique.mockResolvedValueOnce(
          bill({
            status: "PARTIAL",
            receivedDate: new Date("2026-06-02"),
            items: [boxedItem({ qty: D(10), qtyReceived: D(4) })],
          }),
        );
        prisma.product.findFirst.mockResolvedValue({
          currentStock: D(0),
          averageCost: null,
          costingMethod: "AVCO",
        });
        stock.setState((ids) =>
          ids.map((id) => ({
            id,
            ...{
              currentStock: D(0),
              averageCost: null,
              costingMethod: "AVCO",
            },
          })),
        );

        await service.receive("bill-1", undefined, "user-1");

        expect(prisma.stockMovement.create).toHaveBeenCalledTimes(1);
      });

      it("enforced: a PO-linked bill never trips the gate — receive() posts no stock for it at all", async () => {
        process.env.PACK_SIZE_GATE_ENFORCED = "on";
        prisma.vendorBill.findUnique.mockResolvedValueOnce(
          bill({ purchaseOrderId: "po-1", items: [boxedItem()] }),
        );

        // Guard (e): a PO-linked bill's stock moves through the PO's own
        // receive, never here — so it must never trip a PACK_SIZE_UNKNOWN 409.
        await expect(service.receive("bill-1", undefined, "user-1")).resolves.toBeDefined();
        expect(prisma.stockMovement.create).not.toHaveBeenCalled();
      });
    });
  });

  // ─── revertToDraft ──────────────────────────────────────────────────────────

  describe("revertToDraft", () => {
    it("restores the prior average exactly", async () => {
      // Product is at 15 @ 2.50 after receiving 5 @ 3.50 — reverting must yield 2.00
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ status: "RECEIVED", receivedDate: new Date("2026-06-02") }),
      );
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(15), averageCost: D(2.5) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(15), averageCost: D(2.5) } })),
      );
      prisma.stockLot.findMany.mockResolvedValue([]);
      receiptRows(prisma, [{ qty: D(5) }]);

      await service.revertToDraft("bill-1");

      const productArgs = prisma.product.update.mock.calls[0][0].data;
      expect(productArgs.averageCost.toString()).toBe("2");
      expect(productArgs.currentStock.toString()).toBe("10");
    });

    it("row 647: a STANDARD product keeps its operator-set cost through a revert", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ status: "RECEIVED", receivedDate: new Date("2026-06-02") }),
      );
      prisma.product.findFirst.mockResolvedValue({
        currentStock: D(15),
        averageCost: D(2.5),
        costingMethod: "STANDARD",
      });
      stock.setState((ids) =>
        ids.map((id) => ({
          id,
          ...{
            currentStock: D(15),
            averageCost: D(2.5),
            costingMethod: "STANDARD",
          },
        })),
      );
      prisma.stockLot.findMany.mockResolvedValue([]);
      receiptRows(prisma, [{ qty: D(5) }]);

      await service.revertToDraft("bill-1");

      const productArgs = prisma.product.update.mock.calls[0][0].data;
      expect(productArgs.averageCost).toBeUndefined();
      expect(productArgs.currentStock.toString()).toBe("10");
    });

    it("KEEPS the average when the revert empties stock (no more zeroing)", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ status: "RECEIVED", receivedDate: new Date("2026-06-02") }),
      );
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(5), averageCost: D(3.5) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(5), averageCost: D(3.5) } })),
      );
      prisma.stockLot.findMany.mockResolvedValue([]);
      receiptRows(prisma, [{ qty: D(5) }]);

      await service.revertToDraft("bill-1");

      const productArgs = prisma.product.update.mock.calls[0][0].data;
      expect(productArgs.averageCost).toBeUndefined();
      expect(productArgs.currentStock.toString()).toBe("0");
    });

    it("deletes untouched lots and zeroes partially-consumed ones", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ status: "RECEIVED", receivedDate: new Date("2026-06-02") }),
      );
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(15), averageCost: D(2.5) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(15), averageCost: D(2.5) } })),
      );
      // Two receipt rows (a top-up), each with its own lot matched by the row's full tuple.
      receiptRows(prisma, [{ qty: D(2) }, { qty: D(3) }]);
      prisma.stockLot.findMany
        .mockResolvedValueOnce([{ id: "lot-1", qty: D(2), remainingQty: D(2), notes: null }])
        .mockResolvedValueOnce([{ id: "lot-2", qty: D(3), remainingQty: D(1), notes: null }]);

      await service.revertToDraft("bill-1");

      expect(prisma.stockLot.delete).toHaveBeenCalledWith({ where: { id: "lot-1" } });
      expect(prisma.stockLot.update).toHaveBeenCalledWith({
        where: { id: "lot-2" },
        data: expect.objectContaining({ remainingQty: 0 }),
      });
    });

    it("G1: refuses to revert a PARTIAL bill that was never received (payment-only status)", async () => {
      // recordPayment can set PARTIAL on a DRAFT bill; reversing would drain
      // stock that was never added.
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ status: "PARTIAL", receivedDate: null }),
      );

      await expect(service.revertToDraft("bill-1")).rejects.toThrow("never received");
      expect(prisma.product.update).not.toHaveBeenCalled();
      expect(prisma.stockMovement.deleteMany).not.toHaveBeenCalled();
    });

    it("B846: never deletes a StockMovement — it appends one signed reversal row per receipt row", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ status: "RECEIVED", receivedDate: new Date("2026-06-02") }),
      );
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(15), averageCost: D(2.5) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(15), averageCost: D(2.5) } })),
      );
      prisma.stockLot.findMany.mockResolvedValue([]);
      receiptRows(prisma, [{ qty: D(5) }]);

      await service.revertToDraft("bill-1", "user-9");

      expect(prisma.stockMovement.deleteMany).not.toHaveBeenCalled();
      expect(prisma.stockMovement.create).toHaveBeenCalledTimes(1);
      expect(prisma.stockMovement.create.mock.calls[0][0].data).toMatchObject({
        type: "PURCHASE",
        quantity: D(-5),
        unitCost: D(3.5),
        reference: "BILL-2026-0001",
        notes: "BILL_REVERTED — reverses mv-1",
        performedById: "user-9",
        effectiveAt: new Date("2026-06-01"),
      });
    });

    it("G2: reverses a case-priced line in the SAME converted denomination", async () => {
      // Received as 12 pieces (2 cases × 6); revert must decrement 12, not 2.
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({
          status: "RECEIVED",
          receivedDate: new Date("2026-06-02"),
          items: [linkedItem({ qty: D(2), unitCost: D(12), packSize: 6 })],
        }),
      );
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(12), averageCost: D(2) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(12), averageCost: D(2) } })),
      );
      prisma.stockLot.findMany.mockResolvedValue([]);
      receiptRows(prisma, [{ qty: D(12), unitCost: D(2) }]);

      await service.revertToDraft("bill-1");

      const productArgs = prisma.product.update.mock.calls[0][0].data;
      expect(productArgs.currentStock.toString()).toBe("0");
    });

    it("G3: reverting a partially received bill reverses only what arrived", async () => {
      // 4 of 10 received — the revert must decrement 4, not 10, and clear the tracking.
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({
          status: "PARTIAL",
          receivedDate: new Date("2026-06-02"),
          items: [linkedItem({ qty: D(10), qtyReceived: D(4) })],
        }),
      );
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(14), averageCost: D(2.5) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(14), averageCost: D(2.5) } })),
      );
      prisma.stockLot.findMany.mockResolvedValue([]);
      receiptRows(prisma, [{ qty: D(4) }]);

      await service.revertToDraft("bill-1");

      const productArgs = prisma.product.update.mock.calls[0][0].data;
      expect(productArgs.currentStock.toString()).toBe("10");
      const billArgs = prisma.vendorBill.update.mock.calls[0][0].data;
      expect(billArgs.items).toEqual({
        updateMany: { where: {}, data: { qtyReceived: null } },
      });
    });
  });

  // ─── voidBill ───────────────────────────────────────────────────────────────

  describe("voidBill", () => {
    it("appends a costed signed PURCHASE reversal with snapshots and keeps avg on stock-empty", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ status: "RECEIVED", receivedDate: new Date("2026-06-02") }),
      );
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(5), averageCost: D(3.5) });
      stock.setState((ids) =>
        ids.map((id) => ({ id, ...{ currentStock: D(5), averageCost: D(3.5) } })),
      );
      prisma.stockLot.findMany.mockResolvedValue([]);
      receiptRows(prisma, [{ qty: D(5) }]);

      await service.voidBill("bill-1", "user-1");

      // B846 sibling: PURCHASE (what the tobacco filing sums), dated at the receipt, paired by note.
      const movementArgs = prisma.stockMovement.create.mock.calls[0][0].data;
      expect(movementArgs.type).toBe("PURCHASE");
      expect(movementArgs.notes).toBe("BILL_REVERTED — reverses mv-1");
      expect(movementArgs.effectiveAt).toEqual(new Date("2026-06-01"));
      expect(movementArgs.quantity.toString()).toBe("-5");
      expect(movementArgs.unitCost.toString()).toBe("3.5");
      // Reversal empties stock → average carried forward, not zeroed
      expect(movementArgs.avgCostAfter.toString()).toBe("3.5");
      expect(movementArgs.stockAfter.toString()).toBe("0");
      expect(movementArgs.performedById).toBe("user-1");

      const productArgs = prisma.product.update.mock.calls[0][0].data;
      expect(productArgs.averageCost).toBeUndefined();
    });

    it("row 647: a STANDARD product keeps its operator-set cost through a void (receive never moved it)", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ status: "RECEIVED", receivedDate: new Date("2026-06-02") }),
      );
      // 15 on hand at an operator-set 2.50: an average reversal would write (15 * 2.5 - 5 * 3.5) / 10 = 2.
      prisma.product.findFirst.mockResolvedValue({
        currentStock: D(15),
        averageCost: D(2.5),
        costingMethod: "STANDARD",
      });
      stock.setState((ids) =>
        ids.map((id) => ({
          id,
          ...{
            currentStock: D(15),
            averageCost: D(2.5),
            costingMethod: "STANDARD",
          },
        })),
      );
      prisma.stockLot.findMany.mockResolvedValue([]);
      receiptRows(prisma, [{ qty: D(5) }]);

      await service.voidBill("bill-1", "user-1");

      const productArgs = prisma.product.update.mock.calls[0][0].data;
      expect(productArgs.averageCost).toBeUndefined();
      expect(productArgs.currentStock.toString()).toBe("10");
      // The reversing row records the unchanged average, not a reversed one.
      expect(prisma.stockMovement.create.mock.calls[0][0].data.avgCostAfter.toString()).toBe("2.5");
    });

    it("G1: voiding a PAID-but-never-received bill skips the stock reversal", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(bill({ status: "PAID", receivedDate: null }));

      await service.voidBill("bill-1", "user-1");

      expect(prisma.stockMovement.create).not.toHaveBeenCalled();
      expect(prisma.product.update).not.toHaveBeenCalled();
      // The bill itself still gets voided.
      expect(prisma.vendorBill.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "VOID" }) }),
      );
    });
  });

  // ─── findAll needsMapping ───────────────────────────────────────────────────

  describe("findAll", () => {
    it("always returns needsMappingCount in meta", async () => {
      prisma.vendorBill.findMany.mockResolvedValue([]);
      prisma.vendorBill.count.mockResolvedValueOnce(0).mockResolvedValueOnce(3);

      const result = await service.findAll();

      expect(result.meta.needsMappingCount).toBe(3);
      expect(prisma.vendorBill.count).toHaveBeenCalledWith({
        where: {
          status: "DRAFT",
          OR: [{ items: { none: {} } }, { items: { some: { productId: null } } }],
        },
      });
    });

    it("W-2855: an older bill shows the supplier's number kept in its notes, and the PO number is read", async () => {
      prisma.vendorBill.findMany.mockResolvedValue([
        bill({ supplierInvoiceNumber: null, notes: "Batch import — Supplier invoice #INV1001" }),
        bill({
          supplierInvoiceNumber: "INV2002",
          notes: "Batch import — Supplier invoice #INV1001",
        }),
        bill({ supplierInvoiceNumber: null, notes: "called the driver" }),
      ]);

      const result = await service.findAll();

      expect(result.data.map((b: any) => b.supplierInvoiceNumber)).toEqual([
        "INV1001",
        "INV2002",
        null,
      ]);
      expect(prisma.vendorBill.findMany.mock.calls[0][0].include.purchaseOrder).toEqual({
        select: { id: true, poNumber: true },
      });
    });

    it("filters to DRAFT bills with missing/unlinked items when needsMapping is set", async () => {
      prisma.vendorBill.findMany.mockResolvedValue([]);

      await service.findAll(undefined, undefined, undefined, undefined, undefined, 1, 20, true);

      const where = prisma.vendorBill.findMany.mock.calls[0][0].where;
      expect(where.status).toBe("DRAFT");
      expect(where.AND).toEqual([
        { OR: [{ items: { none: {} } }, { items: { some: { productId: null } } }] },
      ]);
    });
  });

  // ─── create ─────────────────────────────────────────────────────────────────

  describe("create", () => {
    beforeEach(() => {
      prisma.supplier.findMany.mockResolvedValue([{ id: "sup-1" }]); // the supplier is this tenant's
      prisma.vendorBill.findFirst.mockResolvedValue(null); // nextBillNumber
      prisma.vendorBill.create.mockResolvedValue(bill());
    });

    it("rejects a reference from another business (no bill written)", async () => {
      prisma.supplier.findMany.mockResolvedValue([]); // not this tenant's supplier
      await expect(
        service.create({ supplierId: "other-biz-supplier", items: [], totalOwed: 5 }),
      ).rejects.toThrow(/not found/i);
      expect(prisma.vendorBill.create).not.toHaveBeenCalled();
    });

    it("B1236: refuses with missingProductIds when the catalog read returns fewer ids than the lines name, and writes nothing", async () => {
      // mockImplementation, not mockResolvedValue: the mock default echoes id-only reads (681); this test needs the read itself short
      prisma.product.findMany.mockImplementation(async () => [{ id: "prod-1" }]);
      const items = [
        { productId: "prod-1", description: "ok", qty: 1, unitCost: 1 },
        { productId: "prod-2", description: "missing", qty: 1, unitCost: 1 },
        { productId: "prod-2", description: "missing again", qty: 1, unitCost: 1 },
      ];

      const err: any = await service.create({ requireSupplier: false, items }).then(
        () => null,
        (e) => e,
      );

      expect(err).toBeInstanceOf(NotFoundException);
      expect(err.getResponse()).toMatchObject({ missingProductIds: ["prod-2"] });
      expect(prisma.vendorBill.create).not.toHaveBeenCalled();
    });

    it("rounds totalOwed computed from items (no float artifacts)", async () => {
      await service.create({
        requireSupplier: false,
        items: [
          { description: "A", qty: 3, unitCost: 0.1 },
          { description: "B", qty: 1, unitCost: 0.2 },
        ],
      });

      // 3×0.1 + 0.2 = 0.5000000000000001 unrounded — must be written as 0.5
      const data = prisma.vendorBill.create.mock.calls[0][0].data;
      expect(data.totalOwed).toBe(0.5);
    });

    it("folds taxAmount into totalOwed (scanned supplier invoices carry sales tax)", async () => {
      await service.create({
        requireSupplier: false,
        taxAmount: 5.999,
        items: [{ description: "A", qty: 3, unitCost: 1.4849 }],
      });

      // 3×1.4849 = 4.4547; + 5.999 = 10.4537 → rounded to cents
      const data = prisma.vendorBill.create.mock.calls[0][0].data;
      expect(data.totalOwed).toBe(10.45);
    });

    it("ignores a missing/garbage taxAmount", async () => {
      await service.create({
        requireSupplier: false,
        taxAmount: "not-a-number",
        items: [{ description: "A", qty: 2, unitCost: 10 }],
      });

      const data = prisma.vendorBill.create.mock.calls[0][0].data;
      expect(data.totalOwed).toBe(20);
    });

    it("persists tax and subtotal as rounded columns without changing totalOwed", async () => {
      await service.create({
        requireSupplier: false,
        taxAmount: 5.999,
        subtotal: 4.4547,
        items: [{ description: "A", qty: 3, unitCost: 1.4849 }],
      });

      const data = prisma.vendorBill.create.mock.calls[0][0].data;
      expect(data.totalOwed).toBe(10.45);
      expect(data.taxAmount.toString()).toBe("6");
      expect(data.subtotal.toString()).toBe("4.45");
    });

    it("leaves tax and subtotal null rather than zero when the client sent neither", async () => {
      await service.create({
        requireSupplier: false,
        items: [{ description: "A", qty: 1, unitCost: 10 }],
      });

      const data = prisma.vendorBill.create.mock.calls[0][0].data;
      expect(data.taxAmount).toBeNull();
      expect(data.subtotal).toBeNull();
    });

    it("keeps the per-line sku, packSize and lineTotal the scan read", async () => {
      await service.create({
        requireSupplier: false,
        items: [
          { description: "A", qty: 2, unitCost: 3.5, sku: "AB-12", packSize: 24, lineTotal: 7 },
          { description: "B", qty: 1, unitCost: 4 },
        ],
      });

      const items = prisma.vendorBill.create.mock.calls[0][0].data.items.createMany.data;
      expect(items[0]).toMatchObject({ sku: "AB-12", packSize: 24 });
      expect(items[0].lineTotal.toString()).toBe("7");
      expect(items[1]).toMatchObject({ sku: null, packSize: null, lineTotal: null });
    });

    // ── B710: a scan backs at most one live bill; the claim is in the bill's transaction ──
    describe("create — claiming the originating scan (B710)", () => {
      const post = () =>
        service.create({
          requireSupplier: false,
          scanId: "scan-5",
          items: [{ description: "A", qty: 1, unitCost: 10 }],
        });

      /** Records whether each scan claim ran INSIDE tenantTransaction. */
      const trackTx = () => {
        const run = prisma.tenantTransaction.getMockImplementation()!;
        const inTx: boolean[] = [];
        let open = false;
        prisma.tenantTransaction.mockImplementation(async (fn: any) => {
          open = true;
          try {
            return await run(fn);
          } finally {
            open = false;
          }
        });
        invoiceScan.updateMany.mockImplementation(async () => {
          inTx.push(open);
          return { count: 1 };
        });
        return inTx;
      };

      it("claims a fresh scan with a guarded update inside the bill's transaction", async () => {
        prisma.vendorBill.create.mockResolvedValue(bill({ id: "bill-77" }));
        const inTx = trackTx();

        await post();

        expect(invoiceScan.updateMany).toHaveBeenCalledWith({
          where: { id: "scan-5", OR: [{ status: { not: "POSTED" } }, { vendorBillId: null }] },
          data: { status: "POSTED", vendorBillId: "bill-77" },
        });
        expect(inTx).toEqual([true]);
      });

      it("REG-B710: a second post of a scan whose bill is live is refused, not a second bill", async () => {
        invoiceScan.updateMany.mockResolvedValue({ count: 0 });
        invoiceScan.findFirst.mockResolvedValue({
          vendorBillId: "bill-1",
          vendorBill: { billNumber: "BILL-2026-0001", status: "DRAFT" },
        });

        await expect(post()).rejects.toMatchObject({
          response: {
            code: "SCAN_ALREADY_POSTED",
            vendorBillId: "bill-1",
            billNumber: "BILL-2026-0001",
          },
        });
      });

      it("PIN: a scan whose bill was VOIDed can be posted again (compare-and-swap on the void bill)", async () => {
        prisma.vendorBill.create.mockResolvedValue(bill({ id: "bill-78" }));
        invoiceScan.updateMany
          .mockResolvedValueOnce({ count: 0 })
          .mockResolvedValueOnce({ count: 1 });
        invoiceScan.findFirst.mockResolvedValue({
          vendorBillId: "bill-old",
          vendorBill: { billNumber: "BILL-2026-0003", status: "VOID" },
        });

        await expect(post()).resolves.toMatchObject({ id: "bill-78" });
        expect(invoiceScan.updateMany).toHaveBeenLastCalledWith({
          where: { id: "scan-5", status: "POSTED", vendorBillId: "bill-old" },
          data: { status: "POSTED", vendorBillId: "bill-78" },
        });
      });

      it("PIN: the loser of two concurrent re-posts after a void is refused", async () => {
        invoiceScan.updateMany.mockResolvedValue({ count: 0 });
        invoiceScan.findFirst.mockResolvedValue({
          vendorBillId: "bill-old",
          vendorBill: { billNumber: "BILL-2026-0003", status: "VOID" },
        });

        await expect(post()).rejects.toMatchObject({
          response: { code: "SCAN_ALREADY_POSTED" },
        });
      });

      it("PIN: a bad or foreign scanId still never fails the bill (kept, unlinked)", async () => {
        invoiceScan.updateMany.mockResolvedValue({ count: 0 });
        invoiceScan.findFirst.mockResolvedValue(null);

        await expect(post()).resolves.toMatchObject({ id: "bill-1" });
      });

      it("PIN: a claim that errors fails the post; it cannot prove this is not a second one", async () => {
        invoiceScan.updateMany.mockRejectedValue(new Error("scan gone"));

        await expect(post()).rejects.toThrow("scan gone");
      });
    });

    // ── B743: raising a PO from the bill's own lines becomes the stock-mover ──
    describe("create — raising a PO from the bill (B743 PACK_SIZE_UNKNOWN, dark by default)", () => {
      const raiseDto = (overrides: Record<string, unknown> = {}) => ({
        supplierId: "sup-1",
        createPurchaseOrder: true,
        items: [{ productId: "prod-1", description: "Flour 25lb", qty: 2, unitCost: 125.9 }],
        ...overrides,
      });

      afterEach(() => {
        delete process.env.PACK_SIZE_GATE_ENFORCED;
      });

      it("repro (dark): raises the PO with the piece-basis unaffected — TODAY's silent wrong value, on purpose while dark", async () => {
        prisma.product.findMany.mockResolvedValue([
          { id: "prod-1", name: "Flour 25lb", unitsPerBox: 10, units: [] },
        ]);

        await service.create(raiseDto());

        const lines = inventory.createDraftPurchaseOrderInTx.mock.calls[0][1].lines;
        expect(lines[0].qtyOrdered.toString()).toBe("2");
        expect(lines[0].unitCost.toString()).toBe("125.9");
      });

      it("Opus review finding 5: PACK_SIZE_GATE_ENFORCED=on alone never refuses raising the PO — the code constant stays false until PR D", async () => {
        process.env.PACK_SIZE_GATE_ENFORCED = "on";
        prisma.product.findMany.mockResolvedValue([
          { id: "prod-1", name: "Flour 25lb", unitsPerBox: 10, units: [] },
        ]);

        // Raises the PO exactly like dark mode — see the finding-5 receive()
        // test above for the same code-constant reasoning.
        await service.create(raiseDto());

        const lines = inventory.createDraftPurchaseOrderInTx.mock.calls[0][1].lines;
        expect(lines[0].qtyOrdered.toString()).toBe("2");
      });

      it("Opus review finding 2: the dark would-deny log fires for the raise-PO path (path=raise-po, bill=new before the bill exists)", async () => {
        const warnSpy = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
        try {
          prisma.product.findMany.mockResolvedValue([
            { id: "prod-1", name: "Flour 25lb", unitsPerBox: 10, units: [] },
          ]);

          await service.create(raiseDto());

          const call = warnSpy.mock.calls.find(([msg]) =>
            String(msg).includes("PACK_SIZE_UNKNOWN"),
          );
          expect(call).toBeDefined();
          const message = String(call![0]);
          expect(message).toContain("path=raise-po");
          expect(message).toContain("bill=new");
          expect(message).toContain("prod-1:pack=10");
        } finally {
          warnSpy.mockRestore();
        }
      });

      it("enforced + acknowledgePackSizeUnknown: raises the PO through exactly like dark mode", async () => {
        process.env.PACK_SIZE_GATE_ENFORCED = "on";
        prisma.product.findMany.mockResolvedValue([
          { id: "prod-1", name: "Flour 25lb", unitsPerBox: 10, units: [] },
        ]);

        await service.create(raiseDto({ acknowledgePackSizeUnknown: true }));

        expect(inventory.createDraftPurchaseOrderInTx).toHaveBeenCalledTimes(1);
      });

      it("enforced: a stated pack never trips the gate", async () => {
        process.env.PACK_SIZE_GATE_ENFORCED = "on";
        prisma.product.findMany.mockResolvedValue([
          { id: "prod-1", name: "Flour 25lb", unitsPerBox: 10, units: [] },
        ]);

        await service.create(
          raiseDto({ items: [{ productId: "prod-1", qty: 2, unitCost: 125.9, packSize: 10 }] }),
        );

        expect(inventory.createDraftPurchaseOrderInTx).toHaveBeenCalledTimes(1);
      });

      it("enforced: a product with no pack ladder never trips the gate", async () => {
        process.env.PACK_SIZE_GATE_ENFORCED = "on";
        prisma.product.findMany.mockResolvedValue([
          { id: "prod-1", name: "Napkins", unitsPerBox: null, units: [] },
        ]);

        await service.create(raiseDto());

        expect(inventory.createDraftPurchaseOrderInTx).toHaveBeenCalledTimes(1);
      });
    });
  });

  // ─── duplicate guard ────────────────────────────────────────────────────────

  describe("create — duplicate guard", () => {
    beforeEach(() => {
      prisma.supplier.findMany.mockResolvedValue([{ id: "sup-1" }]); // the supplier is this tenant's
      prisma.vendorBill.findFirst.mockResolvedValue(null); // nextBillNumber
      prisma.vendorBill.create.mockResolvedValue(bill());
      prisma.supplier.findFirst.mockResolvedValue({ name: "Acme Foods" });
    });

    const scanned = (overrides: Record<string, unknown> = {}) => ({
      requireSupplier: false,
      supplierInvoiceNumber: "INV-1",
      items: [{ description: "A", qty: 1, unitCost: 100 }],
      ...overrides,
    });

    it("blocks a re-scan of the same supplier invoice with a structured 409", async () => {
      dupMatch.findVendorBillDuplicate.mockResolvedValue(duplicateMatch());

      await expect(service.create(scanned())).rejects.toMatchObject({
        constructor: ConflictException,
        response: expect.objectContaining({
          code: "DUPLICATE_VENDOR_BILL",
          duplicate: expect.objectContaining({
            billId: "vb-9",
            billNumber: "BILL-2026-0009",
            resumable: false,
            supplierName: "Acme Foods",
            itemCount: 4,
            matchedBy: "number",
            totalMatches: true,
          }),
        }),
      });
      expect(prisma.vendorBill.create).not.toHaveBeenCalled();
    });

    it("writes a message that stands alone for clients that only surface the text", async () => {
      dupMatch.findVendorBillDuplicate.mockResolvedValue(duplicateMatch());

      const err = await service.create(scanned()).catch((e) => e);
      const message = err.response.message as string;
      expect(message).toContain("INV-1");
      expect(message).toContain("BILL-2026-0009");
      expect(message).toContain("double stock");
    });

    it("points a DRAFT match at finishing the existing bill instead of a second one", async () => {
      dupMatch.findVendorBillDuplicate.mockResolvedValue(duplicateMatch({ status: "DRAFT" }));

      const err = await service.create(scanned()).catch((e) => e);
      expect(err.response.duplicate.resumable).toBe(true);
      expect(err.response.message).toContain("open it to finish receiving");
    });

    it("records the bill on a FUZZY match — same supplier, day and amount isn't identity", async () => {
      dupMatch.findVendorBillDuplicate.mockResolvedValue(duplicateMatch({ matchedBy: "fuzzy" }));

      await service.create({
        supplierId: "sup-1",
        billDate: "2026-06-01",
        items: [{ description: "A", qty: 1, unitCost: 100 }],
      });

      expect(dupMatch.findVendorBillDuplicate).toHaveBeenCalled();
      expect(prisma.vendorBill.create).toHaveBeenCalled();
    });

    it("W-3087: the bills a person said it is not are left out of both checks, nothing else", async () => {
      dupMatch.findVendorBillDuplicate.mockResolvedValue(null);
      dupMatch.findScanDuplicate.mockResolvedValue(null);

      await service.create(scanned({ totalOwed: 100 }), undefined, undefined, undefined, ["vb-7"]);

      expect(dupMatch.findVendorBillDuplicate).toHaveBeenCalledWith(
        expect.objectContaining({ excludeId: ["vb-7"] }),
      );
      expect(dupMatch.findScanDuplicate).toHaveBeenCalledWith(
        expect.objectContaining({ excludeBillIds: ["vb-7"] }),
      );
    });

    it("records the bill anyway when the operator sends allowDuplicate", async () => {
      dupMatch.findVendorBillDuplicate.mockResolvedValue(duplicateMatch());

      await service.create(scanned({ allowDuplicate: true }));

      expect(dupMatch.findVendorBillDuplicate).not.toHaveBeenCalled();
      expect(dupMatch.findScanDuplicate).not.toHaveBeenCalled();
      expect(prisma.vendorBill.create).toHaveBeenCalled();
    });

    // ── lineFingerprint: the layer that covers bills whose number was never legible
    describe("line-fingerprint match", () => {
      /** A posted scan of the same numbers, and the bill it became. */
      const postedElsewhere = (billOverrides: Record<string, unknown> = {}) => {
        invoiceScan.findFirst.mockResolvedValue({ lineFingerprint: "fp-abc" });
        dupMatch.findScanDuplicate.mockResolvedValue({
          id: "scan-old",
          status: "POSTED",
          createdAt: new Date("2026-08-01"),
          vendorBillId: "vb-9",
          supplierInvoiceNumber: null,
          total: 100,
          matchedBy: "lines",
        });
        const matchedBill = {
          id: "vb-9",
          billNumber: "BILL-2026-0009",
          status: "RECEIVED",
          totalOwed: 100,
          billDate: new Date("2026-06-01"),
          receivedDate: new Date("2026-06-02"),
          supplierId: "sup-1",
          _count: { items: 4 },
          ...billOverrides,
        };
        // vendorBill.findFirst now serves BOTH nextBillNumber() (no where.id,
        // mocked null by the outer beforeEach) AND the converted
        // vendorBillMatchById lookup (where.id === the matched bill's id) —
        // dispatch on the where clause so each read gets its own answer.
        prisma.vendorBill.findFirst.mockImplementation(({ where }: any) =>
          Promise.resolve(where?.id === matchedBill.id ? matchedBill : null),
        );
      };

      const numberless = (overrides: Record<string, unknown> = {}) => ({
        requireSupplier: false,
        scanId: "scan-new",
        items: [{ description: "A", qty: 1, unitCost: 100 }],
        ...overrides,
      });

      it("blocks the create with the same 409 an invoice-number match throws", async () => {
        postedElsewhere();

        await expect(service.create(numberless())).rejects.toMatchObject({
          constructor: ConflictException,
          response: expect.objectContaining({
            code: "DUPLICATE_VENDOR_BILL",
            duplicate: expect.objectContaining({
              billId: "vb-9",
              billNumber: "BILL-2026-0009",
              matchedBy: "lines",
              totalMatches: true,
            }),
          }),
        });
        expect(prisma.vendorBill.create).not.toHaveBeenCalled();
      });

      it("explains the block without an invoice number to name", async () => {
        postedElsewhere();

        const err = await service.create(numberless()).catch((e) => e);
        expect(err.response.message).toContain("identical quantities and unit costs");
        expect(err.response.message).toContain("BILL-2026-0009");
      });

      it("compares the scan's OWN stored fingerprint, not one recomputed from the lines", async () => {
        postedElsewhere();

        await service.create(numberless()).catch(() => undefined);

        expect(dupMatch.findScanDuplicate).toHaveBeenCalledWith({
          lineFingerprint: "fp-abc",
          supplierId: null, // this fixture resolves no supplier; the lookup still runs
        });
      });

      it("records the bill when the matching scan was never posted", async () => {
        postedElsewhere();
        dupMatch.findScanDuplicate.mockResolvedValue({
          id: "scan-old",
          status: "SCANNED",
          createdAt: new Date("2026-08-01"),
          vendorBillId: null,
          supplierInvoiceNumber: null,
          total: 100,
          matchedBy: "lines",
        });

        await service.create(numberless());

        expect(prisma.vendorBill.create).toHaveBeenCalled();
      });

      it("records the bill when the matched scan's bill was voided", async () => {
        postedElsewhere({ status: "VOID" });

        await service.create(numberless());

        expect(prisma.vendorBill.create).toHaveBeenCalled();
      });

      it("does not block a re-post of the very scan being posted", async () => {
        postedElsewhere();
        dupMatch.findScanDuplicate.mockResolvedValue({
          id: "scan-new",
          status: "POSTED",
          createdAt: new Date("2026-08-01"),
          vendorBillId: "vb-9",
          supplierInvoiceNumber: null,
          total: 100,
          matchedBy: "lines",
        });

        await service.create(numberless());

        expect(prisma.vendorBill.create).toHaveBeenCalled();
      });

      it("falls back to the lines in hand when the bill was keyed without a scan", async () => {
        await service.create({
          requireSupplier: false,
          items: [{ description: "A", qty: 2, unitCost: 5 }],
        });

        expect(invoiceScan.findFirst).not.toHaveBeenCalled();
        const [args] = dupMatch.findScanDuplicate.mock.calls[0];
        expect(args.lineFingerprint).toMatch(/^[0-9a-f]{64}$/);
      });

      it("skips the lookup entirely when the lines carry no usable numbers", async () => {
        await service.create({ requireSupplier: false, totalOwed: 50, items: [] });

        expect(dupMatch.findScanDuplicate).not.toHaveBeenCalled();
        expect(prisma.vendorBill.create).toHaveBeenCalled();
      });
    });

    it("records the bill when nothing live matches (a VOID prior bill never does)", async () => {
      dupMatch.findVendorBillDuplicate.mockResolvedValue(null);

      await service.create(scanned());

      expect(prisma.vendorBill.create).toHaveBeenCalled();
    });

    it("persists the supplier invoice number normalized", async () => {
      await service.create(scanned({ supplierInvoiceNumber: "inv 088 41" }));

      expect(prisma.vendorBill.create.mock.calls[0][0].data.supplierInvoiceNumber).toBe("INV08841");
      expect(dupMatch.findVendorBillDuplicate).toHaveBeenCalledWith(
        expect.objectContaining({ number: "INV08841" }),
      );
    });

    it("falls back to the notes phrase when only notes carry the number", async () => {
      await service.create({
        requireSupplier: false,
        notes: "Batch import — Supplier invoice #VB-7",
        items: [{ description: "A", qty: 1, unitCost: 10 }],
      });

      expect(prisma.vendorBill.create.mock.calls[0][0].data.supplierInvoiceNumber).toBe("VB-7");
      expect(dupMatch.findVendorBillDuplicate).toHaveBeenCalledWith(
        expect.objectContaining({ number: "VB-7" }),
      );
    });

    it.each([
      ["neither a number nor a supplier", { requireSupplier: false }],
      ["a supplier but no bill date", { supplierId: "sup-1" }],
    ])("skips the check with %s — nothing identifies the document", async (_label, extra) => {
      await service.create({ items: [{ description: "A", qty: 1, unitCost: 10 }], ...extra });

      expect(dupMatch.findVendorBillDuplicate).not.toHaveBeenCalled();
      expect(prisma.vendorBill.create).toHaveBeenCalled();
    });

    it("checks on supplier + bill date even with no number at all", async () => {
      await service.create({
        supplierId: "sup-1",
        billDate: "2026-06-01",
        items: [{ description: "A", qty: 1, unitCost: 10 }],
      });

      expect(dupMatch.findVendorBillDuplicate).toHaveBeenCalledWith({
        supplierId: "sup-1",
        number: null,
        total: 10,
        issueDate: new Date("2026-06-01"),
      });
    });
  });

  // ─── checkDuplicate ─────────────────────────────────────────────────────────

  describe("checkDuplicate", () => {
    it("maps a match to the wire payload, resolving the supplier name", async () => {
      dupMatch.findVendorBillDuplicate.mockResolvedValue(duplicateMatch({ status: "DRAFT" }));
      prisma.supplier.findFirst.mockResolvedValue({ name: "Acme Foods" });

      await expect(
        service.checkDuplicate({ supplierInvoiceNumber: "inv-1", total: 100 }),
      ).resolves.toEqual({
        duplicate: {
          billId: "vb-9",
          billNumber: "BILL-2026-0009",
          status: "DRAFT",
          resumable: true,
          totalOwed: 100,
          billDate: new Date("2026-06-01"),
          receivedDate: new Date("2026-06-02"),
          supplierName: "Acme Foods",
          itemCount: 4,
          matchedBy: "number",
          totalMatches: true,
        },
      });
    });

    it("returns null without querying when nothing identifies the document", async () => {
      await expect(service.checkDuplicate({ total: 100 })).resolves.toEqual({ duplicate: null });
      expect(dupMatch.findVendorBillDuplicate).not.toHaveBeenCalled();
    });

    it("still reports a fuzzy match so a client can warn before the operator commits", async () => {
      dupMatch.findVendorBillDuplicate.mockResolvedValue(duplicateMatch({ matchedBy: "fuzzy" }));
      prisma.supplier.findFirst.mockResolvedValue({ name: "Acme Foods" });

      await expect(
        service.checkDuplicate({ supplierId: "sup-1", billDate: "2026-06-01" }),
      ).resolves.toMatchObject({ duplicate: { billId: "vb-9", matchedBy: "fuzzy" } });
    });

    it("returns null when the matcher finds nothing", async () => {
      dupMatch.findVendorBillDuplicate.mockResolvedValue(null);

      await expect(
        service.checkDuplicate({ supplierId: "sup-1", billDate: "2026-06-01" }),
      ).resolves.toEqual({ duplicate: null });
    });
  });

  // ─── W-2214: the supplier's invoice number on edit, search and read ─────────

  describe("supplier's invoice number (W-2214)", () => {
    const stored = (overrides: Record<string, unknown> = {}) =>
      bill({
        supplierInvoiceNumber: "INV1001",
        totalOwed: D(100),
        totalPaid: D(0),
        notes: null,
        ...overrides,
      });

    it("update keeps a bill's own supplier invoice number without a 409", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(stored() as any);
      prisma.vendorBill.update.mockResolvedValue({ id: "bill-1", status: "DRAFT" } as any);

      await expect(
        service.update("bill-1", { supplierInvoiceNumber: "inv 1001", notes: "x" }),
      ).resolves.toBeDefined();
      // Same number as stored: no check at all; a changed number excludes the bill itself.
      expect(dupMatch.findVendorBillDuplicate).not.toHaveBeenCalled();

      await service.update("bill-1", { supplierInvoiceNumber: "inv 2002" });
      expect(dupMatch.findVendorBillDuplicate).toHaveBeenCalledWith(
        expect.objectContaining({ number: "INV2002", supplierId: "sup-1", excludeId: "bill-1" }),
      );
    });

    it("update to another bill's number for the same supplier answers 409 DUPLICATE_VENDOR_BILL", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(stored() as any);
      prisma.vendorBill.update.mockResolvedValue({ id: "bill-1", status: "DRAFT" } as any);
      dupMatch.findVendorBillDuplicate.mockResolvedValue(duplicateMatch());
      prisma.supplier.findFirst.mockResolvedValue({ name: "Acme Foods" });

      await expect(
        service.update("bill-1", { supplierInvoiceNumber: "INV-9" }),
      ).rejects.toMatchObject({
        response: { code: "DUPLICATE_VENDOR_BILL", duplicate: { billId: "vb-9" } },
      });
      expect(prisma.vendorBill.update).not.toHaveBeenCalled();

      await expect(
        service.update("bill-1", { supplierInvoiceNumber: "INV-9", allowDuplicate: true }),
      ).resolves.toBeDefined();
    });

    it("update that moves a bill to a supplier already holding that number answers 409; a VOID twin does not", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(stored() as any);
      prisma.vendorBill.update.mockResolvedValue({ id: "bill-1", status: "DRAFT" } as any);
      dupMatch.findVendorBillDuplicate.mockResolvedValueOnce(duplicateMatch());
      prisma.supplier.findFirst.mockResolvedValue({ name: "Acme Foods" });
      prisma.supplier.findMany.mockImplementation(async (args: any) =>
        (args?.where?.id?.in ?? []).map((id: string) => ({ id })),
      );

      await expect(service.update("bill-1", { supplierId: "sup-2" })).rejects.toMatchObject({
        response: { code: "DUPLICATE_VENDOR_BILL" },
      });
      expect(dupMatch.findVendorBillDuplicate).toHaveBeenCalledWith(
        expect.objectContaining({ number: "INV1001", supplierId: "sup-2", excludeId: "bill-1" }),
      );
      // The matcher skips VOID rows, so a VOID twin comes back as null: the move saves.
      dupMatch.findVendorBillDuplicate.mockResolvedValueOnce(null);
      await expect(service.update("bill-1", { supplierId: "sup-2" })).resolves.toBeDefined();
    });

    it("a RECEIVED bill accepts a patch of only supplierInvoiceNumber; a VOID one refuses it", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(stored({ status: "RECEIVED" }) as any);
      prisma.vendorBill.update.mockResolvedValue({ id: "bill-1", status: "RECEIVED" } as any);

      await expect(
        service.update("bill-1", { supplierInvoiceNumber: "inv 2002" }),
      ).resolves.toBeDefined();
      expect(prisma.vendorBill.update).toHaveBeenCalledTimes(1);
      expect(prisma.vendorBill.update.mock.calls[0][0].data).toEqual({
        supplierInvoiceNumber: "INV2002",
      });
      expect(prisma.billPayment.create).not.toHaveBeenCalled();

      prisma.vendorBill.findUnique.mockResolvedValue(stored({ status: "VOID" }) as any);
      await expect(
        service.update("bill-1", { supplierInvoiceNumber: "INV-3" }),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    describe("note, due date and terms on a posted bill (W-3628)", () => {
      const posted = (over: Record<string, unknown> = {}) => {
        const row = stored({
          status: "RECEIVED",
          notes: "old note",
          termsLabel: "Net 15",
          dueDate: new Date("2027-01-05T00:00:00.000Z"),
          ...over,
        });
        prisma.vendorBill.findUnique.mockResolvedValue(row as any);
        prisma.vendorBill.update.mockImplementation((async ({ data }: any) => ({
          ...row,
          ...data,
        })) as any);
      };
      const written = () => prisma.vendorBill.update.mock.calls.map((c: any) => c[0].data);

      it.each(["RECEIVED", "PARTIAL", "PAID"])(
        "a %s bill saves all four in one write, and no money or stock moves",
        async (status) => {
          posted({ status });
          await service.update("bill-1", {
            supplierInvoiceNumber: "inv 2002",
            notes: " new note ",
            dueDate: "2027-01-20",
            termsLabel: "Net 30",
          });
          expect(written()).toEqual([
            {
              supplierInvoiceNumber: "INV2002",
              notes: "new note",
              dueDate: new Date("2027-01-20T00:00:00.000Z"),
              termsLabel: "Net 30",
            },
          ]);
          expect(prisma.billPayment.create).not.toHaveBeenCalled();
          expect(prisma.stockMovement.create).not.toHaveBeenCalled();
        },
      );

      it("a draft's emptied note is stored as null too", async () => {
        posted({ status: "DRAFT" });
        await service.update("bill-1", { notes: "" });
        expect(prisma.vendorBill.update.mock.calls[0]![0].data).toMatchObject({ notes: null });
      });

      it("an emptied note and due date are empty afterwards", async () => {
        posted();
        await service.update("bill-1", { notes: "", dueDate: "" });
        expect(written()).toEqual([{ notes: null, dueDate: null }]);
      });

      it("the same values again write nothing", async () => {
        posted();
        await service.update("bill-1", {
          notes: "old note",
          dueDate: "2027-01-05",
          termsLabel: "Net 15",
          supplierInvoiceNumber: "inv 1001",
        });
        expect(written()).toEqual([]);
      });

      it("a number kept only in the note survives a new note", async () => {
        posted({ supplierInvoiceNumber: null, notes: "Supplier invoice #INV7" });
        await service.update("bill-1", { notes: "called the driver" });
        expect(written()).toEqual([{ notes: "called the driver", supplierInvoiceNumber: "INV7" }]);
      });

      it("a number kept only in the note survives a new note on a draft too", async () => {
        posted({ status: "DRAFT", supplierInvoiceNumber: null, notes: "Supplier invoice #INV7" });
        await service.update("bill-1", { notes: "called the driver" });
        expect(written()[0]).toMatchObject({ supplierInvoiceNumber: "INV7" });
      });

      it.each([
        { items: [{ description: "Acme Cola", qty: 1, unitCost: 1 }] },
        { supplierId: "sup-2" },
        { billDate: "2027-01-01" },
        { taxAmount: 5 },
      ])("a note sent with %j is refused and nothing is written", async (more) => {
        posted();
        await expect(service.update("bill-1", { notes: "x", ...more })).rejects.toMatchObject({
          response: { code: "BILL_NOT_EDITABLE" },
        });
        expect(written()).toEqual([]);
      });

      it("a void that lands before the lock refuses the save", async () => {
        posted();
        prisma.vendorBill.findUnique
          .mockResolvedValueOnce(stored({ status: "RECEIVED" }) as any)
          .mockResolvedValueOnce(stored({ status: "VOID" }) as any);
        await expect(service.update("bill-1", { notes: "x" })).rejects.toMatchObject({
          response: { code: "BILL_NOT_EDITABLE" },
        });
        expect(written()).toEqual([]);
      });

      it("a duplicate number holds the note back until the person saves anyway", async () => {
        posted();
        dupMatch.findVendorBillDuplicate.mockResolvedValue(duplicateMatch());
        prisma.supplier.findFirst.mockResolvedValue({ name: "Acme Foods" });
        const typed = { supplierInvoiceNumber: "INV-9", notes: "x" };
        await expect(service.update("bill-1", typed)).rejects.toMatchObject({
          response: { code: "DUPLICATE_VENDOR_BILL" },
        });
        expect(written()).toEqual([]);
        await service.update("bill-1", { ...typed, allowDuplicate: true });
        expect(written()).toEqual([typed]);
      });
    });

    it("findAll search 'inv 1001' finds a bill stored as INV1001", async () => {
      prisma.vendorBill.findMany.mockResolvedValue([]);

      await service.findAll(undefined, undefined, undefined, undefined, "inv 1001");

      expect(prisma.vendorBill.findMany.mock.calls[0][0].where.OR).toContainEqual({
        supplierInvoiceNumber: { contains: "INV1001" },
      });
    });

    it("findOne returns the notes-phrase number when the column is null", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({
          supplierInvoiceNumber: null,
          notes: "Batch import — Supplier invoice #1001",
        }) as any,
      );
      await expect(service.findOne("bill-1")).resolves.toMatchObject({
        supplierInvoiceNumber: "1001",
      });
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ supplierInvoiceNumber: "INV7", notes: "Supplier invoice #1001" }) as any,
      );
      await expect(service.findOne("bill-1")).resolves.toMatchObject({
        supplierInvoiceNumber: "INV7",
      });
    });
  });

  // ─── saveProductMapping ─────────────────────────────────────────────────────
  // ProductMapping's compound key (supplierName, rawDescription) has NO tenantId
  // — it is GLOBAL. These pin the tenant-safe findFirst→update/create rewrite
  // that replaced the old `upsert` (which could hit another tenant's row).

  describe("saveProductMapping", () => {
    it("updates the existing row by id for this tenant, without creating", async () => {
      prisma.productMapping.findFirst.mockResolvedValue({
        id: "map-1",
        supplierName: "Acme Foods",
        rawDescription: "flour 25lb",
        productId: "old-prod",
      });
      prisma.productMapping.update.mockResolvedValue({
        id: "map-1",
        supplierName: "Acme Foods",
        rawDescription: "flour 25lb",
        productId: "new-prod",
      });

      await expect(
        service.saveProductMapping("Acme Foods", "flour 25lb", "new-prod"),
      ).resolves.toEqual({
        id: "map-1",
        supplierName: "Acme Foods",
        rawDescription: "flour 25lb",
        productId: "new-prod",
      });
      expect(prisma.productMapping.findFirst).toHaveBeenCalledWith({
        where: { supplierName: "Acme Foods", rawDescription: "flour 25lb" },
      });
      expect(prisma.productMapping.update).toHaveBeenCalledWith({
        where: { id: "map-1" },
        data: { productId: "new-prod" },
      });
      expect(prisma.productMapping.create).not.toHaveBeenCalled();
    });

    it("creates a new row when this tenant has no existing mapping", async () => {
      prisma.productMapping.findFirst.mockResolvedValue(null);
      prisma.productMapping.create.mockResolvedValue({
        id: "map-2",
        supplierName: "Acme Foods",
        rawDescription: "sugar 10lb",
        productId: "prod-9",
      });

      await expect(
        service.saveProductMapping("Acme Foods", "sugar 10lb", "prod-9"),
      ).resolves.toEqual({
        id: "map-2",
        supplierName: "Acme Foods",
        rawDescription: "sugar 10lb",
        productId: "prod-9",
      });
      expect(prisma.productMapping.create).toHaveBeenCalledWith({
        data: { supplierName: "Acme Foods", rawDescription: "sugar 10lb", productId: "prod-9" },
      });
      expect(prisma.productMapping.update).not.toHaveBeenCalled();
    });

    it("swallows a P2002 on create — another tenant already holds the global key", async () => {
      prisma.productMapping.findFirst.mockResolvedValue(null);
      prisma.productMapping.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
          code: "P2002",
          clientVersion: "7.8.0",
        }),
      );

      await expect(
        service.saveProductMapping("Acme Foods", "sugar 10lb", "prod-9"),
      ).resolves.toBeNull();
    });

    it("rejects a missing rawDescription instead of matching an unrelated row", async () => {
      // Prisma drops `undefined` filter keys — without the guard this would
      // findFirst on supplierName alone and repoint someone else's mapping.
      await expect(
        service.saveProductMapping("Acme Foods", undefined as unknown as string, "prod-9"),
      ).rejects.toThrow(BadRequestException);
      expect(prisma.productMapping.findFirst).not.toHaveBeenCalled();
      expect(prisma.productMapping.update).not.toHaveBeenCalled();
      expect(prisma.productMapping.create).not.toHaveBeenCalled();
    });

    it("rethrows a non-P2002 error from create", async () => {
      prisma.productMapping.findFirst.mockResolvedValue(null);
      prisma.productMapping.create.mockRejectedValue(new Error("db is down"));

      await expect(
        service.saveProductMapping("Acme Foods", "sugar 10lb", "prod-9"),
      ).rejects.toThrow("db is down");
    });

    // ── alias dual-write (2026-08-18: scanner match memory) ──────────────────
    describe("alias dual-write", () => {
      it("does not learn a ProductAlias when the supplier name does not resolve", async () => {
        prisma.supplier.findMany.mockResolvedValue([]); // no active supplier named "Acme Foods"
        prisma.productMapping.findFirst.mockResolvedValue(null);
        prisma.productMapping.create.mockResolvedValue({
          id: "map-2",
          supplierName: "Acme Foods",
          rawDescription: "sugar 10lb",
          productId: "prod-9",
        });

        await service.saveProductMapping("Acme Foods", "sugar 10lb", "prod-9");

        expect(prisma.productAlias.upsert).not.toHaveBeenCalled();
        expect(prisma.productAlias.deleteMany).not.toHaveBeenCalled();
      });

      it("learns a supplier-scoped ProductAlias once the supplier name resolves", async () => {
        prisma.supplier.findMany.mockResolvedValue([{ id: "sup-1", name: "Acme Foods" }]);
        prisma.productMapping.findFirst.mockResolvedValue(null);
        prisma.productMapping.create.mockResolvedValue({
          id: "map-2",
          supplierName: "Acme Foods",
          rawDescription: "sugar 10lb",
          productId: "prod-9",
        });

        await service.saveProductMapping("Acme Foods", "sugar 10lb", "prod-9");

        expect(prisma.productAlias.upsert).toHaveBeenCalledWith(
          expect.objectContaining({
            where: {
              tenantId_supplierId_rawText: {
                tenantId: "test-tenant",
                supplierId: "sup-1",
                rawText: "SUGAR 10LB",
              },
            },
            create: expect.objectContaining({
              supplierId: "sup-1",
              rawText: "SUGAR 10LB",
              productId: "prod-9",
            }),
          }),
        );
        // Never the "" any-supplier scope from this flow.
        expect(prisma.productAlias.upsert).not.toHaveBeenCalledWith(
          expect.objectContaining({
            where: expect.objectContaining({
              tenantId_supplierId_rawText: expect.objectContaining({ supplierId: "" }),
            }),
          }),
        );
      });

      it("unlearns BOTH the supplier-scoped and any-supplier alias rows when a match is cleared", async () => {
        prisma.supplier.findMany.mockResolvedValue([{ id: "sup-1", name: "Acme Foods" }]);
        prisma.productMapping.findFirst.mockResolvedValue({
          id: "map-1",
          supplierName: "Acme Foods",
          rawDescription: "sugar 10lb",
          productId: "prod-9",
        });
        prisma.productMapping.update.mockResolvedValue({
          id: "map-1",
          supplierName: "Acme Foods",
          rawDescription: "sugar 10lb",
          productId: null,
        });
        prisma.productAlias.deleteMany.mockResolvedValue({ count: 2 });

        await service.saveProductMapping("Acme Foods", "sugar 10lb", null);

        expect(prisma.productAlias.deleteMany).toHaveBeenCalledWith({
          where: {
            tenantId: "test-tenant",
            rawText: "SUGAR 10LB",
            supplierId: { in: ["sup-1", ""] },
          },
        });
        expect(prisma.productAlias.upsert).not.toHaveBeenCalled();
      });
    });
  });

  // ─── scanInvoice ────────────────────────────────────────────────────────────

  describe("scanInvoice", () => {
    const jpegPage = { buffer: Buffer.from("img"), mimeType: "image/jpeg" };
    let recordAiUsage: jest.Mock;

    let resolveModelFor: jest.Mock;
    beforeEach(async () => {
      recordAiUsage = jest.fn();
      // SA-1035: no stored scan model by default, so the task's fallback answers (as the real resolver does).
      resolveModelFor = jest.fn(async (task: AiTask) => AI_TASKS[task].fallback);
      // Provide an API key so the scan reaches the Anthropic call.
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          VendorBillsService,
          { provide: PrismaService, useValue: prisma },
          {
            provide: PlatformConfigService,
            useValue: {
              requireAiTenant: jest.fn(),
              prepareAiCall: jest.fn(async (task: AiTask) => ({
                key: "test-key",
                source: "routeflow",
                model: await resolveModelFor(task),
                tenantId: "test-tenant",
              })),
              recordAiUsage,
            },
          },
          {
            provide: SystemConfigService,
            useValue: {
              get: jest.fn().mockResolvedValue(null),
              getAll: jest.fn().mockResolvedValue({}),
            },
          },
          { provide: DuplicateMatchService, useValue: dupMatch },
          { provide: StorageService, useValue: storage },
          { provide: InventoryService, useValue: inventory },
          ProductAliasService,
        ],
      }).compile();
      service = module.get<VendorBillsService>(VendorBillsService);
      mockAnthropicCreate.mockReset();
      mockSharpToBuffer.mockReset();
      prisma.product.findMany.mockResolvedValue([]);
      prisma.productMapping.findMany.mockResolvedValue([]);
      prisma.productAlias.findMany.mockResolvedValue([]);
      prisma.supplier.findMany.mockResolvedValue([]);
    });

    // F-1102-T: with no business key the scan runs on RouteFlow's key; its refusal is RouteFlow's to fix, so the
    // business reads "not available right now" (typed, not an opaque 500) and is never sent to Settings. The business
    // key's own refusal stays AI_KEY_INVALID (the B note-2 test below).
    it("maps an Anthropic auth failure on RouteFlow's key to a typed AI_UNAVAILABLE 503 (not an opaque 500)", async () => {
      mockAnthropicCreate.mockRejectedValue({ status: 401 });

      await expect(service.scanInvoice([jpegPage])).rejects.toMatchObject({
        constructor: ServiceUnavailableException,
        response: {
          message: "AI scanning isn't available right now. Please try again later.",
          code: "AI_UNAVAILABLE",
        },
      });
    });

    // SA-1102 §2.3 / review B note 2: a business key that Anthropic refuses fails THAT scan. It is never retried on
    // RouteFlow's key (which would bill us for a call the business chose to run on its own account, and hide a dead
    // key behind a working scan). One resolve, one client built with the business key, one call.
    it("a business key Anthropic refuses (401) fails the scan once and is never retried on RouteFlow's key", async () => {
      const BUSINESS_KEY = "sk-ant-api03-BUSINESSKEYBUSINESSKEYBUSINESSKEY1234";
      const prepareAiCall = jest.fn(async (_task: AiTask, businessKey?: string | null) => ({
        key: businessKey ?? null,
        source: "business" as const,
        model: AI_TASKS.bill_scan.fallback,
        tenantId: "test-tenant",
      }));
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          VendorBillsService,
          { provide: PrismaService, useValue: prisma },
          {
            provide: PlatformConfigService,
            useValue: { requireAiTenant: jest.fn(), prepareAiCall, recordAiUsage },
          },
          {
            provide: SystemConfigService,
            useValue: {
              get: jest.fn().mockResolvedValue(BUSINESS_KEY),
              getAll: jest.fn().mockResolvedValue({}),
            },
          },
          { provide: DuplicateMatchService, useValue: dupMatch },
          { provide: StorageService, useValue: storage },
          { provide: InventoryService, useValue: inventory },
          ProductAliasService,
        ],
      }).compile();
      const businessService = module.get<VendorBillsService>(VendorBillsService);
      const AnthropicCtor = jest.requireMock("@anthropic-ai/sdk").default as jest.Mock;
      AnthropicCtor.mockClear();
      mockAnthropicCreate.mockRejectedValue({ status: 401 });

      await expect(businessService.scanInvoice([jpegPage])).rejects.toMatchObject({
        constructor: BadRequestException,
        response: expect.objectContaining({ code: "AI_KEY_INVALID" }),
      });

      expect(prepareAiCall).toHaveBeenCalledTimes(1);
      expect(prepareAiCall).toHaveBeenCalledWith("bill_scan", BUSINESS_KEY);
      expect(AnthropicCtor).toHaveBeenCalledTimes(1);
      expect(AnthropicCtor).toHaveBeenCalledWith(
        expect.objectContaining({ apiKey: BUSINESS_KEY, maxRetries: 0 }),
      );
      expect(mockAnthropicCreate).toHaveBeenCalledTimes(1);
    });

    it("maps Anthropic overload/rate-limit to AI_UNAVAILABLE 503", async () => {
      mockAnthropicCreate.mockRejectedValue({ status: 529 });

      await expect(service.scanInvoice([jpegPage])).rejects.toMatchObject({
        constructor: ServiceUnavailableException,
        response: expect.objectContaining({ code: "AI_UNAVAILABLE" }),
      });
    });

    it("maps a non-transient Anthropic 4xx (e.g. a rejected/corrupt image) to AI_SCAN_REJECTED 400, not AI_UNAVAILABLE", async () => {
      mockAnthropicCreate.mockRejectedValue({ status: 400 });

      await expect(service.scanInvoice([jpegPage])).rejects.toMatchObject({
        constructor: BadRequestException,
        response: expect.objectContaining({ code: "AI_SCAN_REJECTED" }),
      });
    });

    it("keeps a 429 rate-limit mapped to the retryable AI_UNAVAILABLE, not AI_SCAN_REJECTED", async () => {
      mockAnthropicCreate.mockRejectedValue({ status: 429 });

      await expect(service.scanInvoice([jpegPage])).rejects.toMatchObject({
        constructor: ServiceUnavailableException,
        response: expect.objectContaining({ code: "AI_UNAVAILABLE" }),
      });
    });

    it("maps an unparseable AI response to AI_PARSE_FAILED 422", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [{ type: "text", text: "sorry, no JSON here" }],
      });

      await expect(service.scanInvoice([jpegPage])).rejects.toMatchObject({
        constructor: UnprocessableEntityException,
        response: expect.objectContaining({ code: "AI_PARSE_FAILED" }),
      });
    });

    it("records a tenant-tagged AiUsageEvent with the response's token counts on success", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [{ type: "text", text: JSON.stringify({ supplier: "Acme", items: [] }) }],
        usage: { input_tokens: 1111, output_tokens: 222 },
      });

      await service.scanInvoice([jpegPage]);

      expect(recordAiUsage).toHaveBeenCalledWith({
        tenantId: "test-tenant",
        feature: "ocr.vendor_bill",
        model: "claude-haiku-5-5",
        inputTokens: 1111,
        outputTokens: 222,
      });
    });

    it("reads the text block when the response starts with a thinking block (Haiku 5.5 adaptive thinking)", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [
          { type: "thinking", thinking: "" },
          {
            type: "text",
            text: JSON.stringify({
              supplier: "Acme",
              items: [{ extractedName: "Widget", qty: 1, unitCost: 2 }],
            }),
          },
        ],
        usage: { input_tokens: 9, output_tokens: 3 },
      });
      const result = await service.scanInvoice([jpegPage]);
      expect(result.items).toHaveLength(1);
    });

    it("a response with a thinking block and no text block is AI_PARSE_FAILED 422", async () => {
      mockAnthropicCreate.mockResolvedValue({ content: [{ type: "thinking", thinking: "" }] });
      await expect(service.scanInvoice([jpegPage])).rejects.toMatchObject({
        constructor: UnprocessableEntityException,
        response: expect.objectContaining({ code: "AI_PARSE_FAILED" }),
      });
    });

    it("the scan call asks for low effort and leaves headroom for thinking in max_tokens", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [{ type: "text", text: JSON.stringify({ supplier: "Acme", items: [] }) }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
      await service.scanInvoice([jpegPage]);
      const req = mockAnthropicCreate.mock.calls[0][0];
      expect(req.output_config).toEqual({ effort: "low" });
      expect(req.max_tokens).toBe(8192);
    });

    it("M-R2: with no scan setting the call, both usage records and the stored row use claude-haiku-5-5", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [{ type: "text", text: JSON.stringify({ supplier: "Acme", items: [] }) }],
        usage: { input_tokens: 10, output_tokens: 2 },
      });
      await service.scanInvoice([jpegPage]);
      expect(resolveModelFor).toHaveBeenCalledTimes(1);
      expect(resolveModelFor).toHaveBeenCalledWith("bill_scan");
      expect(mockAnthropicCreate.mock.calls[0][0].model).toBe("claude-haiku-5-5");
      expect(recordAiUsage.mock.calls.map((c) => c[0].model)).toEqual(["claude-haiku-5-5"]);
      expect((prisma.forTenant() as any).invoiceScan.create.mock.calls[0][0].data.model).toBe(
        "claude-haiku-5-5",
      );
    });

    it("M-R3: a scan setting is the model of the call, the failed usage record and the stored row alike", async () => {
      resolveModelFor.mockResolvedValue("claude-sonnet-5-5");
      mockAnthropicCreate.mockRejectedValueOnce({ status: 529 });
      await expect(service.scanInvoice([jpegPage])).rejects.toBeDefined();
      expect(mockAnthropicCreate.mock.calls[0][0].model).toBe("claude-sonnet-5-5");
      expect(recordAiUsage).toHaveBeenCalledWith(
        expect.objectContaining({ model: "claude-sonnet-5-5", success: false }),
      );
      mockAnthropicCreate.mockResolvedValue({
        content: [{ type: "text", text: JSON.stringify({ supplier: "Beta", items: [] }) }],
        usage: { input_tokens: 5, output_tokens: 1 },
      });
      await service.scanInvoice([Object.assign({}, jpegPage, { buffer: Buffer.from("other") })]);
      expect(mockAnthropicCreate.mock.calls[1][0].model).toBe("claude-sonnet-5-5");
      expect(recordAiUsage).toHaveBeenLastCalledWith(
        expect.objectContaining({ model: "claude-sonnet-5-5", inputTokens: 5 }),
      );
      expect((prisma.forTenant() as any).invoiceScan.create.mock.calls.at(-1)[0].data.model).toBe(
        "claude-sonnet-5-5",
      );
    });

    it("the stored row says what was CALLED, even if the setting changes mid-scan", async () => {
      resolveModelFor
        .mockResolvedValueOnce("claude-haiku-5-5")
        .mockResolvedValue("claude-opus-5-5");
      mockAnthropicCreate.mockResolvedValue({
        content: [{ type: "text", text: JSON.stringify({ supplier: "Acme", items: [] }) }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
      await service.scanInvoice([jpegPage]);
      expect(mockAnthropicCreate.mock.calls[0][0].model).toBe("claude-haiku-5-5");
      expect((prisma.forTenant() as any).invoiceScan.create.mock.calls[0][0].data.model).toBe(
        "claude-haiku-5-5",
      );
    });

    it("records a failed AiUsageEvent when the Anthropic call itself errors", async () => {
      mockAnthropicCreate.mockRejectedValue({ status: 529 });

      await expect(service.scanInvoice([jpegPage])).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(recordAiUsage).toHaveBeenCalledWith(
        expect.objectContaining({ feature: "ocr.vendor_bill", success: false }),
      );
    });

    it("skips an unreadable HEIC page and discloses it in notes instead of failing the scan", async () => {
      mockSharpToBuffer.mockRejectedValue(new Error("bad heic"));
      mockAnthropicCreate.mockResolvedValue({
        content: [{ type: "text", text: JSON.stringify({ supplier: "Acme", items: [] }) }],
      });

      const result = await service.scanInvoice([
        jpegPage,
        { buffer: Buffer.from("heic"), mimeType: "image/heic" },
      ]);

      expect(result.notes).toMatch(/page 2 couldn't be read/i);
      // Only the readable page was sent to Claude.
      const content = mockAnthropicCreate.mock.calls[0][0].messages[0].content;
      expect(content.filter((b: { type: string }) => b.type === "image")).toHaveLength(1);
    });

    it("rejects when every page is unreadable", async () => {
      mockSharpToBuffer.mockRejectedValue(new Error("bad heic"));

      await expect(
        service.scanInvoice([{ buffer: Buffer.from("heic"), mimeType: "image/heic" }]),
      ).rejects.toThrow(/couldn't read any/i);
      expect(mockAnthropicCreate).not.toHaveBeenCalled();
    });

    it("does NOT auto-assign a weak (0.35-0.6) fuzzy match — line comes back unlinked with candidates", async () => {
      prisma.product.findMany.mockResolvedValue([
        {
          id: "prod-1",
          name: "Wheat Bread",
          sku: null,
          barcode: null,
          parentProductId: null,
          parent: null,
        },
      ]);
      mockAnthropicCreate.mockResolvedValue({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              supplier: "Acme Foods",
              items: [{ extractedName: "Wheat Bread Multigrain Extra", qty: 1, unitCost: 2.5 }],
            }),
          },
        ],
      });

      const result = await service.scanInvoice([jpegPage]);

      expect(result.items[0]).toMatchObject({
        matchedProductId: null,
        matchedProductName: null,
        confidence: "low",
      });
      expect(result.items[0].candidates?.length).toBeGreaterThan(0);
      expect(result.items[0].candidates[0]).toMatchObject({ productId: "prod-1" });
    });

    it("a learned product mapping wins over a competing exact-name catalog match and returns the composed name", async () => {
      prisma.productMapping.findMany.mockResolvedValue([
        {
          supplierName: "Acme Foods",
          rawDescription: "big red cinnamon gum",
          productId: "prod-9",
          product: {
            id: "prod-9",
            name: "Cinnamon",
            sku: null,
            barcode: null,
            parentProductId: "parent-1",
            parent: { name: "Big Red Chewing Gum", tenantId: "test-tenant" },
          },
        },
      ]);
      // A decoy catalog product that would otherwise win an EXACT name match —
      // the learned mapping must be checked first and take priority regardless.
      prisma.product.findMany.mockResolvedValue([
        {
          id: "prod-decoy",
          name: "Big Red Cinnamon Gum",
          sku: null,
          barcode: null,
          parentProductId: null,
          parent: null,
        },
      ]);
      mockAnthropicCreate.mockResolvedValue({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              supplier: "Acme Foods",
              items: [{ extractedName: "Big Red Cinnamon Gum", qty: 2, unitCost: 3 }],
            }),
          },
        ],
      });

      const result = await service.scanInvoice([jpegPage]);

      expect(result.items[0]).toMatchObject({
        matchedProductId: "prod-9",
        matchedProductName: "Big Red Chewing Gum - Cinnamon",
        confidence: "high",
      });
      expect(result.items[0].candidates).toBeUndefined();
    });

    it("never composes a name from a parent that belongs to another tenant (B1211)", async () => {
      prisma.productMapping.findMany.mockResolvedValue([
        {
          supplierName: "Acme Foods",
          rawDescription: "cinnamon",
          productId: "prod-9",
          product: {
            id: "prod-9",
            name: "Cinnamon",
            sku: null,
            barcode: null,
            parentProductId: "parent-1",
            parent: { name: "Foreign Family", tenantId: "other-tenant" },
          },
        },
      ]);
      prisma.product.findMany.mockResolvedValue([
        {
          id: "prod-8",
          name: "Mint",
          sku: null,
          barcode: null,
          parentProductId: "parent-2",
          parent: { name: "Foreign Family", tenantId: "other-tenant" },
        },
      ]);
      mockAnthropicCreate.mockResolvedValue({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              supplier: "Acme Foods",
              items: [
                { extractedName: "Cinnamon", qty: 1, unitCost: 3 },
                { extractedName: "Mint", qty: 1, unitCost: 3 },
              ],
            }),
          },
        ],
      });

      const result = await service.scanInvoice([jpegPage]);

      expect(JSON.stringify(result)).not.toContain("Foreign Family");
      expect(result.items[0]).toMatchObject({
        matchedProductId: "prod-9",
        matchedProductName: "Cinnamon",
      });
      const selects = [
        prisma.product.findMany.mock.calls[0][0].select,
        prisma.productMapping.findMany.mock.calls[0][0].include.product.select,
      ];
      for (const sel of selects) {
        expect(sel.parent).toEqual({ select: { name: true, tenantId: true } });
      }
    });

    // ── matching tiers + supplier resolution (2026-08-18: scanner memory) ────
    describe("scanner match memory", () => {
      it("a learned ProductAlias beats a competing legacy mapping AND a competing fuzzy catalog match", async () => {
        prisma.supplier.findMany.mockResolvedValue([{ id: "sup-1", name: "Acme Foods" }]);
        prisma.productAlias.findMany.mockResolvedValue([
          {
            rawText: "WIDGET",
            supplierId: "sup-1",
            productId: "prod-alias",
            expenseCategoryId: null,
          },
        ]);
        prisma.productMapping.findMany.mockResolvedValue([
          {
            supplierName: "Acme Foods",
            rawDescription: "widget",
            productId: "prod-mapping",
            product: {
              id: "prod-mapping",
              name: "Mapping Widget",
              sku: null,
              barcode: null,
              parentProductId: null,
              parent: null,
            },
          },
        ]);
        prisma.product.findMany.mockResolvedValue([
          {
            id: "prod-alias",
            name: "Alias Widget",
            sku: null,
            barcode: null,
            parentProductId: null,
            parent: null,
          },
          // Would win an EXACT-name fuzzy match if the alias/mapping tiers didn't run first.
          {
            id: "prod-fuzzy",
            name: "Widget",
            sku: null,
            barcode: null,
            parentProductId: null,
            parent: null,
          },
        ]);
        mockAnthropicCreate.mockResolvedValue({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                supplier: "Acme Foods",
                items: [{ extractedName: "Widget", qty: 1, unitCost: 5 }],
              }),
            },
          ],
        });

        const result = await service.scanInvoice([jpegPage]);

        expect(result.items[0]).toMatchObject({
          matchedProductId: "prod-alias",
          matchedProductName: "Alias Widget",
          confidence: "high",
          matchSource: "alias",
        });
        expect(result.supplierId).toBe("sup-1");
      });

      it("resolves supplierId server-side and persists it on InvoiceScan", async () => {
        prisma.supplier.findMany.mockResolvedValue([{ id: "sup-1", name: "Acme Foods" }]);
        mockAnthropicCreate.mockResolvedValue({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                supplier: "Acme Foods",
                items: [{ extractedName: "Widget", qty: 1, unitCost: 5 }],
              }),
            },
          ],
        });

        const result = await service.scanInvoice([jpegPage]);

        expect(result.supplierId).toBe("sup-1");
        expect(invoiceScan.create.mock.calls[0][0].data.supplierId).toBe("sup-1");
      });

      it("leaves supplierId null when the extracted supplier name doesn't resolve", async () => {
        prisma.supplier.findMany.mockResolvedValue([]);
        mockAnthropicCreate.mockResolvedValue({
          content: [
            {
              type: "text",
              text: JSON.stringify({
                supplier: "Some Unknown Supplier",
                items: [{ extractedName: "Widget", qty: 1, unitCost: 5 }],
              }),
            },
          ],
        });

        const result = await service.scanInvoice([jpegPage]);

        expect(result.supplierId).toBeNull();
        expect(invoiceScan.create.mock.calls[0][0].data.supplierId).toBeNull();
      });
    });

    it("carries the per-line sku through from the OCR JSON to the response", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              supplier: "Acme Foods",
              items: [{ extractedName: "Widget", sku: "SKU-777", qty: 1, unitCost: 5 }],
            }),
          },
        ],
      });

      const result = await service.scanInvoice([jpegPage]);

      expect(result.items[0].sku).toBe("SKU-777");
    });

    it("carries the per-line packSize through from the OCR JSON to the response", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              supplier: "Acme Foods",
              items: [{ extractedName: "Widget", packSize: 12, qty: 1, unitCost: 5 }],
            }),
          },
        ],
      });

      const result = await service.scanInvoice([jpegPage]);

      expect(result.items[0].packSize).toBe(12);
    });

    it("leaves packSize null/absent when the OCR JSON doesn't include it", async () => {
      mockAnthropicCreate.mockResolvedValue({
        content: [
          {
            type: "text",
            text: JSON.stringify({
              supplier: "Acme Foods",
              items: [{ extractedName: "Widget", qty: 1, unitCost: 5 }],
            }),
          },
        ],
      });

      const result = await service.scanInvoice([jpegPage]);

      expect(result.items[0].packSize).toBeUndefined();
    });

    // ── persistence: the scan and its AI spend must outlive an abandoned review
    describe("persistence", () => {
      const fullInvoice = {
        supplier: "Acme Foods",
        invoiceNumber: "inv 088 41",
        invoiceDate: "2026-08-01",
        subtotal: 100.005,
        tax: 8.25,
        total: 108.26,
        items: [
          { extractedName: "Widget", qty: 2, unitCost: 25 },
          { extractedName: "Gadget", qty: 1, unitCost: 50 },
        ],
      };

      const respondWith = (payload: Record<string, unknown>) =>
        mockAnthropicCreate.mockResolvedValue({
          content: [{ type: "text", text: JSON.stringify(payload) }],
        });

      it("records the scan with the promoted columns the duplicate keys are built from", async () => {
        respondWith(fullInvoice);

        const result = await service.scanInvoice([jpegPage], "user-7");

        const data = invoiceScan.create.mock.calls[0][0].data;
        expect(data.fileHash).toMatch(/^[0-9a-f]{64}$/);
        expect(data.lineFingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(data).toMatchObject({
          supplierNameRaw: "Acme Foods",
          supplierInvoiceNumber: "INV08841",
          lineCount: 2,
          pageCount: 1,
          model: "claude-haiku-5-5",
          scannedById: "user-7",
        });
        expect(data.invoiceDate).toEqual(new Date("2026-08-01"));
        expect(data.subtotal.toString()).toBe("100.01");
        expect(data.tax.toString()).toBe("8.25");
        expect(data.total.toString()).toBe("108.26");
        expect(typeof data.scanDurationMs).toBe("number");
        // The full result, matched lines included — nothing the model produced is dropped.
        expect(data.extractedPayload.items).toHaveLength(2);
        expect(result.scanId).toBe("scan-1");
      });

      it("stores the pages as received and records the first key", async () => {
        respondWith(fullInvoice);

        await service.scanInvoice([jpegPage, { buffer: Buffer.from("p2"), mimeType: "image/png" }]);

        expect(storage.upload).toHaveBeenCalledTimes(2);
        expect(storage.upload.mock.calls[0][0]).toBe("invoice-scans/scan-1/1.jpg");
        expect(storage.upload.mock.calls[1][0]).toBe("invoice-scans/scan-1/2.png");
        expect(invoiceScan.update).toHaveBeenCalledWith({
          where: { id: "scan-1" },
          data: { fileKey: "invoice-scans/scan-1/1.jpg" },
        });
      });

      it("still returns a successful scan when storage fails — the extraction is the valuable part", async () => {
        respondWith(fullInvoice);
        storage.upload.mockRejectedValue(new Error("disk full"));

        const result = await service.scanInvoice([jpegPage]);

        expect(result.items).toHaveLength(2);
        expect(result.scanId).toBe("scan-1");
        expect(invoiceScan.update).not.toHaveBeenCalled();
      });

      it("still returns a successful scan when the row cannot be written", async () => {
        respondWith(fullInvoice);
        invoiceScan.create.mockRejectedValue(new Error("db down"));

        const result = await service.scanInvoice([jpegPage]);

        expect(result.items).toHaveLength(2);
        expect(result.scanId).toBeNull();
      });

      it("returns the stored payload for bytes already scanned, without calling the model", async () => {
        invoiceScan.findFirst.mockResolvedValue({
          id: "scan-earlier",
          createdAt: new Date("2026-08-01T10:00:00Z"),
          status: "POSTED",
          vendorBillId: "vb-3",
          supplierInvoiceNumber: "INV08841",
          total: 108.26,
          extractedPayload: { supplier: "Acme Foods", items: [{ extractedName: "Widget" }] },
          vendorBill: { billNumber: "BILL-2026-0003" },
        });

        const result = await service.scanInvoice([jpegPage]);

        expect(mockAnthropicCreate).not.toHaveBeenCalled();
        expect(invoiceScan.create).not.toHaveBeenCalled();
        expect(result.supplier).toBe("Acme Foods");
        expect(result.items).toHaveLength(1);
        expect(result.scanId).toBe("scan-earlier");
        expect(result.priorScan).toEqual({
          scanId: "scan-earlier",
          scannedAt: new Date("2026-08-01T10:00:00Z"),
          status: "POSTED",
          vendorBillId: "vb-3",
          billNumber: "BILL-2026-0003",
          supplierInvoiceNumber: "INV08841",
          total: 108.26,
        });
      });

      it("re-matches a cache hit — a just-taught alias applies on a rescan of the same file", async () => {
        // The stored payload's line was unmatched at scan time (no alias existed yet).
        invoiceScan.findFirst.mockResolvedValue({
          id: "scan-earlier",
          createdAt: new Date("2026-08-01T10:00:00Z"),
          status: "SCANNED",
          vendorBillId: null,
          supplierInvoiceNumber: null,
          total: 5,
          extractedPayload: {
            supplier: "Acme Foods",
            items: [
              {
                extractedName: "Widget",
                qty: 1,
                unitCost: 5,
                matchedProductId: null,
                matchedProductName: null,
                confidence: "none",
              },
            ],
          },
          vendorBill: null,
        });
        // The operator has since taught an alias — the rescan must pick it up.
        prisma.supplier.findMany.mockResolvedValue([{ id: "sup-1", name: "Acme Foods" }]);
        prisma.productAlias.findMany.mockResolvedValue([
          {
            rawText: "WIDGET",
            supplierId: "sup-1",
            productId: "prod-taught",
            expenseCategoryId: null,
          },
        ]);
        prisma.product.findMany.mockResolvedValue([
          {
            id: "prod-taught",
            name: "Taught Widget",
            sku: null,
            barcode: null,
            parentProductId: null,
            parent: null,
          },
        ]);

        const result = await service.scanInvoice([jpegPage]);

        expect(mockAnthropicCreate).not.toHaveBeenCalled();
        // The stored extractedPayload must never be rewritten by a rescan.
        expect(invoiceScan.create).not.toHaveBeenCalled();
        expect(invoiceScan.update).not.toHaveBeenCalled();
        expect(result.items[0]).toMatchObject({
          matchedProductId: "prod-taught",
          matchedProductName: "Taught Widget",
          confidence: "high",
          matchSource: "alias",
        });
        expect(result.supplierId).toBe("sup-1");
      });

      it("looks the file up by hash, skipping scans the operator discarded", async () => {
        respondWith(fullInvoice);

        await service.scanInvoice([jpegPage]);

        const where = invoiceScan.findFirst.mock.calls[0][0].where;
        expect(where.fileHash).toMatch(/^[0-9a-f]{64}$/);
        expect(where.status).toEqual({ not: "DISCARDED" });
      });

      it("re-scans rather than failing when the prior-scan lookup errors", async () => {
        respondWith(fullInvoice);
        invoiceScan.findFirst.mockRejectedValue(new Error("db down"));

        const result = await service.scanInvoice([jpegPage]);

        expect(mockAnthropicCreate).toHaveBeenCalled();
        expect(result.items).toHaveLength(2);
      });
    });
  });

  describe("recordPayment", () => {
    it("rejects a payment that exceeds the remaining balance", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ totalOwed: 100, payments: [{ amount: 40 }] }),
      );

      await expect(service.recordPayment("bill-1", { amount: 61, method: "CASH" })).rejects.toThrow(
        BadRequestException,
      );
      expect(prisma.billPayment.create).not.toHaveBeenCalled();
    });

    it("records a payment within the remaining balance and rounds the running total", async () => {
      prisma.vendorBill.findUnique.mockResolvedValue(
        bill({ totalOwed: 100, payments: [{ amount: 40 }] }),
      );
      prisma.billPayment.create.mockResolvedValue({});
      prisma.vendorBill.update.mockResolvedValue({});

      await service.recordPayment("bill-1", { amount: 60, method: "CASH" });

      const data = prisma.vendorBill.update.mock.calls[0][0].data;
      expect(data.totalPaid).toBe(100);
      expect(data.status).toBe("PAID");
    });
  });
});
