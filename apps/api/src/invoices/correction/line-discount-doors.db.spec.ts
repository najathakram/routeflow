/** W-3647: a line's discount through every other door: order page, full lists, driver, customer, part bills, merges. */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { describeDb } from "../../common/testing/db-spec";
import {
  A,
  B,
  lineDiscountWorlds,
  ONE,
  type Line,
  type Opt,
  type State,
} from "./testing/line-discount-world";

describeDb("W-3647: a line keeps its discount at every door", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  const world = (state: State, o?: Opt) => all.world(state, o);
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, 120_000);
  afterAll(() => all?.close(), 600_000);
  const T = 120_000;
  const REST = "B 5x10 less 5 = 45";

  it.each(["SENT", "UNDELIVERED"] as const)(
    "T11 %s: price 18.00 on the order page",
    async (state) => {
      const w = await world(state);
      await w.edit({ A: { unitPrice: 18 } });
      expect(await w.show()).toMatchObject({
        total: 215,
        invoice: ["A 10x18 less 10 = 170", REST],
        order: ["A 10x18 = 170", "B 5x10 = 45"],
        orderTotal: 215,
      });
    },
    T,
  );

  // an order without an invoice: a full list over a hand-made draft is refused with or without a discount
  it.each([
    ["staff", "TENANT_ADMIN"],
    ["customer", "CUSTOMER"],
  ] as const)(
    "T15 a full list by %s: A as it is, B 4",
    async (_n, who) => {
      const w = await world("NO_BILL");
      await w.list({ B: 4 }, who);
      const o = await w.order();
      expect(o.lineItems.map((l: any) => Number(l.subtotal)).sort()).toEqual([190, 35]);
      expect(Number(o.total)).toBe(225);
    },
    T,
  );

  it.each([
    ["10, 1, 10 at 5.00 less 10.00", 5, [10, 1, 10], [40, 0, 40]],
    ["9 at 20.00 less 10.00", 20, [9], [170]],
  ])(
    "a customer's list, quantity %s",
    async (_n, price, qtys, totals) => {
      const w = await world("NO_BILL", { lines: [{ ...A, price }] });
      const seen: number[] = [];
      for (const qty of qtys) {
        await w.list({ A: qty }, "CUSTOMER");
        seen.push(Number((await w.order()).total));
      }
      expect(seen).toEqual(totals);
    },
    T,
  );

  it(
    "quantity 9 by a driver",
    async () => {
      const w = await world("UNDELIVERED", ONE);
      await w.onRun();
      await w.edit({ A: { qty: 9 } }, "DRIVER");
      expect(await w.show()).toMatchObject({ total: 170, orderTotal: 170 });
    },
    T,
  );

  it.each([
    ["10 to 12", (_id: string) => ({ type: "CHANGE_QTY", payload: { newQty: 12 } })],
    ["2 more", (id: string) => ({ type: "ADD_ITEM", payload: { productId: id, qty: 2 } })],
  ])(
    "T16 a change approved at the stop, %s",
    async (_n, ask) => {
      const w = await world("UNDELIVERED", ONE);
      await w.onRun();
      const o = await w.order();
      const cr = await w.p.changeRequest.create({
        data: {
          tenantId: w.tenantId,
          orderId: o.id,
          orderItemId: o.lineItems[0].id,
          ...ask(w.products[0].id),
        },
      });
      await w.run(() => all.h.orders.approveChangeRequestAtStop(cr.id, w.users.DRIVER));
      expect(await w.show()).toMatchObject({ orderTotal: 230, total: 230 });
    },
    T,
  );

  it(
    "the product swapped after the discount gave way has none",
    async () => {
      const w = await world("UNDELIVERED", ONE);
      await w.save({ A: { unitPrice: 0.5 } });
      const data = { name: "New", unit: "ea", pricePerUnit: 7, currentStock: 9 };
      const made = await w.p.product.create({ data: { ...data, tenantId: w.tenantId } });
      await w.save({
        A: { id: undefined, productId: made.id, description: "New", unitPrice: 7, discount: 0 },
      });
      expect(await w.show()).toMatchObject({ total: 70, orderTotal: 70 });
    },
    T,
  );

  describe("part bills", () => {
    it.each([
      ["T12 price 18.00", { unitPrice: 18 }, "A 6x18 less 6 = 102", 170],
      ["T22 raised to 12", { qty: 12 }, "A 6x20 less 5 = 115", 230],
    ])(
      "%s: a draft of 6 of 10",
      async (_n, change, bill, orderTotal) => {
        const w = await world("NO_BILL", ONE);
        await w.part(6);
        expect(await w.bills()).toEqual(["A 6x20 less 6 = 114"]);
        await w.edit({ A: change });
        expect(await w.bills()).toEqual([bill]);
        expect(Number((await w.order()).total)).toBe(orderTotal);
      },
      T,
    );

    it(
      "T13 three bills of 3, 3 and 4 give 190.00 and 10.00 in all",
      async () => {
        const w = await world("NO_BILL", ONE);
        for (const n of [3, 3, 4]) await w.part(n);
        const items = await w.p.invoiceItem.findMany({ where: { tenantId: w.tenantId } });
        const sum = (k: string) => items.reduce((n: number, r: any) => n + Number(r[k]), 0);
        expect([sum("subtotal"), sum("discount")].map((n) => n.toFixed(2))).toEqual([
          "190.00",
          "10.00",
        ]);
      },
      T,
    );

    it(
      "T13 10 billed and sent, raised to 12: the last 2 are 40.00",
      async () => {
        const w = await world("NO_BILL", ONE);
        await w.part(10);
        await w.p.invoice.updateMany({
          where: { tenantId: w.tenantId },
          data: { status: "SENT" },
        });
        // raised by a road that leaves the sent bill alone
        const raised = { qty: 12, subtotal: 230 };
        await w.p.orderItem.updateMany({ where: { tenantId: w.tenantId }, data: raised });
        await w.p.order.updateMany({
          where: { tenantId: w.tenantId },
          data: { subtotal: 230, total: 230 },
        });
        await w.part(2);
        expect(await w.bills()).toEqual(["A 10x20 less 10 = 190", "A 2x20 less 0 = 40"]);
        expect(Number((await w.order()).total)).toBe(230);
      },
      T,
    );

    it.each(["SENT", "VOID"])(
      "T17 guard: 3 x 20.00 and 2 x 25.00 on two %s invoices, order price 24.00",
      async (status) => {
        const w = await world("NO_BILL", { lines: [{ qty: 5, price: 25, less: 15 }] });
        const o = await w.order();
        for (const [qty, unitPrice] of [
          [3, 20],
          [2, 25],
        ])
          await w.p.invoice.create({
            data: {
              tenantId: w.tenantId,
              customerId: w.customer.id,
              orderId: o.id,
              invoiceNumber: `INV-W3647-T17-${o.id.slice(0, 8)}-${qty}`,
              status,
              subtotal: qty * unitPrice,
              total: qty * unitPrice,
              items: {
                create: [
                  {
                    tenantId: w.tenantId,
                    orderItemId: o.lineItems[0].id,
                    productId: w.products[0].id,
                    description: "A",
                    qty,
                    unitPrice,
                    subtotal: qty * unitPrice,
                  },
                ],
              },
            },
          });
        all.h.switchOn.delete(w.tenantId);
        await w.edit({ A: { unitPrice: 24 } });
        expect(Number((await w.order()).total)).toBe(120);
      },
      T,
    );
  });

  describe("other line shapes", () => {
    const boxes = (n: number, more = {}) => ({
      line: { boxes: n, pieces: 0, unitsPerBox: 12, ...more },
      product: { unitsPerBox: 12 },
    });
    const twoBoxes: Line = { qty: 24, price: 60, less: 10, ...boxes(2) };
    const free: Line = { qty: 144, price: 35, less: 10, ...boxes(12, { promoFreeUnits: 2 }) };
    it(
      "T7 2 boxes at 60.00 less 10.00, price 55.00",
      async () => {
        const w = await world("UNDELIVERED", { lines: [twoBoxes] });
        await w.save({ A: { unitPrice: 55 } });
        expect(await w.show()).toMatchObject({
          total: 100,
          invoice: ["A 24x55 less 10 = 100"],
          orderTotal: 100,
        });
      },
      T,
    );
    it(
      "T7 a Case line, price 55.00, then 20 pieces of the same product",
      async () => {
        const w = await world("UNDELIVERED", {
          lines: [{ ...twoBoxes, ...boxes(2, { unitLabel: "Case" }) }],
        });
        await w.p.productUnit.create({
          data: {
            tenantId: w.tenantId,
            productId: w.products[0].id,
            label: "Case",
            factorToBase: 12,
            price: "60.00",
          },
        });
        const each = { label: "Piece", factorToBase: 1, price: "5.00" };
        const productId = w.products[0].id;
        await w.p.productUnit.create({ data: { tenantId: w.tenantId, productId, ...each } });
        await w.save({ A: { unitPrice: 55 } });
        expect(await w.show()).toMatchObject({ total: 100, orderTotal: 100 });
        await w.edit({ A: { productId, unitLabel: "Piece", qty: 20, unitPrice: 5 } });
        expect(await w.show()).toMatchObject({ total: 90, orderTotal: 90 });
      },
      T,
    );
    it(
      "T8 12 boxes, 2 free, 35.00 less 10.00, a note",
      async () => {
        const w = await world("UNDELIVERED", { lines: [free] });
        await w.save({ A: { notes: "hello" } });
        expect(await w.show()).toMatchObject({ total: 340, orderTotal: 340 });
        expect((await w.show()).invoice[0]).toContain("less 10");
      },
      T,
    );
    it(
      "T9 a category tax of 10 percent, price 18.00: 17.00",
      async () => {
        const w = await world("UNDELIVERED", ONE);
        const category = await w.p.trackedCategory.create({
          data: { tenantId: w.tenantId, name: `c-${w.tenantId}` },
        });
        const trackedCategoryId = category.id;
        const own = { where: { tenantId: w.tenantId } };
        await w.p.product.updateMany({ ...own, data: { trackedCategoryId } });
        await w.p.orderItem.updateMany({
          ...own,
          data: {
            trackedCategoryId,
            categoryTaxType: "PERCENT_OF_SALE",
            categoryTaxRate: 0.1,
            categoryTaxAmount: 19,
            categoryPriceIncludesTax: false,
          },
        });
        await w.p.order.updateMany({ ...own, data: { hasRegulated: true, total: 209 } });
        await w.edit({ A: { unitPrice: 18 } });
        const o = await w.order();
        expect(
          [o.lineItems[0].subtotal, o.lineItems[0].categoryTaxAmount, o.total].map(Number),
        ).toEqual([170, 17, 187]);
      },
      T,
    );
  });

  it(
    "correction 1: a discount typed smaller on the invoice's own page stays smaller",
    async () => {
      const w = await world("SENT", ONE);
      await w.save({ A: { unitPrice: 0.5 } }); // 10.00 gave way
      const where = { where: { tenantId: w.tenantId } };
      await w.p.invoice.updateMany({ ...where, data: { status: "DRAFT" } });
      all.h.switchOn.delete(w.tenantId); // the invoice's own save, with its back-sync
      await w.save(
        { A: { unitPrice: 0.4, discount: 4 } },
        { expectedOrderRevisionNumber: undefined },
      );
      all.h.switchOn.add(w.tenantId);
      await w.p.invoice.updateMany({ ...where, data: { status: "SENT" } });
      await w.save({ A: { unitPrice: 20 } });
      expect(await w.show()).toMatchObject({ total: 196, orderTotal: 196 });
    },
    T,
  );

  it.each([
    [20, 390 - 10, [0.5]],
    [20, 380, []],
  ])(
    "correction 3: two orders merged, then price %s: %s",
    async (to, total, first: number[]) => {
      const w = await world("NO_BILL", ONE);
      for (const unitPrice of first) await w.edit({ A: { unitPrice } });
      const { lineItems, id: _id, ...one } = await w.order();
      const { id: _l, orderId: _o, components: _c, ...li } = lineItems[0];
      const { orderNumber: _n, ...rest } = one;
      const two = await w.p.order.create({ data: { ...rest, status: "PENDING" } });
      const base = { ...li, orderId: two.id, unitPrice: 20, subtotal: 190, originalPrice: null };
      await w.p.orderItem.create({ data: base });
      if (first.length)
        await w.run(async () =>
          all.h.orders.updateOrderItems(
            two.id,
            {
              items: [
                {
                  id: (await w.p.orderItem.findFirst({ where: { orderId: two.id } })).id,
                  qty: 10,
                  unitPrice: first[0],
                },
              ],
            },
            w.users.TENANT_ADMIN,
          ),
        );
      await w.p.order.updateMany({
        where: { tenantId: w.tenantId },
        data: { status: "PENDING", updatedAt: new Date(Date.now() - 60_000) },
      });
      await w.run(() => all.h.orders.forceConsolidateCustomer(w.customer.id));
      const merged = await w.order();
      expect(merged.lineItems.map((l: any) => Number(l.qty))).toEqual([20]);
      expect(Number(merged.total)).toBe(first.length ? 0 : 380);
      await w.edit({ A: { unitPrice: to } });
      expect(Number((await w.order()).total)).toBe(total);
    },
    T,
  );

  it(
    "a merge moves a line without a product at its stored amount, 2 x 10.00 = 15.00",
    async () => {
      const w = await world("NO_BILL", ONE);
      const { lineItems: _l, id: _id, orderNumber: _n, ...one } = await w.order();
      const two = await w.p.order.create({ data: { ...one, status: "PENDING", total: 15 } });
      const fee = {
        name: "Fee",
        qty: 2,
        unitPrice: 10,
        subtotal: 15,
        priceType: "MANUAL" as const,
      };
      await w.p.orderItem.create({ data: { ...fee, tenantId: w.tenantId, orderId: two.id } });
      await w.p.order.updateMany({
        where: { tenantId: w.tenantId },
        data: { status: "PENDING", updatedAt: new Date(Date.now() - 60_000) },
      });
      await w.run(() => all.h.orders.forceConsolidateCustomer(w.customer.id));
      const rows = await w.p.orderItem.findMany({
        where: { tenantId: w.tenantId, name: "Fee", status: { not: "CANCELLED" } },
        orderBy: { createdAt: "desc" },
      });
      expect(rows.map((r: any) => Number(r.subtotal))[0]).toBe(15);
      const live = await w.p.order.findMany({
        where: { tenantId: w.tenantId, status: { not: "CANCELLED" } },
      });
      expect(live.map((o: any) => Number(o.total))).toEqual([205]);
    },
    T,
  );
});
