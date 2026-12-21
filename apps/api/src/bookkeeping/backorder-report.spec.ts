import { Prisma } from "@prisma/client";
import { LIVE_BACKORDER_ORDER_STATUSES } from "../orders/backorder-marker";
import { BACKORDER_REPORT_CAP, readBackorderReport } from "./backorder-report";

/**
 * W-2476: the Backorder report. A read of order lines whose `backorderedPieces` marker is above 0, read ORDER-first
 * through the tenant-scoped client (an order line's own tenantId can be null on nested-created items). Pieces and
 * quantities only: no money field is selected or returned.
 */
const D = (n: number | string) => new Prisma.Decimal(n);
const FROM = new Date("2026-06-01T00:00:00.000Z");
const TO = new Date("2026-06-30T23:59:59.999Z");

function order(
  over: Record<string, unknown> = {},
  items: Array<Record<string, unknown>> = [line()],
) {
  return {
    id: "o1",
    orderNumber: "ORD-0001",
    status: "CONFIRMED",
    orderDate: new Date("2026-06-10T00:00:00.000Z"),
    createdAt: new Date("2026-06-09T15:00:00.000Z"),
    customerId: "c1",
    customer: { id: "c1", businessName: "Acme Foods" },
    lineItems: items,
    ...over,
  };
}
function line(over: Record<string, unknown> = {}) {
  return {
    id: "i1",
    productId: "p1",
    name: null,
    product: { id: "p1", name: "Acme Rice 10kg" },
    qty: D("2"),
    unitLabel: "Case",
    backorderedPieces: D("6"),
    ...over,
  };
}

