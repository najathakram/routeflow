import { Prisma } from "@prisma/client";
import { readStockPositions } from "./stock-position";

// W-1479: averageCost, lastPoCost and pricePerUnit ride on the stock read ONLY for a caller who may see cost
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

/** A RECEIVED PO as the history read returns it, newest first (createdAt desc, id desc). */
const received = (id: string, ...items: { productId: string; unitCost: number }[]) => ({
  id,
  items: items.map((i) => ({ productId: i.productId, unitCost: D(i.unitCost) })),
});

/**
 * The fake honours the per-product read: the first PO (history is newest first) that holds the product,
 * with that product's lines only, highest id first, `take` applied. Mock proof only: the where / orderBy
 * shape is proven on a real Postgres by the DB lane (no .db.spec covers this read yet).
 */
function makeDb(products: unknown[], history: ReturnType<typeof received>[]) {
  return {
    product: { findMany: jest.fn().mockResolvedValue(products) },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    purchaseOrder: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn(async (args: any) => {
        const id = args.where.items.some.productId;
        const po = history.find((h) => h.items.some((i) => i.productId === id));
        if (!po) return null;
        const lines = po.items
          .filter((i) => i.productId === id)
          .slice()
          .reverse();
        return { items: lines.slice(0, args.select.items.take) };
      }),
    },
  } as any;
}

describe("readStockPositions cost fields (W-1479)", () => {
  it("a caller who may not see cost gets none: no keys, no history read, no cost columns selected", async () => {
    const db = makeDb([product(P)], [received("po1", { productId: P, unitCost: 4.1 })]);
    const res = await readStockPositions(db, T, [P], {}, false);
    const item = res.items[0] as unknown as Record<string, unknown>;
    expect(item).not.toHaveProperty("averageCost");
    expect(item).not.toHaveProperty("lastPoCost");
    expect(item).not.toHaveProperty("pricePerUnit");
    expect(item.averageCost).toBeUndefined();
    expect(item.lastPoCost).toBeUndefined();
    expect(item.pricePerUnit).toBeUndefined();
    expect(
      db.purchaseOrder.findMany.mock.calls.some((c: any) => c[0].where.status === "RECEIVED"),
    ).toBe(false);
    expect(db.product.findMany.mock.calls[0][0].select.averageCost).toBeUndefined();
  });

  it("a cost viewer gets the effective average, the newest RECEIVED line's cost and the price", async () => {
    const db = makeDb(
      [product(P)],
      [
        received("po-new", { productId: P, unitCost: 4.1 }),
        received("po-old", { productId: P, unitCost: 3.9 }),
      ],
    );
    const res = await readStockPositions(db, T, [P], {}, true);
    expect(res.items[0]).toMatchObject({ averageCost: 4.25, lastPoCost: 4.1, pricePerUnit: 5.5 });
    const q = db.purchaseOrder.findFirst.mock.calls[0][0];
    expect(q.where.status).toBe("RECEIVED");
    expect(q.orderBy).toEqual([{ createdAt: "desc" }, { id: "desc" }]);
  });

  it("with no received history lastPoCost is null; a never-costed product has a null average", async () => {
    const db = makeDb([product(P, { averageCost: null })], []);
    const res = await readStockPositions(db, T, [P], {}, true);
    expect(res.items[0]).toMatchObject({ averageCost: null, lastPoCost: null, pricePerUnit: 5.5 });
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
    expect(res.items.map((i) => i.lastPoCost)).toEqual([4.1, 9]);
  });

  it("a product whose only receipt is older than many newer POs still gets its cost (no window)", async () => {
    const history = [
      ...Array.from({ length: 700 }, (_, i) => received(`new${i}`, { productId: Q, unitCost: 9 })),
      received("old", { productId: P, unitCost: 3.3 }),
    ];
    const db = makeDb([product(P), product(Q)], history);
    const res = await readStockPositions(db, T, [P, Q], {}, true);
    expect(res.items.map((i) => i.lastPoCost)).toEqual([3.3, 9]);
  });

  it("two lines of one product on the same PO: the higher line id wins, so a tie is stable", async () => {
    const db = makeDb(
      [product(P)],
      [received("po1", { productId: P, unitCost: 4.7 }, { productId: P, unitCost: 4.2 })],
    );
    const res = await readStockPositions(db, T, [P], {}, true);
    expect(res.items[0].lastPoCost).toBe(4.7);
    const q = db.purchaseOrder.findFirst.mock.calls[0][0];
    expect(q.select.items.orderBy).toEqual({ id: "desc" });
  });

  it("STANDARD costing reads the standard cost through the one effective-cost rule", async () => {
    const db = makeDb([product(P, { costingMethod: "STANDARD", standardCost: D(3.5) })], []);
    const res = await readStockPositions(db, T, [P], {}, true);
    expect(res.items[0].averageCost).toBe(3.5);
  });
});
