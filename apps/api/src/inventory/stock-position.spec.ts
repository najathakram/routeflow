import { OrderStatus, Prisma } from "@prisma/client";
import { MAX_STOCK_POSITION_IDS as SHARED_MAX } from "@routeflow/types";
import {
  IN_BUILDING_ORDER_STATUSES,
  MAX_STOCK_POSITION_IDS,
  RESERVED_ORDER_CAP,
  readStockPositions,
} from "./stock-position";

// W-1478 T1-T5, T7, over an in-memory tenant client. Owner ruling 2026-11-30: "On hand" is what is in the
// building until delivered, so Reserved is what placed orders still have to DELIVER from the building
// (PENDING, CONFIRMED, the undelivered rest of PARTIALLY_DELIVERED), whatever has been invoiced. Goods on a
// truck (OUT_FOR_DELIVERY) are not in the building. The fake honours the status / product / counter-sale
// filters it is sent and also serves ISSUED invoices, so a read that subtracts billing shows a wrong VALUE.
const P = "11111111-1111-4111-8111-111111111111";
const T = "tenant-test";
const D = (n: number) => new Prisma.Decimal(n);

interface FakeOrderLine {
  id: string;
  productId: string;
  status: string;
  qty: number;
  deliveredQty: number;
  /** The sale-time unit snapshot; all null on an old-style boxed line (qty is in BOXES). */
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
  unitLabel?: string | null;
}
interface FakeOrder {
  id: string;
  status: OrderStatus;
  counterSale: boolean;
  lineItems: FakeOrderLine[];
}
let lineSeq = 0;
const ord = (
  status: OrderStatus,
  qty: number,
  deliveredQty = 0,
  productId = P,
  over: Partial<FakeOrder> = {},
): FakeOrder => {
  lineSeq += 1;
  return {
    id: `o${lineSeq}`,
    status,
    counterSale: false,
    lineItems: [{ id: `l${lineSeq}`, productId, status: "PENDING", qty, deliveredQty }],
    ...over,
  };
};

const inIds = (id: string, f: string | { in: string[] }) =>
  typeof f === "string" ? id === f : f.in.includes(id);

/** Orders and ISSUED invoice lines ({ orderItemId, qty }) the fake client holds. */
let orders: FakeOrder[] = [];
let issued: { orderItemId: string; qty: number }[] = [];

function makeDb() {
  return {
    product: { findMany: jest.fn().mockResolvedValue([]) },
    purchaseOrder: { findMany: jest.fn().mockResolvedValue([]) },
    order: {
      findMany: jest.fn(async (args: any) => {
        const w = args.where;
        const lineWhere = args.select.lineItems.where;
        return orders
          .filter(
            (o) =>
              w.status.in.includes(o.status) &&
              (w.counterSale === false ? !o.counterSale : true) &&
              o.lineItems.some((l) => inIds(l.productId, w.lineItems.some.productId)),
          )
          .slice(0, args.take)
          .map((o) => ({
            ...o,
            createdAt: new Date("2026-11-01T00:00:00Z"),
            orderDate: null,
            customer: { id: "c-acme", businessName: "Acme Foods" },
            customerId: "c-acme",
            orderNumber: null,
            lineItems: o.lineItems.filter(
              (l) => inIds(l.productId, lineWhere.productId) && l.status !== "CANCELLED",
            ),
          }));
      }),
    },
    invoice: {
      findMany: jest.fn(async (args: any) => {
        const ids: string[] = args.where.items.some.orderItemId.in;
        const items = issued.filter((i) => ids.includes(i.orderItemId));
        return items.length ? [{ items }] : [];
      }),
    },
  } as any;
}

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
  lineSeq = 0;
  issued = [];
  // PENDING 4, CONFIRMED 3, OUT_FOR_DELIVERY 2 (on a truck), PARTIALLY_DELIVERED 5 with 3 delivered.
  orders = [
    ord(OrderStatus.PENDING, 4),
    ord(OrderStatus.CONFIRMED, 3),
    ord(OrderStatus.OUT_FOR_DELIVERY, 2),
    ord(OrderStatus.PARTIALLY_DELIVERED, 5, 3),
  ];
});