describe("readBackorderReport", () => {
  let findMany: jest.Mock;
  let db: any;
  const read = (q: Record<string, unknown> = {}) =>
    readBackorderReport(db, { fromDate: FROM, toDate: TO, ...q });
  const where = () => findMany.mock.calls.at(-1)![0].where;
  const args = () => findMany.mock.calls.at(-1)![0];

  beforeEach(() => {
    findMany = jest.fn().mockResolvedValue([]);
    db = { order: { findMany } };
  });

  it("asks only for lines with pieces short that are not cancelled, on the order side and in the line include", () => {
    return read().then(() => {
      const lineWhere = { backorderedPieces: { gt: 0 }, status: { not: "CANCELLED" } };
      expect(where().lineItems).toEqual({ some: lineWhere });
      expect(args().select.lineItems.where).toEqual(lineWhere);
    });
  });

  it("defaults to the live order statuses (the same set the order-page tag uses)", async () => {
    await read();
    expect([...where().status.in].sort()).toEqual([...LIVE_BACKORDER_ORDER_STATUSES].sort());
    expect(where().status.in).not.toContain("DELIVERED");
  });

  it("status all adds delivered orders, never cancelled, refused or draft orders", async () => {
    await read({ status: "all" });
    const s: string[] = where().status.in;
    expect(s).toEqual(expect.arrayContaining([...LIVE_BACKORDER_ORDER_STATUSES, "DELIVERED"]));
    for (const never of ["CANCELLED", "REFUSED", "DRAFT"]) expect(s).not.toContain(never);
    // a cancelled LINE is still left out
    expect(where().lineItems.some.status).toEqual({ not: "CANCELLED" });
  });

  it("windows on orderDate, falling back to createdAt when there is none", async () => {
    await read();
    expect(where().OR).toEqual([
      { orderDate: { gte: FROM, lte: TO } },
      { orderDate: null, createdAt: { gte: FROM, lte: TO } },
    ]);
  });

  it("filters by customer on the order and by product on the line", async () => {
    await read({ customerId: "c9", productId: "p9" });
    expect(where().customerId).toBe("c9");
    expect(where().lineItems.some.productId).toBe("p9");
    expect(args().select.lineItems.where.productId).toBe("p9");
  });

  it("leaves the customer and product filters off when none is given", async () => {
    await read();
    expect(where()).not.toHaveProperty("customerId");
    expect(where().lineItems.some).not.toHaveProperty("productId");
  });

  it("never scopes on a tenantId itself: the tenant-scoped client adds it on the order", async () => {
    await read({ customerId: "c1", productId: "p1", status: "all" });
    expect(JSON.stringify(args())).not.toContain("tenantId");
  });

  it("selects no money field", async () => {
    await read();
    const sel = JSON.stringify(args().select);
    for (const money of ["unitPrice", "subtotal", "total", "taxAmount", "discount"]) {
      expect(sel).not.toContain(money);
    }
  });

  it("returns a row per line with the order, customer, product, ordered qty with its unit, and pieces short as numbers", async () => {
    findMany.mockResolvedValue([order()]);
    const r = await read();
    expect(r.rows).toEqual([
      {
        orderItemId: "i1",
        orderId: "o1",
        orderNumber: "ORD-0001",
        orderDate: new Date("2026-06-10T00:00:00.000Z"),
        customerId: "c1",
        customerName: "Acme Foods",
        productId: "p1",
        productName: "Acme Rice 10kg",
        qty: 2,
        unitLabel: "Case",
        backorderedPieces: 6,
        orderStatus: "CONFIRMED",
      },
    ]);
    expect(typeof r.rows[0].backorderedPieces).toBe("number");
    expect(typeof r.rows[0].qty).toBe("number");
    expect(r.truncated).toBe(false);
  });

  it("keeps fractional pieces exactly and falls back to createdAt for the order date", async () => {
    findMany.mockResolvedValue([
      order({ orderDate: null }, [line({ backorderedPieces: D("2.5"), qty: D("0.5") })]),
    ]);
    const r = await read();
    expect(r.rows[0].backorderedPieces).toBe(2.5);
    expect(r.rows[0].qty).toBe(0.5);
    expect(r.rows[0].orderDate).toEqual(new Date("2026-06-09T15:00:00.000Z"));
  });

  it("shows an unlisted line by its own free-text name, with no product id", async () => {
    findMany.mockResolvedValue([
      order({}, [
        line({ productId: null, product: null, name: "Acme custom tray", unitLabel: null }),
      ]),
    ]);
    const r = await read();
    expect(r.rows[0]).toMatchObject({
      productId: null,
      productName: "Acme custom tray",
      unitLabel: null,
    });
  });

  it("emits every backordered line of an order, newest order first", async () => {
    findMany.mockResolvedValue([
      order({ id: "o1", orderNumber: "ORD-0001", orderDate: new Date("2026-06-02T00:00:00.000Z") }),
      order(
        { id: "o2", orderNumber: "ORD-0002", orderDate: new Date("2026-06-20T00:00:00.000Z") },
        [
          line({ id: "i2" }),
          line({ id: "i3", productId: "p3", product: { id: "p3", name: "Acme Beans" } }),
        ],
      ),
    ]);
    const r = await read();
    expect(r.rows.map((x) => x.orderItemId)).toEqual(["i2", "i3", "i1"]);
  });

  it("caps the rows and says so: exactly the cap is not truncated, one more is", async () => {
    const mk = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        order({ id: `o${i}`, orderNumber: `ORD-${i}` }, [line({ id: `i${i}` })]),
      );
    findMany.mockResolvedValue(mk(BACKORDER_REPORT_CAP));
    const exact = await read();
    expect(exact.rows).toHaveLength(BACKORDER_REPORT_CAP);
    expect(exact.truncated).toBe(false);

    findMany.mockResolvedValue(mk(BACKORDER_REPORT_CAP + 1));
    const over = await read();
    expect(over.rows).toHaveLength(BACKORDER_REPORT_CAP);
    expect(over.truncated).toBe(true);
    expect(args().take).toBe(BACKORDER_REPORT_CAP + 1);
  });

  it("is a read: only order.findMany is touched", async () => {
    await read();
    expect(Object.keys(db)).toEqual(["order"]);
    expect(findMany).toHaveBeenCalledTimes(1);
  });
});
