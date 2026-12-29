import { ConflictException } from "@nestjs/common";
import { Prisma, UserRole } from "@prisma/client";
import {
  CUSTOMER_INSUFFICIENT_STOCK_MESSAGE,
  decrementStockForSale,
  settleStockForEdit,
  type OrderStockDeps,
} from "./order-stock";
import { createMockPrisma } from "../testing/prisma-mock";
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";

/**
 * WS9: the locked stock section receives ONLY a resolved boolean (SA-606c — never a policy read
 * here). `decrementStockForSale(…, allowOversell, …)` and `settleStockForEdit(…, opts)` are the two
 * entry points; `opts.allowOversell`, when present, REPLACES the role test.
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
    $executeRaw: jest.fn().mockResolvedValue(0),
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
  return { tx: stock.wrapTx(tx) };
}

const prod = (stock: number): P => ({
  id: "p",
  name: "Widget",
  currentStock: stock,
  unitsPerBox: null,
});
const line = (qty: number) => ({
  createdAt: null,
  productId: "p",
  qty,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
});

beforeEach(() => warn.mockClear());

describe("decrementStockForSale allowOversell", () => {
  it("true: a 6-vs-5 line succeeds, stock goes to -1 and a SALE movement is written", async () => {
    const products = [prod(5)];
    const { tx } = fakeTx(products);
    await decrementStockForSale(deps, tx, [{ productId: "p", qty: 6 }], true, event);
    expect(products[0].currentStock).toBe(-1);
    expect(tx.stockMovement.create).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("false: a 6-vs-5 line throws ConflictException and writes nothing", async () => {
    const products = [prod(5)];
    const { tx } = fakeTx(products);
    await expect(
      decrementStockForSale(deps, tx, [{ productId: "p", qty: 6 }], false, event),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(products[0].currentStock).toBe(5);
    expect(tx.stockMovement.create).not.toHaveBeenCalled();
  });
});

describe("settleStockForEdit opts.allowOversell", () => {
  const order = { id: "o-1", status: "PENDING" };
  const run = (
    products: P[],
    user: any,
    opts?: { allowOversell?: boolean },
  ): { p: Promise<void>; products: P[] } => {
    const { tx } = fakeTx(products);
    return {
      p: settleStockForEdit(deps, tx, order, [line(1)], [line(9)], user, undefined, opts),
      products,
    };
  };

  it("opts absent + CUSTOMER increase past stock is refused (unchanged)", async () => {
    const r = run([prod(3)], { role: UserRole.CUSTOMER });
    await expect(r.p).rejects.toBeInstanceOf(ConflictException);
    expect(r.products[0].currentStock).toBe(3);
  });

  it("opts absent + OPERATOR oversells with a warn (unchanged)", async () => {
    const r = run([prod(3)], { role: UserRole.OPERATOR });
    await expect(r.p).resolves.toBeUndefined();
    expect(r.products[0].currentStock).toBe(-5);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("allowOversell=true + CUSTOMER: warn and oversell", async () => {
    const r = run([prod(3)], { role: UserRole.CUSTOMER }, { allowOversell: true });
    await expect(r.p).resolves.toBeUndefined();
    expect(r.products[0].currentStock).toBe(-5);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("allowOversell=false + OPERATOR is refused", async () => {
    const r = run([prod(3)], { role: UserRole.OPERATOR }, { allowOversell: false });
    await expect(r.p).rejects.toBeInstanceOf(ConflictException);
    expect(r.products[0].currentStock).toBe(3);
  });

  it("allowOversell=false + DRIVER is refused", async () => {
    const r = run([prod(3)], { role: UserRole.DRIVER }, { allowOversell: false });
    await expect(r.p).rejects.toBeInstanceOf(ConflictException);
  });
});

describe("W-3357: an old line counted in its own size is no new refusal", () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, n));
  const old = (qty: number) => ({ ...line(qty), id: "L1", createdAt: day(1), status: "PENDING" });
  /** 10 taken, then "Boxes" at 12, then the size changed to `size`. */
  const world = (stock: number, size: number | null, rows = [-10]) => {
    const products = [{ ...prod(stock), unitsPerBox: size }];
    const { tx } = fakeTx(products);
    const meta = { reading: "box", to: 12 };
    const answer = { id: "a1", entityId: "p", createdAt: day(2), meta };
    tx.auditLog = { findMany: async () => [answer] };
    tx.stockMovement.findMany = async () =>
      rows.map((quantity) => ({ productId: "p", quantity, createdAt: day(1) }));
    tx.orderItem = {
      findMany: async () => [],
      update: async () => ({}),
      updateMany: async () => ({}),
    };
    return { tx, products };
  };
  const order = { id: "o-1", status: "PENDING" };
  const driver = { role: UserRole.DRIVER } as never;

  it.each([
    ["removed", null],
    ["now 6", 6],
  ])("a driver's 10 to 12 with 20 on hand, the size %s: 24 taken", async (_n, size) => {
    const { tx, products } = world(20, size);
    await settleStockForEdit(deps, tx, order, [old(10)], [old(12)], driver);
    expect(products[0].currentStock).toBe(-4);
  });

  it("still refused when 2 pieces would be short as well", async () => {
    const { tx, products } = world(1, null);
    await expect(
      settleStockForEdit(deps, tx, order, [old(10)], [old(12)], driver),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(products[0].currentStock).toBe(1);
  });

  it.each([
    [50, -70],
    [5, "refused"],
  ])("put back and placed again with %s on hand: %s", async (stock, after) => {
    const { tx, products } = world(stock, null, [-10, 10]);
    const sale = decrementStockForSale(deps, tx, [old(10)], false, event);
    const got = await sale.then(
      () => products[0].currentStock,
      () => "refused",
    );
    expect(got).toBe(after);
  });
});

