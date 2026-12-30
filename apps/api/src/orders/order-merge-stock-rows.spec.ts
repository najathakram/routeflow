/**
 * W-3487: two orders joined by either door take their stock rows with them. The rows of the order that goes away move to the
 * kept order; no row is added and the product's count is not touched. The real folds run over the mock Prisma with a small
 * stock log, and the delivered order's own question (`sameSizeLineIds`, "Reopen the order") is asked of what they leave.
 */
jest.mock("./merge-lock-recheck", () => require("./testing/merge-recheck").pass());
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  })),
}));

import { buildOrdersService } from "./testing/orders-service-harness";
import { sameSizeLineIds } from "./same-size-lines";

const TENANT = "test-tenant";
const PACK = 12;

type Row = Record<string, any>;
const line = (orderId: string, boxes: number): Row => ({
  ...{ id: `line-${orderId}`, orderId, productId: "acme-soda", qty: boxes, status: "PENDING" },
  ...{ unitPrice: 50, subtotal: boxes * 50, priceType: "STANDARD", originalPrice: null },
  ...{ boxes: null, pieces: null, unitsPerBox: null },
});
const order = (id: string, boxes: number): Row => ({
  ...{ id, customerId: "cust-1", status: "PENDING", tenantId: TENANT },
  lineItems: [line(id, boxes)],
});
const row = (orderId: string, quantity: number, more: Row = {}): Row => ({
  ...{ id: `row-${orderId}`, tenantId: TENANT, productId: "acme-soda", type: "SALE", quantity },
  ...{ reference: `ORDER:${orderId}`, notes: "CREATE", performedById: `user-${orderId}` },
  ...{ createdAt: `2026-12-0${orderId.length}`, effectiveAt: `2026-12-0${orderId.length}` },
  ...more,
});

describe.each(["mergeAllPendingForCustomer", "forceConsolidateCustomer"] as const)(
  "W-3487: %s moves the stock rows to the kept order",
  (door) => {
    let h: Awaited<ReturnType<typeof buildOrdersService>>;
    let log: Row[];
    let movedInTx: boolean[];

    beforeEach(async () => {
      h = await buildOrdersService();
      log = [];
      movedInTx = [];
      h.prisma.product.findMany.mockResolvedValue([{ id: "acme-soda", unitsPerBox: PACK }]);
      let open = false;
      const inTx = h.prisma.tenantTransaction.getMockImplementation()!;
      h.prisma.tenantTransaction.mockImplementation(async (fn: any) => {
        open = true;
        try {
          return await inTx(fn);
        } finally {
          open = false;
        }
      });
      h.prisma.stockMovement.updateMany.mockImplementation(async ({ where, data }: any) => {
        const { reference, ...rest } = where;
        const hit = log.filter(
          (r) =>
            (reference.in ?? [reference]).includes(r.reference) &&
            Object.entries(rest).every(([k, v]) => r[k] === v),
        );
        for (const r of hit) Object.assign(r, data);
        movedInTx.push(open);
        return { count: hit.length };
      });
    });

    /** Joins `orders` (the first is kept) and returns the kept order's line as the fold wrote it. */
    async function join(orders: Row[]): Promise<Row> {
      const [kept] = orders;
      h.prisma.order.findMany.mockResolvedValue(orders);
      h.prisma.orderItem.findMany.mockResolvedValue(kept.lineItems);
      h.prisma.orderItem.update.mockClear();
      await h.service[door]("cust-1");
      const write = h.prisma.orderItem.update.mock.calls.find(
        (c: any) => c[0].where.id === kept.lineItems[0].id && c[0].data.qty != null,
      )![0];
      return { ...kept.lineItems[0], ...write.data };
    }
    /** The pieces the stock log holds for an order. */
    const out = (id: string) =>
      log.filter((r) => r.reference === `ORDER:${id}`).reduce((n, r) => n - r.quantity, 0);
    /** The lines of `id` an admin may correct on the delivered order in one save; none = "Reopen the order". */
    const correctable = async (id: string, l: Row) => [
      ...(await sameSizeLineIds(
        {
          invoiceItem: { findMany: async () => [] },
          stockMovement: {
            findMany: async ({ where }: any) =>
              log.filter((r) => r.reference === where.reference && r.type === where.type),
          },
          product: { findMany: async () => [{ id: "acme-soda", unitsPerBox: PACK }] },
        },
        id,
        [l],
      )),
    ];

    it("6 + 4 boxes of 12: 120 pieces on the line and 120 in the log, so the delivered order is corrected without Reopen", async () => {
      log = [row("w", -72), row("l1", -48)];
      const merged = await join([order("w", 6), order("l1", 4)]);
      expect(Number(merged.qty)).toBe(120);
      expect([out("w"), out("l1")]).toEqual([120, 0]);
      expect(await correctable("w", merged)).toEqual(["line-w"]);
      expect(movedInTx).toEqual([true]);
    });

    it("the stock count stays: no row added or removed, no product written; a moved row keeps all but its order", async () => {
      log = [row("w", -72), row("l1", -48)];
      const before = log.map((r) => ({ ...r }));
      await join([order("w", 6), order("l1", 4)]);
      expect(log).toEqual([before[0], { ...before[1], reference: "ORDER:w" }]);
      for (const m of ["create", "createMany", "createManyAndReturn", "delete", "deleteMany"])
        expect((h.prisma.stockMovement as any)[m]).not.toHaveBeenCalled();
      for (const m of ["update", "updateMany"])
        expect((h.prisma.product as any)[m]).not.toHaveBeenCalled();
    });

    it("the kept order has no rows, or the one that goes away has none", async () => {
      log = [row("l1", -48)];
      await join([order("w", 6), order("l1", 4)]);
      expect(out("w")).toBe(48);
      log = [row("w", -72)];
      await join([order("w", 6), order("l1", 4)]);
      expect(out("w")).toBe(72);
      expect(log).toHaveLength(1);
    });

    it("three orders at once, then a second join onto the same kept order", async () => {
      log = [row("w", -72), row("l1", -48), row("l22", -24), row("l333", -12)];
      const first = await join([order("w", 6), order("l1", 4), order("l22", 2)]);
      expect([out("w"), out("l333")]).toEqual([144, 12]);
      const kept = { ...order("w", 12), lineItems: [first] };
      const merged = await join([kept, order("l333", 1)]);
      expect(out("w")).toBe(156);
      expect(await correctable("w", merged)).toEqual(["line-w"]);
    });

    it("another business's rows and an order that was not joined stay as they are", async () => {
      log = [
        row("w", -72),
        row("l1", -48),
        row("l1", -48, { id: "other", tenantId: "qa-other" }),
        row("apart", -5),
      ];
      await join([order("w", 6), order("l1", 4)]);
      expect(log.map((r) => r.reference)).toEqual([
        "ORDER:w",
        "ORDER:w",
        "ORDER:l1",
        "ORDER:apart",
      ]);
    });
  },
);
