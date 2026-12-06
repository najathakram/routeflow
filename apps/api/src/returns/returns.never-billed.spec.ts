/**
 * B1458 (W-1447 PR-A), the mock twin of b1458-never-billed-return.db.spec.ts: the receive freezes a truck return's never-billed
 * pieces and reverses only the billed part; the STANDARD create stores the origin; a wholly never-billed return refunds 0.00
 * with its line. The DB spec is the money proof; this one runs in every lane.
 */
import { ReturnsService } from "./returns.service";
import * as piecesUtil from "./returns-pieces.util";

const ORDER = "o1";
const LINE = { id: "L", productId: "P", qty: 12, status: "DELIVERED" };

function harness(ret: any) {
  const updates: any[] = [];
  const tx: any = {
    $executeRaw: jest.fn().mockResolvedValue(1),
    return: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      findUnique: jest.fn().mockResolvedValue({ ...ret, status: "RECEIVED" }),
    },
    returnItem: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockImplementation(async (a: any) => updates.push(a)),
      findMany: jest.fn().mockResolvedValue([]),
    },
    orderItem: { findMany: jest.fn().mockResolvedValue([LINE]) },
    stockMovement: { findMany: jest.fn().mockResolvedValue([]) }, // B1531: no SALE rows, no shelf lift
    // SA-1420: the receive reads the refund's own order view; no invoice = the evidence gap alone
    order: { findUnique: jest.fn().mockResolvedValue({ id: ORDER, invoices: [], lineItems: [] }) },
    deliveryMutation: {
      findMany: jest
        .fn()
        .mockResolvedValue([{ orderItemId: "L", type: "DELIVERED", quantityDelivered: 10 }]),
    },
  };
  const ledger = { reverseReturnEntries: jest.fn().mockResolvedValue(undefined) };
  const prisma: any = {
    getTenantId: () => "t1",
    forTenant: () => ({ return: { findUnique: jest.fn().mockResolvedValue(ret) } }),
    tenantTransaction: (fn: any) => fn(tx),
  };
  const svc: any = Object.assign(Object.create(ReturnsService.prototype), { prisma, ledger });
  return { svc, tx, ledger, updates };
}

const truck = (qty: number, role: string | null = "DRIVER") => ({
  id: "r1",
  kind: "STANDARD",
  status: "APPROVED",
  orderId: ORDER,
  capturedRole: role,
  items: [{ id: "i1", productId: "P", qty, restock: true }],
});

