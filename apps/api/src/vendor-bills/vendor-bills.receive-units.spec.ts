import { Test, TestingModule } from "@nestjs/testing";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { Prisma } from "@prisma/client";
import { VendorBillsService } from "./vendor-bills.service";
import { PrismaService } from "../prisma/prisma.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { StorageService } from "../storage/storage.service";
import { InventoryService } from "../inventory/inventory.service";
import { ProductAliasService } from "../import/product-alias.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";

let stock!: ReturnType<typeof wireStockHelper>;

/**
 * PR-5 (WP6) — server-side equivalence spec for the boxes/pieces toggle.
 *
 * `vendor-bills.service.spec.ts` already pins `lineInventoryDelta` behaviour
 * line by line (G2 etc.); the client-side `scan-line-units.ts` unit specs
 * (WP1) pin `toBillLine`'s pure conversion. Neither proves that a line the
 * operator denominated in BOXES and the SAME line denominated in PIECES move
 * identical money and stock once they hit the API — which is the actual
 * failure mode of the #335/#336 corruption class (a Boxes line posted
 * without `packSize` books 1 piece at $30 instead of 24 at $1.25).
 *
 * This file pins that invariant directly: receiving `{qty:1, unitCost:30,
 * packSize:24}` and `{qty:24, unitCost:1.25, packSize:null}` — the same 24
 * pieces at $1.25/piece, quoted two ways — must produce IDENTICAL
 * `stockMovement`/`stockLot`/`Product` writes on receive, and IDENTICAL
 * reversals on revertToDraft/voidBill.
 */

// VendorBillsService imports these at module scope for scanInvoice(); mock
// them so loading the service here never reaches a real SDK/native binary.
// receive/revertToDraft/voidBill never call either — mirrors
// vendor-bills.service.spec.ts's mocking style.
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

const D = (n: number | string) => new Prisma.Decimal(n);

/** The same 24 pieces @ $1.25/piece, quoted in BOXES on the supplier invoice. */
const BOXED_ITEM = { qty: D(1), unitCost: D(30), packSize: 24 as number | null };
/** The same 24 pieces @ $1.25/piece, quoted in PIECES on the supplier invoice. */
const PIECE_ITEM = { qty: D(24), unitCost: D(1.25), packSize: null as number | null };

const linkedItem = (overrides: Record<string, unknown> = {}) => ({
  id: "item-1",
  productId: "prod-1",
  description: "Widget 24pk",
  qty: D(1),
  unitCost: D(30),
  packSize: null as number | null,
  qtyReceived: null as Prisma.Decimal | null,
  product: { id: "prod-1", name: "Widget 24pk", currentStock: D(0), averageCost: null },
  ...overrides,
});

const bill = (overrides: Record<string, unknown> = {}) => ({
  id: "bill-1",
  billNumber: "BILL-2026-0042",
  supplierId: "sup-1",
  status: "DRAFT",
  billDate: new Date("2026-06-01"),
  receivedDate: null as Date | null,
  items: [linkedItem()],
  supplier: { id: "sup-1", name: "Acme Supply" },
  ...overrides,
});

/** Fresh service + prisma mock per call — the two denominations never share state. */
async function makeService(): Promise<{
  service: VendorBillsService;
  prisma: ReturnType<typeof createMockPrisma>;
}> {
  const prisma = createMockPrisma();
  stock = wireStockHelper(prisma, { ample: true });
  // receive() re-reads the bill inside its transaction (B285 row lock): repeat the last bill read
  prisma.vendorBill.findUnique.mockImplementation(
    () =>
      prisma.vendorBill.findUnique.mock.results.filter((r) => r.type === "return").at(-1)?.value,
  );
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
        },
      },
      // receive/revertToDraft/voidBill never touch alias resolution — a bare
      // stub is enough to satisfy the constructor (added by WP2).
      {
        provide: ProductAliasService,
        useValue: { resolveMany: jest.fn(), learn: jest.fn(), unlearn: jest.fn() },
      },
    ],
  }).compile();
  return { service: module.get<VendorBillsService>(VendorBillsService), prisma };
}