describe("readStockPositions", () => {
  it("T1: available, reserved (still to deliver from the building), on hand, incoming and drafts", async () => {
    const db = t1Db();
    const res = await readStockPositions(db, T, [P]);
    expect(res).toEqual({
      reservedComplete: true,
      items: [
        {
          productId: P,
          availablePieces: 24,
          reservedPieces: 9, // 4 + 3 + (5 - 3); the 2 on the truck are not in the building
          onHandPieces: 33,
          incomingPieces: 12,
          incomingPoCount: 1,
          draftPieces: 12,
        },
      ],
    });
    const args = db.order.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      tenantId: T,
      status: { in: IN_BUILDING_ORDER_STATUSES },
      counterSale: false,
      lineItems: { some: { productId: { in: [P] } } },
    });
    expect(args.take).toBe(RESERVED_ORDER_CAP);
    expect(args.select.lineItems.where).toEqual({
      productId: { in: [P] },
      status: { not: "CANCELLED" },
    });
    expect([...IN_BUILDING_ORDER_STATUSES].sort()).toEqual(
      [OrderStatus.CONFIRMED, OrderStatus.PARTIALLY_DELIVERED, OrderStatus.PENDING].sort(),
    );
  });

  it("owner ruling: a CONFIRMED order already invoiced at order time (deposit-at-order) still counts as Reserved", async () => {
    orders = [ord(OrderStatus.CONFIRMED, 6)];
    issued = [{ orderItemId: "l1", qty: 6 }]; // invoice.depositCollectAtOrder: billed in full at order time
    const db = t1Db();
    const [item] = (await readStockPositions(db, T, [P])).items;
    expect(item.reservedPieces).toBe(6);
    expect(item.onHandPieces).toBe(30);
    expect(db.invoice.findMany).not.toHaveBeenCalled(); // billing never decides what is in the building
  });

  it("owner ruling: an OUT_FOR_DELIVERY order is on a truck, not in the building, so it reserves nothing", async () => {
    orders = [ord(OrderStatus.OUT_FOR_DELIVERY, 7)];
    const [item] = (await readStockPositions(t1Db(), T, [P])).items;
    expect(item.reservedPieces).toBe(0);
    expect(item.onHandPieces).toBe(24);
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

  it("T4: a fully delivered part-delivered line, a cancelled line and a counter sale reserve nothing", async () => {
    const cancelled = ord(OrderStatus.PENDING, 8);
    cancelled.lineItems[0].status = "CANCELLED";
    orders = [
      ord(OrderStatus.PARTIALLY_DELIVERED, 5, 5),
      cancelled,
      ord(OrderStatus.PENDING, 9, 0, P, { counterSale: true }),
    ];
    const [item] = (await readStockPositions(t1Db(), T, [P])).items;
    expect(item.reservedPieces).toBe(0);
    expect(item.onHandPieces).toBe(24);
  });

  it("MINOR-1: an old-style boxed line (qty in boxes, no split) reserves boxes x pieces per box", async () => {
    const db = t1Db();
    db.product.findMany.mockResolvedValue([
      { id: P, currentStock: D(24), kind: "SIMPLE", unitsPerBox: 12 },
    ]);
    const legacy = ord(OrderStatus.CONFIRMED, 2); // 2 BOXES of a 12-pack, no box/piece split stored
    Object.assign(legacy.lineItems[0], {
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      unitLabel: null,
    });
    const partLegacy = ord(OrderStatus.PARTIALLY_DELIVERED, 3, 1); // 3 boxes, 1 box delivered: 2 boxes left
    Object.assign(partLegacy.lineItems[0], {
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      unitLabel: null,
    });
    const split = ord(OrderStatus.PENDING, 14); // a box-split line: qty already in pieces (1 box + 2)
    Object.assign(split.lineItems[0], { boxes: 1, pieces: 2, unitsPerBox: 12, unitLabel: null });
    orders = [legacy, partLegacy, split];
    const [item] = (await readStockPositions(db, T, [P])).items;
    expect(item.reservedPieces).toBe(2 * 12 + 2 * 12 + 14);
    expect(item.onHandPieces).toBe(24 + 62);
    expect(db.product.findMany.mock.calls[0][0].select).toEqual({
      id: true,
      currentStock: true,
      kind: true,
      unitsPerBox: true,
    });
    expect(db.order.findMany.mock.calls[0][0].select.lineItems.select).toEqual({
      productId: true,
      qty: true,
      deliveredQty: true,
      boxes: true,
      pieces: true,
      unitsPerBox: true,
      unitLabel: true,
    });
  });

  it("T4: lines are summed per product and rounded to 3 dp", async () => {
    const db = t1Db();
    db.product.findMany.mockResolvedValue([
      { id: P, currentStock: D(1), kind: "SIMPLE" },
      { id: "other", currentStock: D(1), kind: "SIMPLE" },
    ]);
    orders = [
      ord(OrderStatus.PENDING, 0.1),
      ord(OrderStatus.CONFIRMED, 0.2),
      ord(OrderStatus.PENDING, 3, 0, "other"),
    ];
    const res = await readStockPositions(db, T, [P, "other"]);
    expect(res.items.map((i) => i.reservedPieces)).toEqual([0.3, 3]);
  });

  it("T4: a full order window reports reservedComplete false", async () => {
    orders = Array.from({ length: RESERVED_ORDER_CAP }, () => ord(OrderStatus.PENDING, 1));
    const res = await readStockPositions(t1Db(), T, [P]);
    expect(res.reservedComplete).toBe(false);
    expect(res.items[0].reservedPieces).toBe(RESERVED_ORDER_CAP);
  });

  it("T5: an empty list returns no items and never queries", async () => {
    const db = makeDb();
    expect(await readStockPositions(db, T, [])).toEqual({ items: [], reservedComplete: true });
    expect(await readStockPositions(db, T, [""])).toEqual({ items: [], reservedComplete: true });
    expect(db.product.findMany).not.toHaveBeenCalled();
    expect(db.order.findMany).not.toHaveBeenCalled();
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
    orders = [];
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
    expect(db.order.findMany).toHaveBeenCalledTimes(1);
    expect(db.purchaseOrder.findMany).toHaveBeenCalledTimes(1);
    expect(db.purchaseOrder.findMany.mock.calls[0][0].select.items.where).toEqual({
      productId: { in: [P] },
    });
  });
});
