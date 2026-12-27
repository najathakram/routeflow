/**
 * SA-946 verdict 3, W-867 (real Postgres, throwaway `qa-*` tenant): an open line with no box split books at the live
 * pack, so once stock is in pieces it credits back exactly what the conversion made of it. A saved line never changes.
 */
import { randomUUID } from "crypto";
import { computeLineSubtotal } from "@routeflow/pricing";
import type { PackAsk } from "@routeflow/types";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { standardRestockResolver } from "../returns/returns-restock-pieces";
import { restockReturnItems } from "../returns/returns-restock.util";
import { applyPackIntroduction } from "./pack-intro-apply";

describeDb("SA-946 verdict 3: open lines after a pack is introduced", () => {
  let w: OrderStockWorld;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    w = await buildOrderStockWorld("packintro", "pack-intro-orders.db.spec.ts");
  }, 120_000);

  afterAll(async () => {
    await w?.prisma.returnItem.deleteMany({ where: { tenantId: w.tenantId } });
    await w?.prisma.return.deleteMany({ where: { tenantId: w.tenantId } });
    await w?.prisma.stockCountLine.deleteMany({ where: { tenantId: w.tenantId } });
    await w?.prisma.stockCountSession.deleteMany({ where: { tenantId: w.tenantId } });
    await w?.cleanup();
  });

  const introduce = (
    productId: string,
    to: number,
    reading: "box" | "piece" = "box",
    perSource: object = {},
  ) =>
    w.prisma.$transaction(async (tx) => {
      const data: Record<string, unknown> = { unitsPerBox: to };
      await applyPackIntroduction(tx as any, {
        tenantId: w.tenantId,
        productId,
        from: null,
        to,
        reading,
        ...perSource,
        data,
        actorId: null,
      });
      await tx.product.update({ where: { id: productId }, data });
    });

  /** A save with no answer, which asks. */
  const ask = (productId: string) =>
    w.prisma.$transaction((tx) =>
      applyPackIntroduction(tx as any, {
        tenantId: w.tenantId,
        productId,
        from: null,
        to: 5,
        reading: undefined,
        data: { unitsPerBox: 5 },
        actorId: null,
      }),
    );

  const answerCode = (productId: string, reading: "box" | "piece" = "box") =>
    introduce(productId, 24, reading).then(
      () => ({ code: "saved", orderNumber: undefined }),
      (e) => ({ code: e?.response?.code, orderNumber: e?.response?.orderNumber }),
    );

  it("PI-O1: 50 on hand, an open line of 3, the box answer at 10: cancelling credits 30 and stock is 500", async () => {
    const p = await w.product("pi-o1", 50);
    const { order, items } = await w.bookOrder({
      status: "CONFIRMED",
      lines: [{ productId: p, qty: 3 }],
    });
    expect(await w.stockOf(p)).toBe(47);

    await introduce(p, 10);
    expect(await w.stockOf(p)).toBe(470);

    const before = await w.prisma.orderItem.findUniqueOrThrow({ where: { id: items[0].id } });
    await w.inTenant(() => w.orders.changeStatus(order.id, { status: "CANCELLED" }, w.jwt));

    expect(await w.stockOf(p)).toBe(500);
    const after = await w.prisma.orderItem.findUniqueOrThrow({ where: { id: items[0].id } });
    expect([after.qty, after.unitPrice, after.subtotal, after.unitsPerBox]).toEqual([
      before.qty,
      before.unitPrice,
      before.subtotal,
      before.unitsPerBox,
    ]);
  });

  describe("SA-1093 Rule 6: PI-O3, an open line with its own unit or box split", () => {
    const answer = answerCode;
    const OWN: [string, Record<string, unknown>][] = [
      ["its own unit", { unitLabel: "Each" }],
      ["a box split", { boxes: 0, pieces: 3 }],
      ["a pack of its own", { unitsPerBox: 12 }],
    ];

    it.each(OWN)(
      "PI-O3: %s refuses Boxes, naming the order, and nothing is written",
      async (_, own) => {
        const p = await w.product(`pi-o3-${Object.keys(own)[0]}`, 50);
        const { order, items } = await w.bookOrder({
          status: "CONFIRMED",
          lines: [{ productId: p, qty: 3 }],
        });
        await w.prisma.orderItem.update({ where: { id: items[0].id }, data: own });
        const rows = (await w.movements(p)).length;

        const out = await answer(p);

        expect(out.code).toBe("PACK_OPEN_LINES");
        expect(out.orderNumber).toBe(order.orderNumber);
        expect(await w.stockOf(p)).toBe(47);
        expect((await w.movements(p)).length).toBe(rows);
      },
    );

    it.each(OWN)("PI-O3: %s, Pieces saves", async (_, own) => {
      const p = await w.product(`pi-o3p-${Object.keys(own)[0]}`, 50);
      const { items } = await w.bookOrder({
        status: "CONFIRMED",
        lines: [{ productId: p, qty: 3 }],
      });
      await w.prisma.orderItem.update({ where: { id: items[0].id }, data: own });

      expect((await answer(p, "piece")).code).toBe("saved");
      expect(await w.stockOf(p)).toBe(47);
    });

    it.each(["PENDING", "OUT_FOR_DELIVERY", "PARTIALLY_DELIVERED"])(
      "PI-O3: every status a cancel credits from refuses: %s",
      async (status) => {
        const p = await w.product(`pi-o3s-${status}`, 50);
        const { items } = await w.bookOrder({ status, lines: [{ productId: p, qty: 3 }] } as any);
        await w.prisma.orderItem.update({
          where: { id: items[0].id },
          data: { unitLabel: "Each" },
        });

        expect((await answer(p)).code).toBe("PACK_OPEN_LINES");
      },
    );

    it.each(["DRAFT", "DELIVERED", "CANCELLED"])(
      "PI-O3: an order %s holds nothing a cancel would credit",
      async (status) => {
        const p = await w.product(`pi-o3n-${status}`, 50);
        const { items } = await w.bookOrder({ status, lines: [{ productId: p, qty: 3 }] } as any);
        await w.prisma.orderItem.update({
          where: { id: items[0].id },
          data: { unitLabel: "Each" },
        });

        expect((await answer(p)).code).toBe("saved");
      },
    );

    it("PI-O3: a cancelled line, a blank label and a plain line all save", async () => {
      const p = await w.product("pi-o3-lines", 50);
      const { items } = await w.bookOrder({
        status: "CONFIRMED",
        lines: [
          { productId: p, qty: 1 },
          { productId: p, qty: 1 },
          { productId: p, qty: 1 },
        ],
      });
      await w.prisma.orderItem.update({
        where: { id: items[0].id },
        data: { unitLabel: "Each", status: "CANCELLED" },
      });
      await w.prisma.orderItem.update({ where: { id: items[1].id }, data: { unitLabel: "  " } });

      expect((await answer(p)).code).toBe("saved");
    });
  });

  describe("SA-1093 Rule 5: an open count", () => {
    const refusal = (productId: string, reading: "box" | "piece" = "box") =>
      introduce(productId, 24, reading).then(
        () => "saved",
        (e) => e?.response?.code,
      );
    const counted = async (productId: string) => {
      const session = await w.prisma.stockCountSession.create({
        data: { tenantId: w.tenantId, startedById: w.jwt.sub, name: `count ${productId}` },
      });
      return w.prisma.stockCountLine.create({
        data: {
          tenantId: w.tenantId,
          sessionId: session.id,
          productId,
          mode: "REPLACE",
          countedQty: 40,
          expectedQty: 50,
          countedById: w.jwt.sub,
        },
      });
    };
    const answers = (productId: string) =>
      w.prisma.auditLog.count({
        where: { entityType: "Product", entityId: productId, action: "product.pack_introduced" },
      });

    it("K-1: a line on an open count refuses Boxes, and nothing is written", async () => {
      const p = await w.product("k1", 50);
      await counted(p);
      const rows = (await w.movements(p)).length;

      expect(await refusal(p)).toBe("PRODUCT_IN_OPEN_COUNT");

      expect(await w.stockOf(p)).toBe(50);
      expect((await w.movements(p)).length).toBe(rows);
      expect(await answers(p)).toBe(0);
    });

    it("K-2: the same line, Pieces saves", async () => {
      const p = await w.product("k2", 50);
      await counted(p);

      expect(await refusal(p, "piece")).toBe("saved");
      expect(await w.stockOf(p)).toBe(50);
    });

    it("K-3: the line removed, Boxes saves", async () => {
      const p = await w.product("k3", 50);
      const line = await counted(p);
      await w.prisma.stockCountLine.delete({ where: { id: line.id } });

      expect(await refusal(p)).toBe("saved");
      expect(await w.stockOf(p)).toBe(1200);
    });

    it("K-3: a finished count holds nothing", async () => {
      const p = await w.product("k3done", 50);
      const line = await counted(p);
      await w.prisma.stockCountSession.update({
        where: { id: line.sessionId },
        data: { status: "DISCARDED" },
      });

      expect(await refusal(p)).toBe("saved");
    });
  });

  it("PI-O2: a line with no box split prices the same at N as at blank", () => {
    const line = { qty: 3, unitPrice: 24 };
    expect(computeLineSubtotal({ ...line, unitsPerBox: 10 })).toBe(
      computeLineSubtotal({ ...line, unitsPerBox: null }),
    );
    expect(computeLineSubtotal({ ...line, unitsPerBox: 10 })).toBe(72);
  });

  /** W-2213: 100 pieces came in, 8 boxes of 5 went out; each source has its own answer. */
  describe("W-2213: one answer per source", () => {
    const PIECE_BOX = { receivedReading: "piece", handReading: "box" } as const;
    /** 100 pieces came in an hour ago. */
    async function opened(tag: string) {
      const p = await w.product(tag, 0);
      await w.prisma.stockMovement.create({
        data: {
          tenantId: w.tenantId,
          productId: p,
          type: "PURCHASE",
          quantity: 100,
          stockAfter: 100,
          createdAt: new Date(Date.now() - 60 * 60_000),
        },
      });
      await w.prisma.product.update({ where: { id: p }, data: { currentStock: 100 } });
      return p;
    }
    async function case1(tag: string) {
      const p = await opened(tag);
      const plain = await w.bookOrder({
        status: "CONFIRMED",
        lines: [{ productId: p, qty: 8 }],
      });
      return { p, plain };
    }
    /** Case 1 and an open order for one case of 12, in the line's own unit. */
    async function withCase(tag: string) {
      const { p } = await case1(tag);
      const own = await w.bookOrder({ status: "CONFIRMED", lines: [{ productId: p, qty: 12 }] });
      await w.prisma.orderItem.update({
        where: { id: own.items[0].id },
        data: { unitLabel: "Case", boxes: 1, pieces: 0, unitsPerBox: 12 },
      });
      expect(await w.stockOf(p)).toBe(80);
      return { p, own };
    }
    const cancel = (id: string) =>
      w.inTenant(() => w.orders.changeStatus(id, { status: "CANCELLED" }, w.jwt));

    it("PI-O4: cancelling the 8 boxes after piece / box: 60 becomes 100", async () => {
      const { p, plain } = await case1("pi-o4");
      await introduce(p, 5, "box", PIECE_BOX);
      expect(await w.stockOf(p)).toBe(60);
      await cancel(plain.order.id);
      expect(await w.stockOf(p)).toBe(100);
    });

    it("PI-O5: an open case of 12 in its own unit saves: 48, then 60 after its cancel", async () => {
      const { p, own } = await withCase("pi-o5");
      await introduce(p, 5, "box", PIECE_BOX);
      expect(await w.stockOf(p)).toBe(48);
      await cancel(own.order.id);
      expect(await w.stockOf(p)).toBe(60);
    });

    it("PI-O5: asked before, the one answer from the new question saves too", async () => {
      const { p, own } = await withCase("pi-o5again");
      await introduce(p, 5, "piece");
      await w.prisma.product.update({ where: { id: p }, data: { unitsPerBox: null } });
      expect((await answerCode(p)).code).toBe("PACK_OPEN_LINES");
      await introduce(p, 5, "box", { receivedReading: "box", handReading: "box" });
      // 92 boxes less the case, which was 12 pieces already
      expect(await w.stockOf(p)).toBe(92 * 5 - 12);
      await cancel(own.order.id);
      expect(await w.stockOf(p)).toBe(92 * 5);
    });

    it("PI-O6: that case delivered, then returned: 48 becomes 60", async () => {
      const { p, own } = await withCase("pi-o6");
      await introduce(p, 5, "box", PIECE_BOX);
      await w.prisma.order.update({ where: { id: own.order.id }, data: { status: "DELIVERED" } });
      await w.inTenant(() =>
        w.prisma.tenantTransaction((tx) =>
          restockReturnItems(
            tx as any,
            { id: randomUUID(), items: [{ productId: p, qty: 12, restock: true }] },
            null,
            standardRestockResolver(tx, own.order.id, { inTodaysPieces: true }),
          ),
        ),
      );
      expect(await w.stockOf(p)).toBe(60);
    });

    /** The figures the question shows, by the answer for what went out ("all" when it was asked before). */
    const shown = (productId: string) =>
      ask(productId).then(
        () => Promise.reject(new Error("saved without asking")),
        (e) => e.response.ask as PackAsk,
      );
    const caseUnit = { unitLabel: "Case", boxes: 1, pieces: 0, unitsPerBox: 12 };
    /** `n` delivered orders of one case of 12 each, in the line's own unit. */
    async function deliveredCases(p: string, n: number, line: object = {}) {
      const ids: string[] = [];
      for (let i = 0; i < n; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        const o = await w.bookOrder({ status: "DELIVERED", lines: [{ productId: p, qty: 12 }] });
        // eslint-disable-next-line no-await-in-loop
        await w.prisma.orderItem.update({
          where: { id: o.items[0].id },
          data: { ...caseUnit, deliveredQty: 12, ...line },
        });
        ids.push(o.order.id);
      }
      return ids;
    }
    const comeBack = async (p: string, orderId: string) => {
      const order = await w.prisma.order.findUniqueOrThrow({ where: { id: orderId } });
      const ret = await w.prisma.return.create({
        data: {
          tenantId: w.tenantId,
          orderId,
          customerId: order.customerId,
          reason: "DAMAGED",
          status: "RECEIVED",
          items: { create: { tenantId: w.tenantId, productId: p, qty: 12 } },
        },
        include: { items: true },
      });
      await w.inTenant(() =>
        w.prisma.tenantTransaction((tx) =>
          restockReturnItems(
            tx as any,
            ret as any,
            null,
            standardRestockResolver(tx, orderId, { inTodaysPieces: true }),
          ),
        ),
      );
    };

    it("PI-O7: 8 boxes and a delivered case out: 48 is shown and saved, and its return adds 12", async () => {
      const { p } = await case1("pi-o7");
      const [order] = await deliveredCases(p, 1);
      const ask = await shown(p);
      expect(ask.rows.map((r) => [r.side, r.qty])).toEqual([
        ["received", 100],
        ["sold", 8],
      ]);
      expect(ask.outcomes.find((o) => o.received === "piece" && o.sold === "box")?.stock).toBe(48);
      await introduce(p, 5, "box", PIECE_BOX);
      expect(await w.stockOf(p)).toBe(48);
      await comeBack(p, order);
      expect(await w.stockOf(p)).toBe(60);
    });

    it.each([
      ["none", 0, 30],
      ["one", 1, 42],
    ])("PI-O8: 2 boxes and five delivered cases out, %s returned", async (_, back, want) => {
      const p = await opened(`pi-o8-${back}`);
      await w.bookOrder({ status: "CONFIRMED", lines: [{ productId: p, qty: 2 }] });
      const orders = await deliveredCases(p, 5);
      for (const id of orders.slice(0, back)) {
        // eslint-disable-next-line no-await-in-loop
        await comeBack(p, id);
      }
      await introduce(p, 5, "box", PIECE_BOX);
      expect(await w.stockOf(p)).toBe(want);
    });

    it("PI-O9: a delivered line cut below what was delivered keeps the 12 it booked: 48", async () => {
      const { p } = await case1("pi-o9");
      await deliveredCases(p, 1, { qty: 7, boxes: 0, pieces: 7 });
      await introduce(p, 5, "box", PIECE_BOX);
      expect(await w.stockOf(p)).toBe(48);
    });

    it("PI-O9: a short delivery, 7 of the case: its stock row still says 12: 48", async () => {
      const { p } = await case1("pi-o9short");
      await deliveredCases(p, 1, { deliveredQty: 7 });
      await introduce(p, 5, "box", PIECE_BOX);
      expect(await w.stockOf(p)).toBe(48);
    });

    /** 100 boxes on hand, answered once before, then one open case of 12 goes out: 88. */
    async function askedBefore(tag: string, beforeCase: (p: string) => Promise<unknown>) {
      const p = await w.product(tag, 100);
      await introduce(p, 5, "piece");
      await w.prisma.product.update({ where: { id: p }, data: { unitsPerBox: null } });
      await beforeCase(p);
      const own = await w.bookOrder({ status: "CONFIRMED", lines: [{ productId: p, qty: 12 }] });
      await w.prisma.orderItem.update({ where: { id: own.items[0].id }, data: caseUnit });
      return { p, own };
    }
    const ALL_BOXES = { receivedReading: "box", handReading: "box" } as const;

    it("PI-O10: asked before, 100 boxes less an open case: 488 is shown and saved, 500 after its cancel", async () => {
      const { p, own } = await askedBefore("pi-o10", async () => undefined);
      expect((await shown(p)).outcomes.map((o) => o.stock)).toEqual([88, 488]);
      await introduce(p, 5, "box", ALL_BOXES);
      expect(await w.stockOf(p)).toBe(488);
      await cancel(own.order.id);
      expect(await w.stockOf(p)).toBe(500);
    });

    it("PI-O11: a count of 100 opened before that case went out still posts to 488", async () => {
      const { p } = await askedBefore("pi-o11", (id) =>
        w.prisma.stockCountSession.create({
          data: {
            tenantId: w.tenantId,
            startedById: w.jwt.sub,
            lines: {
              create: {
                tenantId: w.tenantId,
                productId: id,
                countedQty: 100,
                expectedQty: 100,
                countedById: w.jwt.sub,
              },
            },
          } as any,
        }),
      );
      await introduce(p, 5, "box", ALL_BOXES);
      const line = await w.prisma.stockCountLine.findFirstOrThrow({ where: { productId: p } });
      expect([Number(line.countedQty), Number(line.expectedQty)]).toEqual([500, 500]);
      expect(await w.stockOf(p)).toBe(488);
    });
  });
});