/** Receive one line (boxed or piece-denominated) against a product with the given starting state. */
async function receiveLine(
  item: Record<string, unknown>,
  startingProduct: { currentStock: Prisma.Decimal; averageCost: Prisma.Decimal | null },
) {
  const { service, prisma } = await makeService();
  prisma.vendorBill.findUnique.mockResolvedValueOnce(bill({ items: [linkedItem(item)] }));
  prisma.product.findFirst.mockResolvedValue({ ...startingProduct, costingMethod: "AVCO" });
  stock.setState((ids) => ids.map((id) => ({ id, ...startingProduct })));

  await service.receive("bill-1", undefined, "user-1");

  const movement: any = prisma.stockMovement.create.mock.calls[0][0].data;
  const lot: any = prisma.stockLot.create.mock.calls[0][0].data;
  const product: any = prisma.product.update.mock.calls[0][0].data;
  return {
    movementType: movement.type as string,
    movementQty: movement.quantity.toString(),
    movementUnitCost: movement.unitCost.toString(),
    movementAvgCostAfter: movement.avgCostAfter.toString(),
    movementStockAfter: movement.stockAfter.toString(),
    lotQty: lot.qty.toString(),
    lotRemainingQty: lot.remainingQty.toString(),
    lotUnitCost: lot.unitCost.toString(),
    productStockAfter: product.currentStock.toString(),
    productAverageCost:
      product.averageCost === undefined ? undefined : product.averageCost.toString(),
  };
}

/** Revert a fully-received line (boxed or piece-denominated) back to DRAFT. */
async function revertLine(
  item: Record<string, unknown>,
  receivedQty: Prisma.Decimal,
  postReceiveProduct: { currentStock: Prisma.Decimal; averageCost: Prisma.Decimal | null },
) {
  const { service, prisma } = await makeService();
  prisma.vendorBill.findUnique.mockResolvedValue(
    bill({
      status: "RECEIVED",
      receivedDate: new Date("2026-06-02"),
      items: [linkedItem({ ...item, qtyReceived: receivedQty })],
    }),
  );
  prisma.product.findFirst.mockResolvedValue(postReceiveProduct);
  stock.setState((ids) => ids.map((id) => ({ id, ...postReceiveProduct })));
  prisma.stockLot.findMany.mockResolvedValue([]);
  // B846: revert reads back the receipt row(s) receive() wrote — 24 pieces @ $1.25 either way.
  prisma.stockMovement.findMany.mockImplementation(async ({ where }: any) =>
    where.notes && typeof where.notes === "object"
      ? []
      : [
          {
            id: "mv-1",
            quantity: D(24),
            unitCost: D(1.25),
            effectiveAt: new Date("2026-06-01"),
          },
        ],
  );

  await service.revertToDraft("bill-1", "user-1");

  expect(prisma.stockMovement.deleteMany).not.toHaveBeenCalled();
  const reversal: any = prisma.stockMovement.create.mock.calls[0][0].data;
  const product: any = prisma.product.update.mock.calls[0][0].data;
  return {
    reversalType: reversal.type as string,
    reversalQty: reversal.quantity.toString(),
    reversalUnitCost: reversal.unitCost.toString(),
    productStockAfter: product.currentStock.toString(),
    productAverageCost:
      product.averageCost === undefined ? undefined : product.averageCost.toString(),
  };
}

