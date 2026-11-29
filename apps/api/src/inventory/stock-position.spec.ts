import { OrderStatus, Prisma } from "@prisma/client";
import { MAX_STOCK_POSITION_IDS as SHARED_MAX } from "@routeflow/types";
import { openOrderLinesWithOrderCount } from "../orders/open-order-lines";
import { CARD_OPEN_STATUSES } from "../products/product-open-orders.service";
import { MAX_STOCK_POSITION_IDS, RESERVED_ORDER_CAP, readStockPositions } from "./stock-position";

jest.mock("../orders/open-order-lines", () => ({ openOrderLinesWithOrderCount: jest.fn() }));

// W-1478 T1-T5, T7: the pure stock-position read, over a mocked tenant client. "Reserved" is the product
// page's open-orders rule (one definition), so the open-order read is mocked at the module boundary.
const P = "11111111-1111-4111-8111-111111111111";
const T = "tenant-test";
const D = (n: number) => new Prisma.Decimal(n);
const openReads = openOrderLinesWithOrderCount as jest.Mock;

function makeDb() {
  return {
    product: { findMany: jest.fn().mockResolvedValue([]) },
    purchaseOrder: { findMany: jest.fn().mockResolvedValue([]) },
  } as any;
}

const oLine = (
  status: OrderStatus,
  qty: number,
  deliveredQty = 0,
  remainingQty = qty,
  productId = P,
) => ({
  productId,
  status,
  qty,
  deliveredQty,
  remainingQty,
});

function poLine(poId: string, status: string, ordered: number, received: number) {
  return { poId, status, item: { productId: P, qtyOrdered: D(ordered), qtyReceived: D(received) } };
}

/** Purchase orders as the read returns them: read THROUGH PurchaseOrder (its tenantId is always set, B929). */
const pos = (...ls: ReturnType<typeof poLine>[]) =>
  [...new Set(ls.map((l) => l.poId))].map((id) => ({
    id,
    status: ls.find((l) => l.poId === id)!.status,
    items: ls.filter((l) => l.poId === id).map((l) => l.item),
  }));

function t1Db() {
  const db = makeDb();
  db.product.findMany.mockResolvedValue([{ id: P, currentStock: D(24), kind: "SIMPLE" }]);
  db.purchaseOrder.findMany.mockResolvedValue(
    pos(
      poLine("po1", "SENT", 20, 8),
      poLine("po2", "PARTIAL", 10, 10),
      poLine("po3", "DRAFT", 12, 0),
    ),
  );
  return db;
}

beforeEach(() => {
  openReads.mockReset();
  // PENDING 4 (billed 0), OUT_FOR_DELIVERY 2, PARTIALLY_DELIVERED 5 with 3 delivered (remaining 2).
  openReads.mockResolvedValue({
    lines: [
      oLine(OrderStatus.PENDING, 4),
      oLine(OrderStatus.OUT_FOR_DELIVERY, 2),
      oLine(OrderStatus.PARTIALLY_DELIVERED, 5, 3, 5),
    ],
    ordersRead: 3,
  });
});