describe("B1458 receive freezes the split and reverses the billed part only", () => {
  it("a driver's return of 2 on 10/12: neverBilledQty 2 is written, nothing is reversed", async () => {
    const h = harness(truck(2));
    await h.svc.receive("r1", "operator-user", { restock: false });
    expect(h.updates).toEqual([{ where: { id: "i1" }, data: { neverBilledQty: 2 } }]);
    const map: Map<string, number> =
      h.ledger.reverseReturnEntries.mock.calls[0][0].returnedByProduct;
    expect([...map]).toEqual([]); // master: [["P", 2]]
  });

  it("a driver's return of 3 on 10/12: 2 frozen, 1 billed piece reversed", async () => {
    const h = harness(truck(3));
    await h.svc.receive("r1", "operator-user", { restock: false });
    expect(h.updates[0].data).toEqual({ neverBilledQty: 2 });
    expect([...h.ledger.reverseReturnEntries.mock.calls[0][0].returnedByProduct]).toEqual([
      ["P", 1],
    ]);
  });

  it.each([["OPERATOR"], ["CUSTOMER"], [null]])(
    "a %s return is billed first: nothing frozen, 2 reversed",
    async (role) => {
      const h = harness(truck(2, role));
      await h.svc.receive("r1", "operator-user", { restock: false });
      expect(h.updates).toEqual([]);
      // B1531b ruling 3: the office receive reads the lines (a product with NO live line is frozen for every role); P has a
      // live line, so nothing else is read and nothing is frozen
      expect(h.tx.returnItem.findMany).not.toHaveBeenCalled();
      expect([...h.ledger.reverseReturnEntries.mock.calls[0][0].returnedByProduct]).toEqual([
        ["P", 2],
      ]);
    },
  );

  it("a split another live return froze comes off the gap (read inside the receive's transaction)", async () => {
    const h = harness(truck(1));
    h.tx.returnItem.findMany.mockResolvedValue([
      { productId: "P", neverBilledQty: 2, sourceOrderItemId: null },
    ]);
    await h.svc.receive("r1", "operator-user", { restock: false });
    expect(h.updates).toEqual([]);
    expect([...h.ledger.reverseReturnEntries.mock.calls[0][0].returnedByProduct]).toEqual([
      ["P", 1],
    ]);
    // F8: one read of both kinds' splits on the order (never-billed-gap.ts): STANDARD returns ON it, INLINE items SOURCED to it
    expect(h.tx.returnItem.findMany.mock.calls[0][0].where).toMatchObject({
      returnId: { not: "r1" },
      neverBilledQty: { not: null },
      OR: [
        {
          return: {
            orderId: ORDER,
            kind: "STANDARD",
            status: { notIn: ["CANCELLED", "REJECTED"] },
          },
        },
        {
          sourceOrderId: ORDER,
          return: { kind: "INLINE", status: { notIn: ["CANCELLED", "REJECTED"] } },
        },
      ],
    });
  });
  it("SA-1420 (a): an invoice SENT for 12 before a short delivery: nothing frozen, the 2 charged pieces reverse", async () => {
    const h = harness(truck(2));
    h.tx.order.findUnique.mockResolvedValue({
      id: ORDER,
      lineItems: [],
      invoices: [
        {
          id: "inv",
          status: "SENT",
          items: [{ id: "ii", orderItemId: "L", productId: "P", qty: 12 }],
        },
      ],
    });
    await h.svc.receive("r1", "operator-user", { restock: false });
    expect(h.updates).toEqual([]); // head before SA-1420: neverBilledQty 2
    expect([...h.ledger.reverseReturnEntries.mock.calls[0][0].returnedByProduct]).toEqual([
      ["P", 2],
    ]);
  });

  it("SA-1420: a VOID invoice charges nothing (the refund's own creditable set)", async () => {
    const h = harness(truck(2));
    h.tx.order.findUnique.mockResolvedValue({
      id: ORDER,
      lineItems: [],
      invoices: [
        {
          id: "inv",
          status: "VOID",
          items: [{ id: "ii", orderItemId: "L", productId: "P", qty: 12 }],
        },
      ],
    });
    await h.svc.receive("r1", "operator-user", { restock: false });
    expect(h.updates[0].data).toEqual({ neverBilledQty: 2 });
  });
});