/** Void a fully-received line (boxed or piece-denominated). */
async function voidLine(
  item: Record<string, unknown>,
  receivedQty: Prisma.Decimal,
  postReceiveProduct: { currentStock: Prisma.Decimal; averageCost: Prisma.Decimal | null },
) {
  const { service, prisma } = await makeService();
  prisma.vendorBill.findUnique.mockResolvedValue(
    bill({
      status: "RECEIVED",
      receivedDate: new Date("2026-06-02"),
      items: [linkedItem({ ...item, qtyReceived: receivedQty })],
    }),
  );
  prisma.product.findFirst.mockResolvedValue(postReceiveProduct);
  stock.setState((ids) => ids.map((id) => ({ id, ...postReceiveProduct })));
  prisma.stockLot.findMany.mockResolvedValue([]);
  // B846 sibling: void reads back the receipt row(s) receive() wrote — 24 pieces @ $1.25 either way.
  prisma.stockMovement.findMany.mockImplementation(async ({ where }: any) =>
    where.notes && typeof where.notes === "object"
      ? []
      : [{ id: "mv-1", quantity: D(24), unitCost: D(1.25), effectiveAt: new Date("2026-06-01") }],
  );

  await service.voidBill("bill-1", "user-1");

  const movement: any = prisma.stockMovement.create.mock.calls[0][0].data;
  const product: any = prisma.product.update.mock.calls[0][0].data;
  return {
    movementType: movement.type as string,
    movementQty: movement.quantity.toString(),
    movementUnitCost: movement.unitCost.toString(),
    movementAvgCostAfter: movement.avgCostAfter.toString(),
    movementStockAfter: movement.stockAfter.toString(),
    productStockAfter: product.currentStock.toString(),
    productAverageCost:
      product.averageCost === undefined ? undefined : product.averageCost.toString(),
  };
}