describe("readStockPositions", () => {
  it("T1: available, reserved (open-orders rule), on hand, incoming and drafts", async () => {
    const db = t1Db();
    const res = await readStockPositions(db, T, [P]);
    expect(res).toEqual({
      reservedComplete: true,
      items: [
        {
          productId: P,
          availablePieces: 24,
          reservedPieces: 8,
          onHandPieces: 32,
          incomingPieces: 12,
          incomingPoCount: 1,
          draftPieces: 12,
        },
      ],
    });
    expect(openReads).toHaveBeenCalledWith(db, {
      tenantId: T,
      productId: [P],
      statuses: CARD_OPEN_STATUSES,
      take: RESERVED_ORDER_CAP,
      excludeCounterSales: true,
    });
  });

  it("T2: excludePoId leaves that PO out of the query", async () => {
    const db = t1Db();
    db.purchaseOrder.findMany.mockResolvedValue(pos(poLine("po2", "PARTIAL", 10, 10)));
    const res = await readStockPositions(db, T, [P], { excludePoId: "po1" });
    expect(db.purchaseOrder.findMany.mock.calls[0][0].where).toEqual({
      items: { some: { productId: { in: [P] } } },
      status: { in: ["DRAFT", "SENT", "PARTIAL"] },
      id: { not: "po1" },
    });
    expect(res.items[0].incomingPieces).toBe(0);
    expect(res.items[0].incomingPoCount).toBe(0);
  });

  it("T3: a RECIPE product has null stock but still carries incoming", async () => {
    const db = t1Db();
    db.product.findMany.mockResolvedValue([{ id: P, currentStock: D(24), kind: "RECIPE" }]);
    const [item] = (await readStockPositions(db, T, [P])).items;
    expect(item.availablePieces).toBeNull();
    expect(item.reservedPieces).toBeNull();
    expect(item.onHandPieces).toBeNull();
    expect(item.incomingPieces).toBe(12);
    expect(item.draftPieces).toBe(12);
  });

  it("T4: a fully delivered part-delivered line and a billed-out line reserve nothing", async () => {
    openReads.mockResolvedValue({
      lines: [oLine(OrderStatus.PARTIALLY_DELIVERED, 5, 5, 5), oLine(OrderStatus.PENDING, 3, 0, 0)],
      ordersRead: 2,
    });
    const [item] = (await readStockPositions(t1Db(), T, [P])).items;
    expect(item.reservedPieces).toBe(0);
    expect(item.onHandPieces).toBe(24);
  });

  it("T4: lines are summed per product and rounded to 3 dp", async () => {
    const db = t1Db();
    db.product.findMany.mockResolvedValue([
      { id: P, currentStock: D(1), kind: "SIMPLE" },
      { id: "other", currentStock: D(1), kind: "SIMPLE" },
    ]);
    openReads.mockResolvedValue({
      lines: [
        oLine(OrderStatus.PENDING, 0.1),
        oLine(OrderStatus.CONFIRMED, 0.2),
        oLine(OrderStatus.PENDING, 3, 0, 3, "other"),
      ],
      ordersRead: 3,
    });
    const res = await readStockPositions(db, T, [P, "other"]);
    expect(res.items.map((i) => i.reservedPieces)).toEqual([0.3, 3]);
  });

  it("T4: a full order window reports reservedComplete false", async () => {
    openReads.mockResolvedValue({ lines: [], ordersRead: RESERVED_ORDER_CAP });
    expect((await readStockPositions(t1Db(), T, [P])).reservedComplete).toBe(false);
  });

  it("T5: an empty list returns no items and never queries", async () => {
    const db = makeDb();
    expect(await readStockPositions(db, T, [])).toEqual({ items: [], reservedComplete: true });
    expect(await readStockPositions(db, T, [""])).toEqual({ items: [], reservedComplete: true });
    expect(db.product.findMany).not.toHaveBeenCalled();
    expect(openReads).not.toHaveBeenCalled();
  });

  it("T5: the API cap mirrors the shared @routeflow/types cap (a value import would crash dist)", () => {
    expect(MAX_STOCK_POSITION_IDS).toBe(SHARED_MAX);
  });

  it("T5: 201 ids use 200; duplicates collapse", async () => {
    const db = makeDb();
    const ids = Array.from({ length: MAX_STOCK_POSITION_IDS + 1 }, (_, i) => `id-${i}`);
    await readStockPositions(db, T, [...ids, "id-0", "id-1"]);
    const used = db.product.findMany.mock.calls[0][0].where.id.in as string[];
    expect(used).toHaveLength(200);
    expect(new Set(used).size).toBe(200);
    expect(used[0]).toBe("id-0");
  });

  it("T5: unknown products are absent and items keep input order", async () => {
    const db = makeDb();
    openReads.mockResolvedValue({ lines: [], ordersRead: 0 });
    db.product.findMany.mockResolvedValue([
      { id: "b", currentStock: D(2), kind: "SIMPLE" },
      { id: "a", currentStock: D(1), kind: "SIMPLE" },
    ]);
    const res = await readStockPositions(db, T, ["a", "zzz", "b"]);
    expect(res.items.map((i) => i.productId)).toEqual(["a", "b"]);
  });

  it("T7: every read goes through the one client supplied and rounds to 3 dp", async () => {
    const db = t1Db();
    db.product.findMany.mockResolvedValue([{ id: P, currentStock: "2.0004", kind: "SIMPLE" }]);
    const [item] = (await readStockPositions(db, T, [P])).items;
    expect(item.availablePieces).toBe(2);
    expect(db.product.findMany).toHaveBeenCalledTimes(1);
    expect(db.purchaseOrder.findMany).toHaveBeenCalledTimes(1);
    expect(db.purchaseOrder.findMany.mock.calls[0][0].select.items.where).toEqual({
      productId: { in: [P] },
    });
    expect(openReads.mock.calls[0][0]).toBe(db);
  });
});
