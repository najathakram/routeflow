/**
 * W-3877, real Postgres through OrdersService.updateOrderItems: a save that changes no line's goods or price keeps a
 * CONFIRMED order confirmed. Before: a note alone sent it back to PENDING, with "reverted to PENDING" in its notes and a
 * status event. A save that does change the goods, the count, the unit or the price sends it back as before.
 * SAFETY: one throwaway `qa-w3877-*` tenant (`assertTestTenant` in `buildOrderStockWorld`), wiped in `afterAll`.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Logger } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { buildOrderStockWorld } from "../inventory/testing/order-stock-world";

describeDb("W-3877: only changed goods or prices send a confirmed order back to Pending", () => {
  let w: Awaited<ReturnType<typeof buildOrderStockWorld>>;
  let T: { tenantId: string };
  let driver: any;
  let driverId: string;
  let seq = 0;
  const emitted = jest.fn();
  const captured = jest.fn(async () => ({ minted: null }));

  beforeAll(async () => {
    Logger.overrideLogger(false);
    w = await buildOrderStockWorld("w3877", "note-keeps-status.db.spec.ts");
    T = { tenantId: w.tenantId };
    const quiet: any = new Proxy(
      { emitOrderStatusChanged: emitted },
      { get: (t: any, p) => t[p] ?? (p === "then" || typeof p === "symbol" ? undefined : () => 0) },
    );
    Object.assign(w.orders, {
      gateway: quiet,
      oversellReader: { read: async () => ({ allowOversell: true }) },
      inlineReturns: {
        assertInlineReturnAllowed: async () => undefined,
        preflightCapture: async () => 1,
        reserveCreditNoteNumber: async () => "CM-1",
        lockCustomerInTx: async () => undefined,
        captureAndIssueInTx: captured,
        saleAsTyped: async () => undefined,
      },
    });
    const du = await w.prisma.user.create({
      data: { ...T, email: `d-${w.slug}@example.invalid`, username: `d-${w.slug}`, role: "DRIVER" },
    });
    driverId = (await w.prisma.driver.create({ data: { ...T, userId: du.id } })).id;
    driver = { ...w.jwt, sub: du.id, username: du.username, role: "DRIVER" };
  }, 120_000);
  afterAll(async () => {
    await w?.prisma.routeRunStop.deleteMany({ where: T });
    await w?.cleanup();
  }, 120_000);
  beforeEach(() => jest.clearAllMocks());

  /** A confirmed order: 10 boxes of 12 at 12.00, 4 pieces at 5.00 and, for the office, an unlisted line of 3.00. */
  async function sell(unlisted = true) {
    const [box, loose, other] = [
      await w.product(`box${++seq}`, 1000),
      await w.product(`loose${seq}`, 1000),
      await w.product(`other${seq}`, 1000),
    ];
    await w.prisma.product.update({
      where: { id: box },
      data: { unitsPerBox: 12, pricePerUnit: 12 },
    });
    const { order, items } = await w.bookOrder({
      status: "CONFIRMED",
      lines: [
        { productId: box, qty: 120 },
        { productId: loose, qty: 4 },
      ],
    });
    await w.prisma.orderItem.update({
      where: { id: items[0].id },
      data: { boxes: 10, pieces: 0, unitsPerBox: 12, unitPrice: 12, subtotal: 120 },
    });
    await w.prisma.orderItem.updateMany({ where: { orderId: order.id }, data: { name: null } });
    // the loose line stands at a staff price, so it takes a reason
    await w.prisma.product.update({ where: { id: loose }, data: { pricePerUnit: 6 } });
    await w.prisma.orderItem.update({
      where: { id: items[1].id },
      data: { priceType: "DISCOUNTED", originalPrice: 6, overrideReason: "ripe" },
    });
    const [extra] = unlisted
      ? await w.prisma.orderItem.createManyAndReturn({
          data: [
            { ...T, orderId: order.id, name: "Gift wrap", qty: 1, unitPrice: 3, subtotal: 3 },
          ] as any,
        })
      : [];
    const total = unlisted ? 143 : 140;
    await w.prisma.order.update({
      where: { id: order.id },
      data: { subtotal: total, total, notes: "Back door" },
    });
    return { id: order.id, box, loose, other, boxed: items[0].id, single: items[1].id, extra };
  }
  type Sold = Awaited<ReturnType<typeof sell>>;

  const save = (x: Sold, dto: object, user: any = w.jwt, opts?: object) =>
    w.inTenant(() => w.orders.updateOrderItems(x.id, { items: [], ...dto } as any, user, opts));
  /** The customer's own page sends the whole list; the old page names no lines. */
  const customer = async (x: Sold, named: boolean, count = 4) => {
    const items = (await linesOf(x)).map((l) => ({
      ...(named ? { orderItemId: l.id } : {}),
      productId: l.productId,
      qty: l.productId === x.box ? 120 : count,
    }));
    const buyer = { ...w.jwt, role: "CUSTOMER" };
    return save(x, { items, ...(named ? { namesLines: true } : {}) }, buyer, {
      buyerLineIds: true,
    });
  };

  const header = (x: Sold) => w.prisma.order.findUniqueOrThrow({ where: { id: x.id } });
  const linesOf = (x: Sold) =>
    w.prisma.orderItem.findMany({ where: { orderId: x.id, status: { not: "CANCELLED" } } });
  /** Every live line's goods and money, and the shelf of each product. */
  const figures = async (x: Sold) => ({
    lines: (await linesOf(x))
      .map((l) =>
        [l.productId ?? l.name, l.boxes, l.qty, l.unitPrice, l.subtotal].map(String).join(" "),
      )
      .sort(),
    shelf: [await w.stockOf(x.box), await w.stockOf(x.loose), await w.stockOf(x.other)],
    moves: (await w.movements(x.box)).length + (await w.movements(x.loose)).length,
  });
  const run = async (x: Sold, status: "SCHEDULED" | "IN_PROGRESS") => {
    const route = await w.prisma.route.create({ data: { ...T, name: `r${++seq}` } });
    const { id: routeStopId } = await w.prisma.routeStop.create({
      data: { ...T, routeId: route.id, stopNumber: 1, customerId: w.customerId },
    });
    const { id } = await w.prisma.routeRun.create({
      data: { ...T, routeId: route.id, scheduledDate: new Date(), status, driverId },
    });
    const stop = await w.prisma.routeRunStop.create({
      data: { ...T, routeRunId: id, routeStopId, stopNumber: 1, status: "PENDING" },
    });
    const on = { routeRunId: id, routeRunStopId: stop.id };
    await w.prisma.order.update({ where: { id: x.id }, data: on });
  };

  // [the save, what it sends, the order's total after it, its notes after it]
  const KEEPS: Array<[string, (x: Sold) => Promise<unknown>, number?, string?]> = [
    ["a line's note", (x) => save(x, { items: [{ id: x.single, notes: "ripe ones" }] })],
    ["a line's note emptied", (x) => save(x, { items: [{ id: x.single, notes: "" }] })],
    [
      "the order's own note",
      (x) => save(x, { orderNotes: "Ring twice" }),
      143,
      "Back door\nRing twice",
    ],
    [
      "the reason of a price",
      (x) => save(x, { items: [{ id: x.single, overrideReason: "as agreed" }] }),
    ],
    ["the shipping fee", (x) => save(x, { shippingFee: 7.5 }), 150.5],
    ["a return", (x) => save(x, { inlineReturn: { items: [] } })],
    [
      "every line sent back as it stands, by an older page",
      (x) =>
        save(x, {
          items: [
            { id: x.boxed, action: "UPDATE", qty: 120, boxes: 10, pieces: 0, unitPrice: 12 },
            { id: x.single, action: "UPDATE", qty: 4, unitPrice: 5, notes: "ripe ones" },
            { id: x.extra.id, action: "UPDATE", name: "Gift wrap", qty: 1, unitPrice: 3 },
          ],
        }),
    ],
  ];

  it.each(KEEPS)("stays Confirmed: %s", async (_n, act, total = 143, notes = "Back door") => {
    const x = await sell();
    await run(x, "SCHEDULED");
    const before = await figures(x);
    for (const again of [notes, null]) {
      await act(x);
      const o = await header(x);
      expect([o.status, Number(o.total)]).toEqual(["CONFIRMED", total]);
      expect(o.notes).not.toContain("reverted");
      if (again) expect(o.notes).toBe(again);
      expect(await figures(x)).toEqual(before);
    }
    expect(emitted).not.toHaveBeenCalled();
  });

  it("what the save was for is stored: the note, the reason, the return", async () => {
    const x = await sell();
    await save(x, {
      items: [{ id: x.single, notes: "ripe ones", overrideReason: "as agreed" }],
      inlineReturn: { items: [] },
    });
    const l = await w.prisma.orderItem.findUniqueOrThrow({ where: { id: x.single } });
    expect([l.notes, l.overrideReason]).toEqual(["ripe ones", "as agreed"]);
    expect(captured).toHaveBeenCalledTimes(1);
    expect((await header(x)).status).toBe("CONFIRMED");
  });

  it("stays Confirmed: a credit memo alone, chosen for the order", async () => {
    const x = await sell();
    const memo = await w.prisma.creditNote.create({
      data: { ...T, customerId: w.customerId, creditNoteNumber: `CM-${w.slug}`, amount: 5 },
    });
    try {
      await save(x, { appliedCreditNotes: [{ creditNoteId: memo.id, amount: 5 }] });
      const links = await w.prisma.orderCreditNote.findMany({ where: { orderId: x.id } });
      expect(links.map((l) => Number(l.amount))).toEqual([5]);
      const o = await header(x);
      expect([o.status, Number(o.total), o.notes]).toEqual(["CONFIRMED", 143, "Back door"]);
      expect(emitted).not.toHaveBeenCalled();
    } finally {
      await w.prisma.orderCreditNote.deleteMany({ where: { orderId: x.id } });
      await w.prisma.creditNote.delete({ where: { id: memo.id } });
    }
  });

  it.each([true, false])(
    "stays Confirmed: the customer saves the list unchanged (lines named: %s)",
    async (named) => {
      const x = await sell(false);
      const before = await figures(x);
      await customer(x, named);
      const o = await header(x);
      expect([o.status, Number(o.total), o.notes]).toEqual(["CONFIRMED", 140, "Back door"]);
      expect(await figures(x)).toEqual(before);
      expect(emitted).not.toHaveBeenCalled();
      await customer(x, named, 5); // a changed count still goes back
      expect((await header(x)).status).toBe("PENDING");
    },
  );

  // Green before and after the cure.
  const line = (over: object) => (x: Sold) => save(x, { items: [{ id: x.single, ...over }] });
  const GOES_BACK: Array<[string, (x: Sold) => Promise<unknown>]> = [
    ["a count", line({ qty: 5 })],
    ["a count beside a note", line({ qty: 5, notes: "ripe ones" })],
    ["a price", line({ qty: 4, unitPrice: 5.5 })],
    ["a line taken off", line({ action: "CANCEL" })],
    ["another product, same count and price", (x) => line({ substituteProductId: x.other })(x)],
    ["a line added", (x) => save(x, { items: [{ productId: x.other, qty: 1 }] })],
    [
      "an unlisted line renamed",
      (x) => save(x, { items: [{ id: x.extra.id, name: "Gift bag", qty: 1, unitPrice: 3 }] }),
    ],
    [
      "10 boxes made 10 loose pieces",
      (x) => save(x, { items: [{ id: x.boxed, qty: 10, boxes: 0, pieces: 10 }] }),
    ],
  ];

  it.each(GOES_BACK)("goes back to Pending: %s", async (_n, act) => {
    const x = await sell();
    await act(x);
    const o = await header(x);
    expect(o.status).toBe("PENDING");
    expect(o.notes).toContain("reverted to PENDING");
    expect(emitted).toHaveBeenCalledTimes(1);
  });

  it("a note, then a count: Confirmed, then Pending", async () => {
    const x = await sell();
    await line({ notes: "ripe ones" })(x);
    expect((await header(x)).status).toBe("CONFIRMED");
    await line({ qty: 5 })(x);
    expect((await header(x)).status).toBe("PENDING");
  });

  // The second row turns to CONFIRMED at 80.00 once the page sends the note alone (#6246).
  it.each([
    ["36 pieces, 3 Cases", { qty: 36, subtotal: 72 }, "CONFIRMED"],
    [
      "40 pieces kept as 3 Cases, stored at 72.00 by this save",
      { qty: 40, subtotal: 80 },
      "PENDING",
    ],
  ])("a Case line sent back with its count and a note: %s", async (_n, stored, status) => {
    const x = await sell();
    await w.prisma.productUnit.create({
      data: { ...T, productId: x.box, label: "Case", factorToBase: 12, price: 24 },
    });
    await w.prisma.orderItem.update({
      where: { id: x.boxed },
      data: { unitLabel: "Case", boxes: 3, pieces: 0, unitPrice: 24, ...stored },
    });
    const sent = { id: x.boxed, productId: x.box, unitLabel: "Case", qty: 3, notes: "ripe ones" };
    await save(x, { items: [sent] });
    const l = await w.prisma.orderItem.findUniqueOrThrow({ where: { id: x.boxed } });
    expect([Number(l.subtotal), l.notes, (await header(x)).status]).toEqual([
      72,
      "ripe ones",
      status,
    ]);
  });

  it("stays Confirmed with the run under way, by the office and by the driver, on a changed count", async () => {
    const x = await sell();
    await run(x, "IN_PROGRESS");
    await line({ qty: 5 })(x);
    await save(x, { items: [{ id: x.single, action: "UPDATE", qty: 6 }] }, driver);
    expect(Number((await linesOf(x)).find((l) => l.id === x.single)!.qty)).toBe(6);
    expect((await header(x)).status).toBe("CONFIRMED");
    expect(emitted).not.toHaveBeenCalled();
  });
});
