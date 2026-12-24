/**
 * W-3008 (real Postgres, throwaway `qa-*` tenant): a cancel gives back what the sale took, read from
 * what was recorded then, never worked out again from today's product. Each row opens at 100 pieces
 * with one lot of 100; "sold" is the real DRAFT -> PENDING promotion, so the SALE rows are production's.
 */
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { expectLedgerConsistent } from "../inventory/testing/ledger-consistency";
import { applyPackIntroduction } from "../products/pack-intro-apply";

describeDb("W-3008: a cancel gives back what the sale took", () => {
  let w: OrderStockWorld;
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    w = await buildOrderStockWorld("w3008", "w3008-cancel-gives-back.db.spec.ts");
  }, 120_000);

  afterAll(async () => {
    await expectLedgerConsistent(w.tenantId, w.productIds);
    await w?.prisma.stockLot.deleteMany({ where: { productId: { in: w.productIds } } });
    await w?.cleanup();
  });

  async function product(tag: string, unitsPerBox: number | null = null) {
    const id = await w.product(tag, 100);
    await w.prisma.product.update({ where: { id }, data: { unitsPerBox } });
    await w.prisma.stockLot.create({
      data: {
        tenantId: w.tenantId,
        productId: id,
        purchaseDate: new Date(),
        qty: 100,
        remainingQty: 100,
        unitCost: 1,
      },
    });
    return id;
  }

  async function draft(productId: string, qty: number) {
    seq += 1;
    return w.prisma.order.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        orderNumber: `ORD-W3008-${w.slug}-${seq}`,
        status: "DRAFT",
        subtotal: qty * 5,
        tax: 0,
        total: qty * 5,
        lineItems: {
          create: [{ tenantId: w.tenantId, productId, qty, unitPrice: 5, subtotal: qty * 5 }],
        },
      },
      include: { lineItems: true },
    });
  }
  const status = (id: string, to: string) =>
    w.inTenant(() => w.orders.changeStatus(id, { status: to, reason: "w3008" } as any, w.jwt));
  async function sell(productId: string, qty: number) {
    const order = await draft(productId, qty);
    await status(order.id, "PENDING");
    return order;
  }
  const cancel = (id: string) => status(id, "CANCELLED");
  const setPack = (id: string, unitsPerBox: number | null) =>
    w.prisma.product.update({ where: { id }, data: { unitsPerBox } });
  /** The product-form answer to "is what you hold boxes or pieces", as products.update runs it. */
  const answer = (productId: string, to: number, reading: "box" | "piece") =>
    w.prisma.$transaction(async (tx) => {
      const data: Record<string, unknown> = { unitsPerBox: to };
      await applyPackIntroduction(tx as any, {
        tenantId: w.tenantId,
        productId,
        from: null,
        to,
        reading,
        data,
        actorId: null,
      });
      await tx.product.update({ where: { id: productId }, data });
    });
  async function on(productId: string) {
    const lots = await w.prisma.stockLot.findMany({ where: { productId } });
    return {
      shelf: await w.stockOf(productId),
      lots: lots.map((l) => Number(l.remainingQty)),
    };
  }

  it("C1: 4 singles sold, then pack of 24 (pieces answer): cancel gives back 4", async () => {
    const p = await product("c1");
    const o = await sell(p, 4);
    expect(await on(p)).toEqual({ shelf: 96, lots: [100] });
    await answer(p, 24, "piece");
    await cancel(o.id);
    expect(await on(p)).toEqual({ shelf: 100, lots: [100] });
  });

  it("C2: 4 sold, then the answer says they were boxes of 24: cancel gives back 96", async () => {
    const p = await product("c2");
    const o = await sell(p, 4);
    await answer(p, 24, "box");
    expect((await on(p)).shelf).toBe(96 * 24);
    await cancel(o.id);
    expect(await on(p)).toEqual({ shelf: 2400, lots: [2400] });
  });

  it("C3: 2 packs of 24 sold, later singles: cancel gives back 48", async () => {
    const p = await product("c3", 24);
    const o = await sell(p, 2);
    expect((await on(p)).shelf).toBe(52);
    await setPack(p, null);
    await cancel(o.id);
    expect(await on(p)).toEqual({ shelf: 100, lots: [100] });
  });

  it("C4: 2 packs of 12 sold, later 24: cancel gives back 24", async () => {
    const p = await product("c4", 12);
    const o = await sell(p, 2);
    expect((await on(p)).shelf).toBe(76);
    await setPack(p, 24);
    await cancel(o.id);
    expect(await on(p)).toEqual({ shelf: 100, lots: [100] });
  });

  it("C5: partly delivered (void-sale path, 1 of 4 kept), then pack of 24: gives back 3", async () => {
    const p = await product("c5");
    const o = await sell(p, 4);
    await setPack(p, 24);
    await w.inTenant(() =>
      w.prisma.tenantTransaction((tx: any) =>
        w.orders.cancelOrderInTx(tx, o, {
          fromStatuses: ["PENDING"],
          statusUpdateData: { status: "CANCELLED" },
          carrier: null,
          user: w.jwt,
          notes: "CANCEL",
          keepDeliveredUnits: true,
          keptLines: new Map([[o.lineItems[0].id, 1]]),
        }),
      ),
    );
    expect(await on(p)).toEqual({ shelf: 99, lots: [100] });
  });

  it("C6: 1 of 4 already returned to the shelf, then cancel: gives back the other 3", async () => {
    const p = await product("c6");
    const o = await sell(p, 4);
    // Seeded as a return's restock books it (RET- reference, type RETURN).
    await w.prisma.product.update({ where: { id: p }, data: { currentStock: 97 } });
    await w.prisma.stockMovement.create({
      data: {
        tenantId: w.tenantId,
        productId: p,
        type: "RETURN",
        quantity: 1,
        stockAfter: 97,
        reference: "RET-w3008c6",
      },
    });
    await cancel(o.id);
    expect((await on(p)).shelf).toBe(100);
  });

  it("C7: cancelled twice: nothing the second time", async () => {
    const p = await product("c7");
    const o = await sell(p, 4);
    await cancel(o.id);
    const second = await cancel(o.id).then(
      () => "done",
      (e: any) => `refused ${e?.status}`,
    );
    expect({ ...(await on(p)), second }).toEqual({
      shelf: 100,
      lots: [100],
      second: "refused 400",
    });
  });

  it("C8: no recorded movement (old data): master's result (live pack), no refusal", async () => {
    const p = await product("c8");
    const o = await sell(p, 4);
    await w.prisma.stockMovement.deleteMany({ where: { reference: `ORDER:${o.id}` } });
    await w.prisma.stockMovement.create({
      data: {
        tenantId: w.tenantId,
        productId: p,
        type: "ADJUSTMENT",
        quantity: -4,
        stockAfter: 96,
      },
    });
    await setPack(p, 24);
    await cancel(o.id);
    expect((await on(p)).shelf).toBe(192);
  });

  it("C9: delete (same shared step) after the pack change gives back 4", async () => {
    const p = await product("c9");
    const o = await sell(p, 4);
    await setPack(p, 24);
    await w.inTenant(() => w.orders.deleteOrder(o.id, w.jwt));
    expect(await on(p)).toEqual({ shelf: 100, lots: [100] });
  });

  it("C10: back to draft (same shared step) after the pack change gives back 4", async () => {
    const p = await product("c10");
    const o = await sell(p, 4);
    await setPack(p, 24);
    await status(o.id, "DRAFT");
    expect(await on(p)).toEqual({ shelf: 100, lots: [100] });
  });

  it("C11: two orders merged (4 + 4), then cancel: gives back all 8", async () => {
    const p = await product("c11");
    await sell(p, 4);
    await sell(p, 4);
    await w.inTenant(() => w.orders.mergeAllPendingForCustomer(w.customerId));
    const winner = await w.prisma.order.findFirstOrThrow({
      where: { tenantId: w.tenantId, status: "PENDING", lineItems: { some: { productId: p } } },
    });
    const own = await w.prisma.stockMovement.findMany({
      where: { reference: `ORDER:${winner.id}`, productId: p },
    });
    console.log(
      "C11 recorded under the surviving order:",
      own.map((m) => Number(m.quantity)),
    );
    await cancel(winner.id);
    expect(await on(p)).toEqual({ shelf: 100, lots: [100] });
  });
});
