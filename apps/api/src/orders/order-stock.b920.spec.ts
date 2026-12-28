import { ConflictException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  CUSTOMER_INSUFFICIENT_STOCK_MESSAGE,
  decrementStockForSale,
  type OrderStockDeps,
} from "./order-stock";
import { createMockPrisma } from "../testing/prisma-mock";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";

/**
 * B920: the oversell check in `decrementStockForSale` compared EACH line against `currentStock`
 * separately, so two lines of the same product (3 + 3 pieces against 5 on hand) both passed and
 * stock went to -1 even with `allowOversell` false (a buyer cart). The check must test the
 * PER-PRODUCT total, the same aggregate the decrement writes and the backorder marker reads.
 */

const D = (n: number | string) => new Prisma.Decimal(n);
const warn = jest.fn();
const deps: OrderStockDeps = { logger: { warn }, tenantId: "t-1" };
const event = { orderId: "o-1", notes: "CREATE", performedById: "u-1" };

type P = { id: string; name: string; currentStock: number; unitsPerBox: number | null };

function fakeTx(products: P[]) {
  const isSql = (v: any) => typeof v?.sql === "string" && Array.isArray(v?.values);
  const flat = (v: any): any[] =>
    v == null ? [] : isSql(v) ? flat(v.values) : Array.isArray(v) ? v.flatMap(flat) : [v];
  const byId = (id: string) => products.find((p) => p.id === id)!;
  const tx: any = {
    $executeRaw: jest.fn().mockResolvedValue(0), // the FOR UPDATE lock
    product: {
      findMany: jest.fn(async ({ where }: any) =>
        products.filter((p) => where.id.in.includes(p.id)),
      ),
      findFirst: jest.fn(async () => ({
        costingMethod: "AVCO",
        averageCost: D(2),
        standardCost: null,
      })),
      update: jest.fn(async ({ where, data }: any) => {
        const p = byId(where.id);
        p.currentStock = Number(data.currentStock); // the stock helper writes the counter absolute
        return { ...p, currentStock: D(p.currentStock) };
      }),
    },
    stockLot: { findMany: jest.fn().mockResolvedValue([]) },
    stockMovement: { create: jest.fn(async () => ({ id: "m" })) },
  };
  // the stock helper reads the locked counter from the same in-memory products
  const stock = wireStockHelper(createMockPrisma(), {
    stateOf: (ids) => products.filter((p) => ids.includes(p.id)),
  });
  const wrapped = stock.wrapTx(tx);
  const rows = () =>
    tx.stockMovement.create.mock.calls.map(([{ data }]: any) => ({
      productId: data.productId,
      quantity: Number(data.quantity),
      stockAfter: Number(data.stockAfter),
    }));
  return { tx: wrapped, rows };
}

const mango = (stock = 5): P => ({
  id: "mango",
  name: "Mango",
  currentStock: stock,
  unitsPerBox: null,
});
const water = (stock = 20): P => ({
  id: "water",
  name: "Water 12pk",
  currentStock: stock,
  unitsPerBox: 12,
});

async function refusal(run: () => Promise<unknown>): Promise<ConflictException> {
  try {
    await run();
  } catch (e) {
    return e as ConflictException;
  }
  throw new Error("expected a ConflictException, but the call resolved");
}

