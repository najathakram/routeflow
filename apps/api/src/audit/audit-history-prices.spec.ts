import { onePriceLine, priceDiff, writePriceLines } from "../products/price-audit";
import { readAuditHistory } from "./audit-history-query";

/** W-2963: what History and Activity say about a price change. */
const row = (id: string, action: string, meta: unknown) => ({
  id,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  userId: null,
  impersonatedBy: null,
  action,
  entityType: "Product",
  entityId: "p1",
  meta,
});
const rows = [
  row("a3", "product.prices-saved", {
    request: {},
    history: { before: { pricePerUnit: 4 }, after: { pricePerUnit: 5 } },
  }),
  row("a2", "product.customer-price-changed", {
    v: 1,
    before: { price: 4 },
    after: { price: 3 },
    refs: [{ type: "Customer", id: "c1" }],
  }),
  row("a1", "product.prices-undone", { undoes: "a0" }),
];
function fakeDb() {
  return {
    auditLog: { findMany: jest.fn().mockResolvedValue(rows) },
    customer: { findMany: jest.fn().mockResolvedValue([{ id: "c1", businessName: "Acme Deli" }]) },
    stockMovement: { findMany: jest.fn().mockResolvedValue([]) },
    user: { findMany: jest.fn().mockResolvedValue([]) },
  };
}
const read = (db: ReturnType<typeof fakeDb>, more: object) =>
  readAuditHistory(db as never, {
    tenantId: "t1",
    tenantContext: null,
    costVisible: false,
    ...more,
  });

describe("price lines in History and Activity", () => {
  it("names the price table's rows with their values, and a customer price with its customer", async () => {
    const { entries } = await read(fakeDb(), { entity: { type: "Product", id: "p1" } });
    expect(entries.map((e) => [e.id, e.label, e.before, e.after])).toEqual([
      ["a3", "Prices saved", { pricePerUnit: 4 }, { pricePerUnit: 5 }],
      ["a2", "Customer price changed", { price: 4 }, { price: 3 }],
      ["a1", "Price change undone", null, null],
    ]);
    expect(entries[1].refs).toEqual([{ type: "Customer", id: "c1", label: "Acme Deli" }]);
  });

  it("Activity reads the one head line and never the per-product parts; a caller without cost access sees it", async () => {
    const db = fakeDb();
    await read(db, { area: "PRICES" });
    const where = db.auditLog.findMany.mock.calls[0][0].where.AND[1];
    expect(where.action.in).toEqual([
      "product.customer-price-changed",
      "product.price-changed",
      "product.prices-saved",
      "product.prices-undone",
      "products.prices-changed",
    ]);
  });
});

describe("writePriceLines", () => {
  const change = (productId: string, from: string, to: string) => ({
    productId,
    before: { pricePerUnit: from },
    after: { pricePerUnit: to },
  });

  it("compares at the stored 2 dp", () => {
    expect(priceDiff({ pricePerUnit: "5.00" }, { pricePerUnit: 5.001 })).toBeNull();
  });

  it("writes nothing for no change and never throws when the write fails", async () => {
    const createMany = jest.fn().mockRejectedValue(new Error("down"));
    await writePriceLines({ auditLog: { createMany } }, "t1", [change("p1", "1", "1.00")]);
    expect(createMany).not.toHaveBeenCalled();
    await expect(
      writePriceLines({ auditLog: { createMany } }, "t1", [change("p1", "1", "2")]),
    ).resolves.toEqual(expect.any(Function));
  });

  it("a looping method writes parts as it goes and one head at the end, even when it stops part way", async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const db = { auditLog: { createMany } };
    class Loop {
      prisma = { getTenantId: () => "t1", forTenant: () => db };
      @onePriceLine
      async run() {
        (await writePriceLines(db, "t1", [change("p1", "1", "2")]))();
        (await writePriceLines(db, "t1", [change("p2", "1", "2")]))();
        throw new Error("stopped");
      }
    }
    await expect(new Loop().run()).rejects.toThrow("stopped");
    expect(createMany.mock.calls.flatMap((c) => c[0].data).map((d: any) => d.action)).toEqual([
      "product.price-changed-part",
      "product.price-changed-part",
      "products.prices-changed",
    ]);
    expect(createMany.mock.calls[2][0].data[0].meta.after).toEqual({ products: 2 });
  });
});
