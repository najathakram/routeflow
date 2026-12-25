/**
 * W-3008 (real Postgres, throwaway `qa-*` tenant): a cancel gives back what the sale took, read from
 * what was recorded then, never worked out again from today's product. Each row opens at 100 pieces
 * with one lot of 100; "sold" is the real DRAFT -> PENDING promotion, so the SALE rows are production's.
 */
import { Logger } from "@nestjs/common";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { expectLedgerConsistent } from "../inventory/testing/ledger-consistency";
import { applyPackIntroduction } from "../products/pack-intro-apply";
import { releaseLiveOrderStockInTx } from "../customers/customer-delete-stock";
import { captureProductsReturn } from "./testing/capture-products-return";

// Merge rows with a changed pack expect what master does (measured on master): a merged order keeps the old maths.
const M3 = 284;
const M4 = 100;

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

  it("C5: partly delivered (void-sale path, 1 of 4 kept), then pack of 24: master's figure", async () => {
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
    expect(await on(p)).toEqual({ shelf: 168, lots: [100] });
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

  /** Sell twice, fold the two through the real merge; the survivor, and the merged-away order's id. */
  async function merged(productId: string, qty: number, beforeMerge?: () => Promise<unknown>) {
    const ids = [(await sell(productId, qty)).id, (await sell(productId, qty)).id];
    await beforeMerge?.();
    await w.inTenant(() => w.orders.mergeAllPendingForCustomer(w.customerId));
    const winner = await w.prisma.order.findFirstOrThrow({
      where: { id: { in: ids } },
    });
    return { winner, loser: ids.find((id) => id !== winner.id)! };
  }

  // [name, the pack at sale, qty per half, pack after the merge, shelf after the cancel: master's figure]
  it.each([
    ["M1 singles", null, 4, null, 100],
    ["M2 whole packs", 12, 1, 12, 100],
    ["M3 singles, then pack of 24", null, 4, 24, M3],
    ["M4 packs of 12, then 24", 12, 1, 24, M4],
  ])("%s, merged: cancel gives back both halves", async (name, pack, qty, later, shelf) => {
    const p = await product(String(name).slice(0, 2), pack);
    const { winner, loser } = await merged(p, qty);
    const before = (await on(p)).shelf;
    // The merged-away order is gone and gives nothing.
    await expect(cancel(loser)).rejects.toThrow();
    await expect(w.inTenant(() => w.orders.deleteOrder(loser, w.jwt))).rejects.toThrow();
    expect((await on(p)).shelf).toBe(before);
    await setPack(p, later);
    await cancel(winner.id);
    expect(await on(p)).toEqual({ shelf, lots: [100] });
  });

  // The merged line stays in packs here, so the count floor cannot see the merge: only the merge check does.
  it("M5 packs, pack cleared before the merge: master's figure, not the survivor's rows", async () => {
    const p = await product("m5", 24);
    const { winner } = await merged(p, 2, () => setPack(p, null));
    await cancel(winner.id);
    expect(await on(p)).toEqual({ shelf: 8, lots: [100] });
  });

  const remove = (id: string) => w.inTenant(() => w.orders.deleteOrder(id, w.jwt));
  const voidKeeping = (o: { id: string }, keptLines?: Map<string, number>) =>
    w.inTenant(() =>
      w.prisma.tenantTransaction((tx: any) =>
        w.orders.cancelOrderInTx(tx, o, {
          fromStatuses: ["PENDING"],
          statusUpdateData: { status: "CANCELLED" },
          carrier: null,
          user: w.jwt,
          notes: "CANCEL",
          ...(keptLines ? { keepDeliveredUnits: true, keptLines } : {}),
        }),
      ),
    );

  it("S1: cancel then delete, and void then delete: the delete gives nothing more", async () => {
    const p = await product("s1");
    const a = await sell(p, 4);
    await setPack(p, 24);
    await cancel(a.id);
    await remove(a.id);
    await setPack(p, null);
    const b = await sell(p, 4);
    await setPack(p, 24);
    await voidKeeping(b);
    await remove(b.id);
    expect((await on(p)).shelf).toBe(100);
  });

  it("S2: cancel, reopen, cancel again ends where it began", async () => {
    const p = await product("s2");
    const o = await sell(p, 4);
    await setPack(p, 24);
    await cancel(o.id);
    await w.inTenant(() => w.orders.reopenOrder(o.id, w.jwt));
    await cancel(o.id);
    expect((await on(p)).shelf).toBe(100);
  });

  it("S3: 12.1 comes back without residue", async () => {
    const p = await product("s3");
    const o = await sell(p, 12.1);
    await setPack(p, 24);
    await cancel(o.id);
    expect((await on(p)).shelf).toBe(100);
  });

  it("S4: an order whose lines are gone from it gives back nothing", async () => {
    const p = await product("s4");
    const a = await sell(p, 4);
    const b = await sell(p, 4);
    await w.prisma.orderItem.deleteMany({ where: { orderId: { in: [a.id, b.id] } } });
    await cancel(a.id);
    await remove(b.id);
    expect((await on(p)).shelf).toBe(92);
  });

  it("S5: a line raised with no row (partial record): that product goes by the old maths", async () => {
    const p = await product("s5");
    const o = await sell(p, 4);
    await w.prisma.orderItem.update({ where: { id: o.lineItems[0].id }, data: { qty: 6 } });
    await cancel(o.id);
    expect((await on(p)).shelf).toBe(102);
  });

  it("S6: a struck line that was delivered: its goods do not come back", async () => {
    const p = await product("s6");
    const o = await sell(p, 6);
    await w.prisma.orderItem.update({ where: { id: o.lineItems[0].id }, data: { qty: 4 } });
    await w.prisma.orderItem.create({
      data: {
        tenantId: w.tenantId,
        orderId: o.id,
        productId: p,
        qty: 2,
        deliveredQty: 2,
        status: "CANCELLED",
        unitPrice: 5,
        subtotal: 10,
      },
    });
    await cancel(o.id);
    expect((await on(p)).shelf).toBe(98);
  });

  it("S7: a sale with goods already returned from it comes out as before", async () => {
    const p = await product("s7");
    const o = await sell(p, 4);
    await w.prisma.invoice.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        orderId: o.id,
        invoiceNumber: `INV-${w.slug}`,
        status: "SENT",
        issueDate: new Date(),
        dueDate: new Date(),
        subtotal: 20,
        total: 20,
        items: {
          create: [
            {
              tenantId: w.tenantId,
              productId: p,
              orderItemId: o.lineItems[0].id,
              description: "s7",
              qty: 4,
              unitPrice: 5,
              subtotal: 20,
            },
          ],
        },
      } as any,
    });
    const carrying = await draft(p, 1);
    await captureProductsReturn(
      w.prisma,
      w.orders.tenantCtx,
      { tenantId: w.tenantId, customerId: w.customerId, principal: w.jwt },
      carrying.id,
      p,
      1,
      "EXCESS_ORDER",
    );
    expect((await on(p)).shelf).toBe(97);
    await setPack(p, 24);
    await cancel(o.id);
    expect((await on(p)).shelf).toBe(193);
  });

  it("S8: a customer delete (same shared step) gives back what was recorded", async () => {
    const p = await product("s8");
    await sell(p, 4);
    await setPack(p, 24);
    await w.inTenant(() =>
      w.prisma.tenantTransaction((tx: any) =>
        releaseLiveOrderStockInTx(tx, w.tenantId, new Logger("w3008"), [w.customerId]),
      ),
    );
    expect((await on(p)).shelf).toBe(100);
  });

  // Kept goods. qty and deliveredQty are written as an earlier cut or a part delivery leaves them (no stock row).
  const delivered = (o: { lineItems: { id: string }[] }, qty: number, d: number) =>
    w.prisma.orderItem.update({
      where: { id: o.lineItems[0].id },
      data: { qty, deliveredQty: d },
    });
  /** The void-sale path: the answer for the one shipped line, as voidSale passes it. */
  const voidAs = (
    o: { id: string; lineItems: { id: string }[] },
    answer: "cameBackLines" | "keptLines",
    pieces: number,
  ) =>
    w.inTenant(() =>
      w.prisma.tenantTransaction((tx: any) =>
        w.orders.cancelOrderInTx(tx, o, {
          fromStatuses: ["PENDING"],
          statusUpdateData: { status: "CANCELLED" },
          carrier: null,
          user: w.jwt,
          notes: "CANCEL",
          keepDeliveredUnits: true,
          [answer]: new Map([[o.lineItems[0].id, pieces]]),
        }),
      ),
    );
  const reopen = (id: string) => w.inTenant(() => w.orders.reopenOrder(id, w.jwt));
  /** The shelf after each step; lots never move on a sale. */
  async function chain(productId: string, ...steps: Array<() => Promise<unknown>>) {
    const shelves: number[] = [];
    for (const step of steps) {
      await step();
      const now = await on(productId);
      expect(now.lots).toEqual([100]);
      shelves.push(now.shelf);
    }
    return shelves;
  }

  it("K1: cut to 8 with 2 kept, void as came back, reopen, cancel again", async () => {
    const p = await product("k1");
    const o = await sell(p, 10);
    await delivered(o, 8, 10);
    expect(
      await chain(
        p,
        () => voidAs(o, "cameBackLines", 8),
        () => reopen(o.id),
        () => cancel(o.id),
      ),
    ).toEqual([98, 90, 98]);
  });

  it("K2: the same, pack of 24 set between the reopen and the second cancel: master's figure", async () => {
    const p = await product("k2");
    const o = await sell(p, 10);
    await delivered(o, 8, 10);
    expect(
      await chain(
        p,
        () => voidAs(o, "cameBackLines", 8),
        () => reopen(o.id),
        async () => {
          await setPack(p, 24);
          await cancel(o.id);
        },
      ),
    ).toEqual([98, 90, 282]);
  });

  // Limit: the pieces kept are no longer on the line, so this goes by master's maths (true figure 98).
  it("K3: cut and kept, then pack of 24, void as came back: master's figure", async () => {
    const p = await product("k3");
    const o = await sell(p, 10);
    await delivered(o, 8, 10);
    await setPack(p, 24);
    expect(await chain(p, () => voidAs(o, "cameBackLines", 8))).toEqual([282]);
  });

  it("K4: cut and kept, pack of 24, void as did not come back, reopen, void again: nothing moves", async () => {
    const p = await product("k4");
    const o = await sell(p, 10);
    await delivered(o, 8, 10);
    await setPack(p, 24);
    expect(
      await chain(
        p,
        () => voidAs(o, "keptLines", 10),
        () => reopen(o.id),
        () => voidAs(o, "keptLines", 10),
      ),
    ).toEqual([90, 90, 90]);
  });

  it("K5: 1 of 4 delivered then came back, pack of 24: all 4 come back", async () => {
    const p = await product("k5");
    const o = await sell(p, 4);
    await delivered(o, 4, 1);
    await setPack(p, 24);
    expect(await chain(p, () => voidAs(o, "cameBackLines", 1))).toEqual([100]);
  });

  it("K6: 4 packs of 12, 1 kept, reopen, cancel again keeping it", async () => {
    const p = await product("k6", 12);
    const o = await sell(p, 4);
    await delivered(o, 4, 1);
    expect(
      await chain(
        p,
        () => voidAs(o, "keptLines", 1),
        () => reopen(o.id),
        () => voidAs(o, "keptLines", 1),
      ),
    ).toEqual([88, 52, 88]);
  });

  // Limit: after a reopen the kept pieces are outside the newest record, so master's maths (true figure 88).
  it("K7: the same, pack of 24 before the second cancel: master's figure", async () => {
    const p = await product("k7", 12);
    const o = await sell(p, 4);
    await delivered(o, 4, 1);
    expect(
      await chain(
        p,
        () => voidAs(o, "keptLines", 1),
        () => reopen(o.id),
        async () => {
          await setPack(p, 24);
          await voidAs(o, "keptLines", 1);
        },
      ),
    ).toEqual([88, 52, 124]);
  });

  // Limit, on master too: a returned piece that went back on the shelf comes back again with the cancel.
  it("K8: 4 sold, 1 returned to the shelf, cancel: master's figure", async () => {
    const p = await product("k8");
    const o = await sell(p, 4);
    await w.prisma.invoice.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        orderId: o.id,
        invoiceNumber: `INV-K8-${w.slug}`,
        status: "SENT",
        issueDate: new Date(),
        dueDate: new Date(),
        subtotal: 20,
        total: 20,
        items: {
          create: [
            {
              tenantId: w.tenantId,
              productId: p,
              orderItemId: o.lineItems[0].id,
              description: "k8",
              qty: 4,
              unitPrice: 5,
              subtotal: 20,
            },
          ],
        },
      } as any,
    });
    const carrying = await draft(p, 1);
    expect(
      await chain(
        p,
        () =>
          captureProductsReturn(
            w.prisma,
            w.orders.tenantCtx,
            { tenantId: w.tenantId, customerId: w.customerId, principal: w.jwt },
            carrying.id,
            p,
            1,
            "EXCESS_ORDER",
          ),
        () => cancel(o.id),
      ),
    ).toEqual([97, 101]);
  });

  it.each([
    ["two cancels", (id: string) => [cancel(id), cancel(id)]],
    ["a cancel and a delete", (id: string) => [cancel(id), remove(id)]],
  ])("K9: %s at once give the goods back once", async (name, both) => {
    const p = await product(`k9${name.length}`);
    const o = await sell(p, 4);
    await setPack(p, 24);
    expect(await chain(p, () => Promise.allSettled(both(o.id)))).toEqual([100]);
  });

  // Review round 1: chains where a release must take master's maths. Figures by hand.
  const answered = (keptLines: Array<[string, number]>, cameBackLines: Array<[string, number]>) =>
    ({
      keptLines: new Map(keptLines),
      cameBackLines: new Map(cameBackLines),
      keepDeliveredUnits: true,
    }) as const;
  const releaseAs = (tx: any, id: string, extra: Record<string, unknown>) =>
    w.orders.cancelOrderInTx(
      tx,
      { id },
      {
        fromStatuses: ["PENDING"],
        statusUpdateData: { status: "CANCELLED" },
        carrier: null,
        user: w.jwt,
        notes: "CANCEL",
        ...extra,
      },
    );
  const release = (id: string, extra: Record<string, unknown>) =>
    w.inTenant(() => w.prisma.tenantTransaction((tx: any) => releaseAs(tx, id, extra)));
  const edit = (id: string, item: Record<string, unknown>) =>
    w.inTenant(() => w.orders.updateOrderItems(id, { items: [item] } as any, w.jwt));

  it("R1: 1 of 4 packs kept, reopen, void as came back: all 4 packs", async () => {
    const p = await product("r1", 12);
    const o = await sell(p, 4);
    await delivered(o, 4, 1);
    expect(
      await chain(
        p,
        () => voidAs(o, "keptLines", 1),
        () => reopen(o.id),
        () => voidAs(o, "cameBackLines", 1),
      ),
    ).toEqual([88, 52, 100]);
  });

  it("R2: delivery rows say 10, column 0, cut to 8, void as came back: the 2 kept stay out", async () => {
    const p = await product("r2");
    const o = await sell(p, 10);
    await delivered(o, 8, 0);
    await w.prisma.deliveryMutation.create({
      data: {
        tenantId: w.tenantId,
        orderId: o.id,
        orderItemId: o.lineItems[0].id,
        productId: p,
        type: "DELIVERED",
        quantityDelivered: 10,
        note: "Marked delivered in the office",
      } as any,
    });
    expect(await chain(p, () => voidAs(o, "cameBackLines", 8))).toEqual([98]);
  });

  it("R3: 10 kept, reopen, pack of 24, raised to 12, back to draft: the 10 stay out", async () => {
    const p = await product("r3");
    const o = await sell(p, 10);
    const id = o.lineItems[0].id;
    await delivered(o, 10, 10);
    await voidAs(o, "keptLines", 10);
    await reopen(o.id);
    await setPack(p, 24);
    await edit(o.id, { id, action: "UPDATE", qty: 12 });
    expect(await chain(p, () => status(o.id, "DRAFT"))).toEqual([90]);
  });

  it("R4: 4 singles kept, 2 packs of 24 swapped in came back: master's figure", async () => {
    const p = await product("r4");
    const other = await product("r4x");
    const o = await draft(p, 4);
    const swapped = await w.prisma.orderItem.create({
      data: {
        tenantId: w.tenantId,
        orderId: o.id,
        productId: other,
        qty: 2,
        unitPrice: 5,
        subtotal: 10,
      },
    });
    await status(o.id, "PENDING");
    await setPack(p, 24);
    await edit(o.id, { id: swapped.id, action: "UPDATE", substituteProductId: p, qty: 2 });
    await w.prisma.orderItem.updateMany({
      where: { orderId: o.id, id: o.lineItems[0].id },
      data: { deliveredQty: 4 },
    });
    await w.prisma.orderItem.updateMany({
      where: { orderId: o.id, id: { not: o.lineItems[0].id } },
      data: { deliveredQty: 2 },
    });
    const lines = await w.prisma.orderItem.findMany({ where: { orderId: o.id } });
    const pack = lines.find((l) => l.id !== o.lineItems[0].id)!;
    expect(
      await chain(p, () => release(o.id, answered([[o.lineItems[0].id, 4]], [[pack.id, 2]]))),
    ).toEqual([96]);
  });

  it("R5: boxes-of-24 answer after delivery, 4 kept and 1 back: master's figure", async () => {
    const p = await product("r5");
    const o = await draft(p, 4);
    await w.prisma.orderItem.update({
      where: { id: o.lineItems[0].id },
      data: { unitLabel: "Each" },
    });
    const one = await w.prisma.orderItem.create({
      data: {
        tenantId: w.tenantId,
        orderId: o.id,
        productId: p,
        qty: 1,
        unitLabel: "Each",
        unitPrice: 5,
        subtotal: 5,
      },
    });
    await status(o.id, "PENDING");
    await status(o.id, "CONFIRMED");
    await status(o.id, "DELIVERED");
    await answer(p, 24, "box");
    await release(o.id, {
      fromStatuses: ["DELIVERED"],
      ...answered([[o.lineItems[0].id, 4]], [[one.id, 1]]),
    });
    expect((await on(p)).shelf).toBe(2281);
  });

  it("R6: 1 sold and kept, reopen, draft, promote, raise to 3, draft: master's figure", async () => {
    const p = await product("r6");
    const o = await sell(p, 1);
    await delivered(o, 1, 1);
    await voidAs(o, "keptLines", 1);
    await reopen(o.id);
    await status(o.id, "DRAFT");
    await status(o.id, "PENDING");
    await edit(o.id, { id: o.lineItems[0].id, action: "UPDATE", qty: 3 });
    expect(await chain(p, () => status(o.id, "DRAFT"))).toEqual([98]);
  });

  // The counter void zeroes the delivered column before the cancel; its floor still says the goods were handed over.
  it("R7: released before, then a counter-void shape: master's figure", async () => {
    const p = await product("r7");
    const o = await sell(p, 4);
    await delivered(o, 4, 1);
    await voidAs(o, "cameBackLines", 1);
    await reopen(o.id);
    await setPack(p, 24);
    await release(o.id, { bookedFloor: new Map([[o.lineItems[0].id, 4]]) });
    expect((await on(p)).shelf).toBe(192);
  });

  it("R8: goods kept while the release waits for the order lock are seen", async () => {
    const p = await product("r8");
    const o = await sell(p, 10);
    let waiting!: Promise<unknown>;
    await w.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${o.id} FOR UPDATE`;
        waiting = release(o.id, answered([], [[o.lineItems[0].id, 8]]));
        await new Promise((r) => setTimeout(r, 500));
        await tx.orderItem.update({
          where: { id: o.lineItems[0].id },
          data: { qty: 8, deliveredQty: 10 },
        });
      },
      { timeout: 10_000 },
    );
    await waiting;
    expect((await on(p)).shelf).toBe(98);
  });
});
