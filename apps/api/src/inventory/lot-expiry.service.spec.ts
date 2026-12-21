import { Prisma } from "@prisma/client";
import { listExpiring } from "./lot-expiry";

/** W-2481: the list reader against a stubbed tenant client (the tenant proof is the DB lane, lot-expiry.db.spec.ts). */
const D = (n: number) => new Prisma.Decimal(n);
const lotRow = (productId: string, expiryDate: string) => ({
  productId,
  qty: D(10),
  purchaseDate: new Date("2026-12-01T00:00:00.000Z"),
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  expiryDate: new Date(`${expiryDate}T00:00:00.000Z`),
});

function stubDb(o: { groups?: any[]; lots?: any[]; products?: any[]; anyDated?: unknown } = {}) {
  return {
    stockLot: {
      groupBy: jest.fn().mockResolvedValue(o.groups ?? []),
      findMany: jest.fn().mockResolvedValue(o.lots ?? []),
      findFirst: jest.fn().mockResolvedValue(o.anyDated ?? null),
    },
    product: { findMany: jest.fn().mockResolvedValue(o.products ?? []) },
  };
}

describe("listExpiring (W-2481)", () => {
  afterEach(() => jest.useRealTimers());

  it("today is the tenant's day", async () => {
    jest.useFakeTimers({ now: new Date("2027-01-16T04:30:00.000Z") });
    const db = stubDb({
      groups: [{ productId: "p1", _max: { expiryDate: new Date("2027-01-15T00:00:00.000Z") } }],
      products: [{ id: "p1", name: "Milk", currentStock: D(10) }],
      lots: [lotRow("p1", "2027-01-15")],
    });
    const res = await listExpiring(db, { timezone: "America/New_York" });
    expect(res.todayDay).toBe("2027-01-15");
    expect(res.rows[0].pastDateReceipts).toBe(0);
  });

  it("an empty list says whether any dated receipt exists", async () => {
    const none = await listExpiring(stubDb(), { timezone: null });
    expect(none).toMatchObject({ rows: [], hasDatedStock: false });
    const beyond = await listExpiring(stubDb({ anyDated: { id: "lot-1" } }), { timezone: null });
    expect(beyond).toMatchObject({ rows: [], hasDatedStock: true });
  });

  it("the list is capped and says so", async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `p${i}`);
    const db = stubDb({
      groups: ids.map((productId) => ({ productId, _max: { expiryDate: new Date() } })),
    });
    const soon = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    db.product.findMany.mockImplementation(async (a: any) =>
      a.where.id.in.map((id: string) => ({ id, name: id, currentStock: D(10) })),
    );
    db.stockLot.findMany.mockImplementation(async (a: any) =>
      a.where.productId.in.map((id: string) => lotRow(id, soon)),
    );
    const res = await listExpiring(db, { timezone: null });
    expect(res.truncated).toBe(true);
    expect(res.rows.length).toBeLessThanOrEqual(50);
    expect(db.product.findMany.mock.calls[0][0].where.id.in).toHaveLength(500);
  });
});
