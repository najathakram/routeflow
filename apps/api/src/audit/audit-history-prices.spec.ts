import { onePriceLine, priceDiff, unitPriceDiff, writePriceLines } from "../products/price-audit";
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
    product: { findMany: jest.fn().mockResolvedValue([]) }, // W-3020: the feed names its lines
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
      "customer.price-tier-changed",
      "product.customer-price-changed",
      "product.price-changed",
      "product.prices-per-piece",
      "product.prices-saved",
      "product.prices-undone",
      "products.prices-changed",
    ]);
  });
});

/** W-3030: the customer's general price tier. */
describe("price tier lines in History and Activity", () => {
  const tierRow = (impersonatedBy: string | null = null) => ({
    ...row("b1", "customer.price-tier-changed", {
      v: 1,
      via: "STAFF",
      before: { pricingTier: 1 },
      after: { pricingTier: 3 },
      refs: [{ type: "Customer", id: "c1" }],
    }),
    entityType: "Customer",
    entityId: "c1",
    userId: "u1",
    impersonatedBy,
  });
  const dbWith = (r: ReturnType<typeof tierRow>) => {
    const db = fakeDb();
    db.auditLog.findMany.mockResolvedValue([r]);
    db.user.findMany.mockResolvedValue([{ id: "u1", username: "pat" }]);
    return db;
  };

  it.each([
    ["the customer's History", { entity: { type: "Customer", id: "c1" } }],
    ["Activity", { area: "PRICES" }],
  ])("%s names the customer and who changed it", async (_n, scope) => {
    const { entries } = await read(dbWith(tierRow()), scope);
    expect(entries[0]).toMatchObject({
      label: "Price tier changed",
      actor: { id: "u1", name: "pat" },
      before: { pricingTier: 1 },
      after: { pricingTier: 3 },
      refs: [{ type: "Customer", id: "c1", label: "Acme Deli" }],
    });
  });

  it("a support person acting reads as RouteFlow support", async () => {
    const { entries } = await read(dbWith(tierRow("admin-9")), {
      entity: { type: "Customer", id: "c1" },
    });
    expect(entries[0].actor).toEqual({ id: null, name: "RouteFlow support" });
  });

  it('a customer\'s History reads registered actions only (no bare "Changed" rows)', async () => {
    const db = dbWith(tierRow());
    await read(db, { entity: { type: "Customer", id: "c1" } });
    const where = db.auditLog.findMany.mock.calls[0][0].where.AND[1];
    expect(where).toMatchObject({ entityType: "Customer", entityId: "c1" });
    expect(where.action.in).toContain("customer.price-tier-changed");
    for (const other of ["customer.consent.import", "commission.recompute"])
      expect(where.action.in).not.toContain(other);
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

describe("a tier of 0 is no price of its own", () => {
  it("is no change against an empty tier, and reads as empty against a price", () => {
    expect(priceDiff({ priceTier2: null }, { priceTier2: "0.00" })).toBeNull();
    expect(priceDiff({ priceTier3: "0" }, { priceTier3: null })).toBeNull();
    expect(priceDiff({ priceTier2: 3 }, { priceTier2: 0 })).toEqual({
      before: { priceTier2: 3 },
      after: { priceTier2: null },
    });
    expect(priceDiff({ pricePerUnit: 3 }, { pricePerUnit: 0 })?.after).toEqual({ pricePerUnit: 0 });
  });

  it("is the same on every price of a unit, the standard one included", () => {
    expect(unitPriceDiff("Case", { price: 0 }, { price: null })).toBeNull();
    expect(unitPriceDiff("Case", { price: 5, priceTier2: 0 }, null)).toEqual({
      before: { "Case, standard price": 5 },
      after: { "Case, standard price": null },
    });
  });
});

describe("a price table row that is one customer's price", () => {
  it("carries the customer and both prices, under the customer's name", async () => {
    const db = fakeDb();
    db.auditLog.findMany.mockResolvedValue([
      row("a1", "product.prices-saved", {
        history: {
          before: { price: 12 },
          after: { price: 9, unit: "Box" },
          customerId: "c1",
        },
      }),
    ]);
    const { entries } = await read(db, { entity: { type: "Product", id: "p1" } });
    expect([entries[0].before, entries[0].after, entries[0].refs]).toEqual([
      { price: 12 },
      { price: 9, unit: "Box" },
      [{ type: "Customer", id: "c1", label: "Acme Deli" }],
    ]);
  });
});