describe("VendorBillsService — receive-path denomination equivalence (WP6)", () => {
  describe("receive()", () => {
    it("moves IDENTICAL stock + AVCO for the boxed and piece denominations, from an empty product", async () => {
      const zeroStart = { currentStock: D(0), averageCost: null };
      const boxed = await receiveLine(BOXED_ITEM, zeroStart);
      const pieces = await receiveLine(PIECE_ITEM, zeroStart);

      expect(boxed).toEqual(pieces);

      // Pin the actual numbers too — a shared conversion bug that made BOTH
      // denominations equally wrong would still pass a bare mutual-equality
      // check. 1 case of 24 @ $30/case === 24 pieces @ $1.25/piece.
      expect(boxed.movementType).toBe("PURCHASE");
      expect(boxed.movementQty).toBe("24");
      expect(boxed.movementUnitCost).toBe("1.25");
      expect(boxed.movementAvgCostAfter).toBe("1.25");
      expect(boxed.movementStockAfter).toBe("24");
      expect(boxed.lotQty).toBe("24");
      expect(boxed.lotUnitCost).toBe("1.25");
      expect(boxed.productStockAfter).toBe("24");
      expect(boxed.productAverageCost).toBe("1.25");
    });

    it("stays IDENTICAL when blended into existing stock — not just the trivial zero-stock reset", async () => {
      const existingStock = { currentStock: D(10), averageCost: D(2) };
      const boxed = await receiveLine(BOXED_ITEM, existingStock);
      const pieces = await receiveLine(PIECE_ITEM, existingStock);

      expect(boxed).toEqual(pieces);

      // (10×2 + 24×1.25) / 34 = 50/34 = 1.470588... → 1.4706 (4dp half-up).
      expect(boxed.movementAvgCostAfter).toBe("1.4706");
      expect(boxed.movementStockAfter).toBe("34");
      expect(boxed.productAverageCost).toBe("1.4706");
      expect(boxed.productStockAfter).toBe("34");
    });
  });

  describe("W-3087 the stock moment", () => {
    it("receive() books the lot and the movement at the moment given, not the bill's day", async () => {
      const { service, prisma } = await makeService();
      prisma.vendorBill.findUnique.mockResolvedValueOnce(bill());
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(0), costingMethod: "AVCO" });
      stock.setState((ids) => ids.map((id) => ({ id, currentStock: D(0), averageCost: null })));
      const moment = new Date("2026-12-25T02:00:00.000Z");

      await service.receive("bill-1", undefined, "user-1", moment);

      expect(prisma.stockLot.create.mock.calls[0][0].data.purchaseDate).toEqual(moment);
      expect(prisma.stockMovement.create.mock.calls[0][0].data.effectiveAt).toEqual(moment);
    });
  });

  describe("W-3087 a bill dated ahead of now", () => {
    afterEach(() => jest.useRealTimers());

    it.each([
      ["later this UTC month: booked now", "2026-12-27", "2026-12-25T02:00:00.000Z"],
      ["in a later month: the bill's day, as before", "2027-01-02", "2027-01-02T00:00:00.000Z"],
      ["already past: the bill's day", "2026-12-01", "2026-12-01T00:00:00.000Z"],
    ])("%s", async (_name, day, booked) => {
      jest.useFakeTimers({ now: new Date("2026-12-25T02:00:00.000Z"), advanceTimers: true });
      const { service, prisma } = await makeService();
      const billDate = new Date(`${day}T00:00:00.000Z`);
      prisma.vendorBill.findUnique.mockResolvedValueOnce({ ...bill(), billDate });
      prisma.product.findFirst.mockResolvedValue({ currentStock: D(0), costingMethod: "AVCO" });
      stock.setState((ids) => ids.map((id) => ({ id, currentStock: D(0), averageCost: null })));

      await service.receive("bill-1", undefined, "user-1");

      const at = new Date(booked);
      expect(prisma.stockLot.create.mock.calls[0][0].data.purchaseDate).toEqual(at);
      expect(prisma.stockMovement.create.mock.calls[0][0].data.effectiveAt).toEqual(at);
    });
  });

  describe("W-2347: the line the bill form sends after the case hint is tapped", () => {
    it("15 cases of 30 at 30.00 books 450 pieces at 1.00 a piece", async () => {
      const r = await receiveLine(
        { qty: D(15), unitCost: D(30), packSize: 30 },
        { currentStock: D(0), averageCost: null },
      );
      expect(r.movementQty).toBe("450");
      expect(r.movementUnitCost).toBe("1");
      expect(r.productStockAfter).toBe("450");
    });
  });

  describe("revertToDraft()", () => {
    it("reverses each denomination by the exact same stock + AVCO delta receive() applied", async () => {
      // Both lines were received as 24 pieces @ $1.25/piece from empty stock
      // (averageCost reset to 1.25) — reverting must drain exactly that back out.
      const postReceive = { currentStock: D(24), averageCost: D(1.25) };
      const boxed = await revertLine(BOXED_ITEM, BOXED_ITEM.qty, postReceive);
      const pieces = await revertLine(PIECE_ITEM, PIECE_ITEM.qty, postReceive);

      expect(boxed).toEqual(pieces);
      // B846: the ledger is appended to, never deleted from — a signed PURCHASE reversal row.
      expect(boxed.reversalType).toBe("PURCHASE");
      expect(boxed.reversalQty).toBe("-24");
      expect(boxed.reversalUnitCost).toBe("1.25");
      expect(boxed.productStockAfter).toBe("0");
      // Reversal empties stock (24 - 24 = 0) — average is KEPT, not zeroed.
      expect(boxed.productAverageCost).toBeUndefined();
    });
  });

  describe("voidBill()", () => {
    it("posts an IDENTICAL compensating PURCHASE reversal for each denomination", async () => {
      const postReceive = { currentStock: D(24), averageCost: D(1.25) };
      const boxed = await voidLine(BOXED_ITEM, BOXED_ITEM.qty, postReceive);
      const pieces = await voidLine(PIECE_ITEM, PIECE_ITEM.qty, postReceive);

      expect(boxed).toEqual(pieces);
      expect(boxed.movementType).toBe("PURCHASE");
      expect(boxed.movementQty).toBe("-24");
      expect(boxed.movementUnitCost).toBe("1.25");
      // Reversal empties stock → average carried forward, not zeroed.
      expect(boxed.movementAvgCostAfter).toBe("1.25");
      expect(boxed.movementStockAfter).toBe("0");
      expect(boxed.productStockAfter).toBe("0");
      expect(boxed.productAverageCost).toBeUndefined();
    });
  });
});