describe("OOS PR2 (R4): the stock refusal is CODED, and a buyer never sees stock numbers", () => {
  const body = (e: unknown) => (e as ConflictException).getResponse() as Record<string, unknown>;
  const refuseSale = async (customerFacing?: boolean) => {
    const { tx } = fakeTx([prod(5)]);
    return decrementStockForSale(deps, tx, [line(6)], false, { ...event, customerFacing }).then(
      () => null,
      (e) => e,
    );
  };

  it("sale path, buyer: code INSUFFICIENT_STOCK with the FIXED copy; no product, no numbers", async () => {
    const err = await refuseSale(true);
    expect(err).toBeInstanceOf(ConflictException);
    expect(body(err)).toEqual({
      code: "INSUFFICIENT_STOCK",
      message: CUSTOMER_INSUFFICIENT_STOCK_MESSAGE,
    });
    // no digits, no product name, and not the "available: N, requested: M" shape of the staff message
    expect(String(body(err).message)).not.toMatch(/\d|Widget|available:|requested:/);
  });

  it("sale path, staff / driver: the same code, and the numbers are kept", async () => {
    for (const customerFacing of [false, undefined]) {
      const err = await refuseSale(customerFacing);
      expect(body(err).code).toBe("INSUFFICIENT_STOCK");
      expect(String(body(err).message)).toBe(
        "Insufficient stock: Widget (available: 5, requested: 6)",
      );
    }
  });

  const refuseEdit = (role: UserRole) => {
    const { tx } = fakeTx([prod(3)]);
    const order = { id: "o-1", lineItems: [line(1)] } as never;
    return settleStockForEdit(
      deps,
      tx,
      order,
      [line(1)],
      [line(9)],
      { role } as never,
      undefined,
      undefined,
    )
      .then(() => null)
      .catch((e) => e);
  };

  it("edit path, buyer: code INSUFFICIENT_STOCK, fixed copy, no productId / available / requested", async () => {
    const err = await refuseEdit(UserRole.CUSTOMER);
    expect(body(err)).toEqual({
      code: "INSUFFICIENT_STOCK",
      message: CUSTOMER_INSUFFICIENT_STOCK_MESSAGE,
    });
  });

  it("edit path, a driver keeps the numbers (available / requested / productId)", async () => {
    const err = await refuseEdit(UserRole.DRIVER);
    expect(body(err)).toMatchObject({
      code: "INSUFFICIENT_STOCK",
      productId: "p",
      available: 3,
      requested: 9,
    });
    expect(String(body(err).message)).toMatch(/available: 3, requested: 9/);
  });
});