describe("B1458 the refund basis of a wholly never-billed return", () => {
  it("refunds 0.00 with the never-delivered line (no invoice read, no refusal)", async () => {
    const svc: any = Object.create(ReturnsService.prototype);
    svc.prisma = { forTenant: () => ({}) };
    const db = {
      product: { findMany: jest.fn().mockResolvedValue([{ id: "P", name: "Widget" }]) },
    };
    const basis = await svc.billedBasisFor(
      [{ productId: "P", qty: 2, neverBilledQty: 2 }],
      { invoices: [] },
      db,
    );
    expect(basis).toEqual({
      amount: 0,
      split: { net: 0, tax: 0, categoryTax: 0 },
      unbilledItems: [
        {
          productId: "P",
          name: "Widget",
          qty: 2,
          message:
            "2 pieces of Widget were never delivered, so there's nothing to refund for them. They're back in stock.",
        },
      ],
    });
  });

  it.each([
    ["not restocked on this receive", { restock: false }, []],
    ["parked (pack still to resolve)", { restock: true }, [{ returnItemId: "i1" }]],
  ])("an item %s gets the line without the stock sentence", async (_l, flags, parked) => {
    const svc: any = Object.create(ReturnsService.prototype);
    svc.prisma = { forTenant: () => ({}) };
    const db = {
      product: { findMany: jest.fn().mockResolvedValue([{ id: "P", name: "Widget" }]) },
      returnParkedRestock: { findMany: jest.fn().mockResolvedValue(parked) },
    };
    const basis = await svc.billedBasisFor(
      [{ id: "i1", productId: "P", qty: 1, neverBilledQty: 1, ...flags }],
      { invoices: [] },
      db,
    );
    expect(basis.unbilledItems.map((u: any) => u.message)).toEqual([
      "1 piece of Widget was never delivered, so there's nothing to refund for it.",
    ]);
  });

  it("a product with no name reads 'this product' (SA-C LOW-1)", async () => {
    const svc: any = Object.create(ReturnsService.prototype);
    svc.prisma = { forTenant: () => ({}) };
    const db = { product: { findMany: jest.fn().mockResolvedValue([]) } };
    const basis = await svc.billedBasisFor(
      [{ id: "i1", productId: "P", qty: 2, neverBilledQty: 2 }],
      { invoices: [] },
      db,
    );
    expect(basis.unbilledItems.map((u: any) => u.message)).toEqual([
      "2 pieces of this product were never delivered, so there's nothing to refund for them. They're back in stock.",
    ]);
  });

  it("a cash refund of a wholly never-billed return is 0.00 with the line (R-404 MINOR 4)", async () => {
    const svc: any = Object.create(ReturnsService.prototype);
    svc.prisma = { forTenant: () => ({}) };
    const db = {
      product: { findMany: jest.fn().mockResolvedValue([{ id: "P", name: "Widget" }]) },
    };
    const basis = await svc.externalRefundBasis(
      [{ id: "i1", productId: "P", qty: 2, neverBilledQty: 2 }],
      { invoices: [] },
      db,
    );
    expect(basis.amount).toBe(0);
    expect(basis.unbilledItems.map((u: any) => u.message)).toEqual([
      "2 pieces of Widget were never delivered, so there's nothing to refund for them. They're back in stock.",
    ]);
  });

  it("P3/P5: a parked restock that was already resolved is back in stock, so the stock sentence stays (SA-1420)", async () => {
    const svc: any = Object.create(ReturnsService.prototype);
    svc.prisma = { forTenant: () => ({}) };
    const parkedRows = [{ returnItemId: "i1", resolvedAt: new Date() }];
    const db = {
      product: { findMany: jest.fn().mockResolvedValue([{ id: "P", name: "Widget" }]) },
      returnParkedRestock: {
        // a real database honours the filter: a resolved row is not "still parked"
        findMany: jest.fn(async (args: any) =>
          parkedRows.filter((r) => !("resolvedAt" in (args?.where ?? {})) || r.resolvedAt === null),
        ),
      },
    };
    const basis = await svc.billedBasisFor(
      [{ id: "i1", productId: "P", qty: 1, neverBilledQty: 1, restock: true }],
      { invoices: [] },
      db,
    );
    expect(basis.unbilledItems.map((u: any) => u.message)).toEqual([
      "1 piece of Widget was never delivered, so there's nothing to refund for it. It's back in stock.",
    ]); // without the filter: no stock sentence
  });

  it("P7: invoiced pieces convert to the line's own unit through the pack (a 2-box line, 12 pieces billed = 1 box)", async () => {
    const h = harness({
      id: "r1",
      kind: "STANDARD",
      status: "APPROVED",
      orderId: ORDER,
      capturedRole: "DRIVER",
      items: [{ id: "i1", productId: "P", qty: 1, restock: true }],
    });
    // a box-unaware line of 2 boxes (pack 12), delivered 1 box; the invoice billed 12 PIECES as a split item (1 box)
    h.tx.orderItem.findMany.mockResolvedValue([
      { id: "L", productId: "P", qty: 2, status: "DELIVERED" },
    ]);
    h.tx.deliveryMutation.findMany.mockResolvedValue([
      { orderItemId: "L", type: "DELIVERED", quantityDelivered: 1 },
    ]);
    h.tx.order.findUnique.mockResolvedValue({
      id: ORDER,
      lineItems: [{ id: "L", productId: "P" }],
      invoices: [
        {
          id: "inv",
          status: "SENT",
          items: [
            {
              id: "ii",
              orderItemId: "L",
              productId: "P",
              qty: 12,
              boxes: 1,
              pieces: 0,
              unitsPerBox: 12,
            },
          ],
        },
      ],
    });
    // the order's pack basis (the shared gap reader's `standardPackBases`, the refund's `packBasesOf` seam)
    const packs = jest
      .spyOn(piecesUtil, "standardPackBases")
      .mockResolvedValue(new Map([["P", { factor: 12 }]]) as any);
    await h.svc
      .receive("r1", "operator-user", { restock: false })
      .finally(() => packs.mockRestore());
    // 2 boxes - max(1 delivered, 1 invoiced) = 1 never billed: the returned box takes it (0.00); raw qty 12 would say 0
    expect(h.updates).toEqual([{ where: { id: "i1" }, data: { neverBilledQty: 1 } }]);
  });
});
