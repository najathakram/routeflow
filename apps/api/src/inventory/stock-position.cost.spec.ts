import { Prisma } from "@prisma/client";
import { readStockPositions } from "./stock-position";

// W-1479: averageCost, lastPoPrice and pricePerUnit ride on the stock read ONLY for a caller who may see cost
// (the service decides with maySeeCost, common/cost-fields.ts). Over an in-memory tenant client.
const P = "11111111-1111-4111-8111-111111111111";
const Q = "22222222-2222-4222-8222-222222222222";
const T = "tenant-test";
const D = (n: number) => new Prisma.Decimal(n);

const product = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  currentStock: D(10),
  kind: "SIMPLE",
  unitsPerBox: D(1),
  averageCost: D(4.25),
  costingMethod: "AVERAGE",
  standardCost: null,
  pricePerUnit: D(5.5),
  ...over,
});

/** A PO as the price read returns it (newest first); `qtyReceived > 0` lines only, as the real `where` filters. */
const received = (id: string, ...items: { productId: string; unitCost: number }[]) => ({
  id,
  items: items.map((i) => ({ productId: i.productId, unitCost: D(i.unitCost) })),
});

/**
 * The fake serves the price read: it pages by cursor over `history` (newest first) and returns only the asked
 * products' lines. Mock proof of the loop only; the where / orderBy / tenant scope are proven on a real Postgres by
 * stock-position-cost.db.spec.ts.
 */
function makeDb(products: unknown[], history: ReturnType<typeof received>[]) {
  return {
    product: { findMany: jest.fn().mockResolvedValue(products) },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    purchaseOrder: {
      findMany: jest.fn(async (args: any) => {
        if (!args.where.items.some.qtyReceived) return [];
        const ids: string[] = args.where.items.some.productId.in;
        const rows = history
          .filter((h) => h.id !== args.where.id?.not)
          .filter((h) => h.items.some((i) => ids.includes(i.productId)));
        const start = args.cursor ? rows.findIndex((r) => r.id === args.cursor.id) + 1 : 0;
        return rows.slice(start, start + args.take).map((h) => ({
          id: h.id,
          items: h.items.filter((i) => ids.includes(i.productId)),
        }));
      }),
    },
  } as any;
}

const historyCalls = (db: any) =>
  db.purchaseOrder.findMany.mock.calls.filter((c: any) => c[0].where.items.some.qtyReceived);

describe("readStockPositions cost fields (W-1479)", () => {
  it("a caller who may not see cost gets none: no keys, no history read, no cost columns selected", async () => {
    const db = makeDb([product(P)], [received("po1", { productId: P, unitCost: 4.1 })]);
    const res = await readStockPositions(db, T, [P], {}, false);
    const item = res.items[0] as unknown as Record<string, unknown>;
    expect(item).not.toHaveProperty("averageCost");
    expect(item).not.toHaveProperty("lastPoPrice");
    expect(item).not.toHaveProperty("pricePerUnit");
    expect(item.averageCost).toBeUndefined();
    expect(item.lastPoPrice).toBeUndefined();
    expect(item.pricePerUnit).toBeUndefined();
    expect(historyCalls(db)).toHaveLength(0);
    expect(db.product.findMany.mock.calls[0][0].select.averageCost).toBeUndefined();
  });

  it("a cost viewer gets the effective average, the newest PO's line price and the price", async () => {
    const db = makeDb(
      [product(P)],
      [
        received("po-new", { productId: P, unitCost: 4.1 }),
        received("po-old", { productId: P, unitCost: 3.9 }),
      ],
    );
    const res = await readStockPositions(db, T, [P], {}, true);
    expect(res.items[0]).toMatchObject({ averageCost: 4.25, lastPoPrice: 4.1, pricePerUnit: 5.5 });
    const q = historyCalls(db)[0][0];
    expect(q.where.status).toEqual({ in: ["PARTIAL", "RECEIVED", "CLOSED"] });
    expect(q.where.items.some.qtyReceived).toEqual({ gt: 0 });
    expect(q.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
    expect(q.take).toBe(50);
  });

  it("with no received history lastPoPrice is null; a never-costed product has a null average", async () => {
    const db = makeDb([product(P, { averageCost: null })], []);
    const res = await readStockPositions(db, T, [P], {}, true);
    expect(res.items[0]).toMatchObject({ averageCost: null, lastPoPrice: null, pricePerUnit: 5.5 });
  });

  it("the newest PO wins per product; a PO that lacks the product does not shadow an older one", async () => {
    const db = makeDb(
      [product(P), product(Q)],
      [
        received("po3", { productId: Q, unitCost: 9 }),
        received("po2", { productId: P, unitCost: 4.1 }),
        received("po1", { productId: P, unitCost: 3.9 }, { productId: Q, unitCost: 8 }),
      ],
    );
    const res = await readStockPositions(db, T, [P, Q], {}, true);
    expect(res.items.map((i) => i.lastPoPrice)).toEqual([4.1, 9]);
  });

  it("pages by cursor until every product is priced: an old receipt behind many newer POs is still found", async () => {
    const history = [
      ...Array.from({ length: 120 }, (_, i) => received(`new${i}`, { productId: Q, unitCost: 9 })),
      received("old", { productId: P, unitCost: 3.3 }),
    ];
    const db = makeDb([product(P), product(Q)], history);
    const res = await readStockPositions(db, T, [P, Q], {}, true);
    expect(res.items.map((i) => i.lastPoPrice)).toEqual([3.3, 9]);
    expect(historyCalls(db)).toHaveLength(3); // 50 + 50 + 21, each page bounded
    expect(historyCalls(db)[1][0].cursor).toEqual({ id: "new49" });
  });

  it("stops after the first page when every product is priced", async () => {
    const history = Array.from({ length: 80 }, (_, i) =>
      received(`n${i}`, { productId: P, unitCost: 4 }),
    );
    const db = makeDb([product(P)], history);
    await readStockPositions(db, T, [P], {}, true);
    expect(historyCalls(db)).toHaveLength(1);
  });

  it("excludePoId is applied to the price read, so an edited PO is not compared with itself", async () => {
    const db = makeDb(
      [product(P)],
      [
        received("po-edit", { productId: P, unitCost: 4.9 }),
        received("po-old", { productId: P, unitCost: 3.9 }),
      ],
    );
    const res = await readStockPositions(db, T, [P], { excludePoId: "po-edit" }, true);
    expect(res.items[0].lastPoPrice).toBe(3.9);
    expect(historyCalls(db)[0][0].where.id).toEqual({ not: "po-edit" });
  });

  it("two lines of one product on the same PO: the highest unit cost, whatever the line order", async () => {
    for (const lines of [
      [4.7, 4.2],
      [4.2, 4.7],
    ]) {
      const db = makeDb(
        [product(P)],
        [received("po1", ...lines.map((c) => ({ productId: P, unitCost: c })))],
      );
      const res = await readStockPositions(db, T, [P], {}, true);
      expect(res.items[0].lastPoPrice).toBe(4.7);
    }
  });

  it("STANDARD costing reads the standard cost through the one effective-cost rule", async () => {
    const db = makeDb([product(P, { costingMethod: "STANDARD", standardCost: D(3.5) })], []);
    const res = await readStockPositions(db, T, [P], {}, true);
    expect(res.items[0].averageCost).toBe(3.5);
  });
});