describe("B920 — decrementStockForSale tests the per-product total, not each line", () => {
  beforeEach(() => warn.mockClear());

  it("a buyer's two lines of 3 against 5 are refused with the fixed copy; nothing is written", async () => {
    const products = [mango()];
    const { tx, rows } = fakeTx(products);

    const err = await refusal(() =>
      decrementStockForSale(
        deps,
        tx,
        [
          { productId: "mango", qty: 3 },
          { productId: "mango", qty: 3 },
        ],
        false,
        { ...event, customerFacing: true },
      ),
    );

    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      code: "INSUFFICIENT_STOCK",
      message: CUSTOMER_INSUFFICIENT_STOCK_MESSAGE,
    });
    expect(products[0].currentStock).toBe(5);
    expect(rows()).toEqual([]);
  });

  it("staff (no oversell) get ONE entry per short product carrying the product totals", async () => {
    const products = [mango()];
    const { tx } = fakeTx(products);

    const err = await refusal(() =>
      decrementStockForSale(
        deps,
        tx,
        [
          { productId: "mango", qty: 3 },
          { productId: "mango", qty: 3 },
        ],
        false,
        event,
      ),
    );

    const message = (err.getResponse() as any).message as string;
    expect(message).toBe("Insufficient stock: Mango (available: 5, requested: 6)");
    expect(products[0].currentStock).toBe(5);
  });

  it("two lines that together fit (2 + 3 of 5) go through as ONE decrement and ONE SALE row", async () => {
    const products = [mango()];
    const { tx, rows } = fakeTx(products);

    await decrementStockForSale(
      deps,
      tx,
      [
        { productId: "mango", qty: 2 },
        { productId: "mango", qty: 3 },
      ],
      false,
      event,
    );

    expect(products[0].currentStock).toBe(0);
    expect(rows()).toEqual([{ productId: "mango", quantity: -5, stockAfter: 0 }]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("sums in PIECES across unit shapes: two box-unaware 1-box lines of a 12-pack vs 20 on hand", async () => {
    const products = [water(20)];
    const { tx } = fakeTx(products);

    const err = await refusal(() =>
      decrementStockForSale(
        deps,
        tx,
        [
          { productId: "water", qty: 1 },
          { productId: "water", qty: 1 },
        ],
        false,
        { ...event, customerFacing: true },
      ),
    );

    expect(err.getResponse()).toMatchObject({ code: "INSUFFICIENT_STOCK" });
    expect(products[0].currentStock).toBe(20);
  });

  it("mixed shapes: a box-split line (1 box of 12) + a 6-piece line of the same product vs 15 is refused (18 > 15)", async () => {
    const products = [water(15)];
    const { tx } = fakeTx(products);

    const err = await refusal(() =>
      decrementStockForSale(
        deps,
        tx,
        [
          { productId: "water", qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12 },
          { productId: "water", qty: 6, boxes: 0, pieces: 6, unitsPerBox: 12 },
        ] as any,
        false,
        { ...event, customerFacing: true },
      ),
    );

    expect(err.getResponse()).toMatchObject({ code: "INSUFFICIENT_STOCK" });
    expect(products[0].currentStock).toBe(15);
  });

  it("mixed shapes twin: 1 box + 3 pieces (15) against 15 resolves and empties the stock", async () => {
    const products = [water(15)];
    const { tx } = fakeTx(products);

    await decrementStockForSale(
      deps,
      tx,
      [
        { productId: "water", qty: 12, boxes: 1, pieces: 0, unitsPerBox: 12 },
        { productId: "water", qty: 3, boxes: 0, pieces: 3, unitsPerBox: 12 },
      ] as any,
      false,
      { ...event, customerFacing: true },
    );

    expect(products[0].currentStock).toBe(0);
  });

  it("names only the product that is short in total; an adequately stocked product is not listed", async () => {
    const products = [mango(5), water(100)];
    const { tx } = fakeTx(products);

    const err = await refusal(() =>
      decrementStockForSale(
        deps,
        tx,
        [
          { productId: "mango", qty: 3 },
          { productId: "water", qty: 1 },
          { productId: "mango", qty: 3 },
          { productId: "water", qty: 1 },
        ],
        false,
        event,
      ),
    );

    const message = (err.getResponse() as any).message as string;
    expect(message).toBe("Insufficient stock: Mango (available: 5, requested: 6)");
    expect(products.map((p) => p.currentStock)).toEqual([5, 100]);
  });

  it("staff with oversell allowed still sell: one warning for the product, stock -1, markers sum to the shortfall", async () => {
    const products = [mango()];
    const { tx, rows } = fakeTx(products);
    const lineA = { productId: "mango", qty: 3, position: 0 };
    const lineB = { productId: "mango", qty: 3, position: 1 };

    const pending = await decrementStockForSale(deps, tx, [lineA, lineB], true, event);

    expect(products[0].currentStock).toBe(-1);
    expect(rows()).toEqual([{ productId: "mango", quantity: -6, stockAfter: -1 }]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain("Mango (available: 5, requested: 6)");
    // The marker sees the same per-product view: 5 on hand fills line A (3) then 2 of line B, so B is 1 short.
    expect(pending.has(lineA)).toBe(false); // only non-zero markers are handed back
    expect(pending.get(lineB)).toBe(1);
  });
});

describe("W-3410: a draft placed again takes what is not delivered yet", () => {
  const place = async (
    products: P[],
    line: object,
    allowOversell = false,
    customerFacing = false,
  ) => {
    const t = fakeTx(products);
    const marks = await decrementStockForSale(
      deps,
      t.tx,
      [{ productId: products[0].id, ...line } as never],
      allowOversell,
      { ...event, customerFacing },
    );
    return { rows: t.rows(), marks: [...marks.values()] };
  };

  it("4 of 10 delivered: 6 leave; 6 on the shelf are enough", async () => {
    const products = [mango(6)];
    expect((await place(products, { qty: 10, deliveredQty: 4 })).rows).toEqual([
      { productId: "mango", quantity: -6, stockAfter: 0 },
    ]);
  });

  it("5 on the shelf: refused as today, with the 6 it needs; a buyer gets the fixed sentence", async () => {
    const line = { qty: 10, deliveredQty: 4 };
    const staff = await refusal(() => place([mango(5)], line));
    expect((staff.getResponse() as any).message).toBe(
      "Insufficient stock: Mango (available: 5, requested: 6)",
    );
    const buyer = await refusal(() => place([mango(5)], line, false, true));
    expect((buyer.getResponse() as any).message).toBe(CUSTOMER_INSUFFICIENT_STOCK_MESSAGE);
  });

  it("all of it delivered: nothing leaves and nothing is short, also below zero", async () => {
    for (const deliveredQty of [10, 12])
      expect((await place([mango(-3)], { qty: 10, deliveredQty })).rows).toEqual([]);
  });

  it("2 boxes and 6 pieces of a 12-pack, 18 delivered: 12 leave, and with 5 there 7 are on backorder", async () => {
    const products = [water(5)];
    const line = { qty: 30, boxes: 2, pieces: 6, unitsPerBox: 12, deliveredQty: 18 };
    const { rows, marks } = await place(products, line, true);
    expect(rows).toEqual([{ productId: "water", quantity: -12, stockAfter: -7 }]);
    expect(marks).toEqual([7]);
  });
});
