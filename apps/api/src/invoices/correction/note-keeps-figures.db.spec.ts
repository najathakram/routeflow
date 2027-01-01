/** W-3928: a save that changes no money keeps every figure, whatever the business's tax or the customer's exemption is now. */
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
import { notesOnly } from "../../orders/note-alone";
import { lineDiscountWorlds, type Opt, type World } from "../../../test/line-discount-worlds";

const T = 120_000;
const TEN = { lines: [{ qty: 10, price: 20, less: 0 }], taxRate: "8" };
const SIX = { lines: [{ qty: 6, price: 20, less: 20 }], taxRate: "8" };
const PAID_ON = "2026-12-01";

describeDb("W-3928: a note keeps every figure", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, T);
  afterAll(() => all?.close(), 600_000);

  /** The sale as both pages show it. */
  const see = async (w: World) => {
    const [i, o, { credit }] = [await w.inv(), await w.order(), await w.show()];
    return {
      total: Number(i.total),
      tax: Number(i.taxAmount),
      status: i.status,
      paidOn: i.paidAt?.toISOString().slice(0, 10) ?? null,
      order: Number(o.total),
      orderTax: Number(o.tax),
      credit,
    };
  };
  const mine = (w: World) => ({ where: { tenantId: w.tenantId } });
  const set = (w: World, data: object) => w.p.invoice.updateMany({ ...mine(w), data });
  const payAll = async (w: World) => {
    await w.pay(Number((await w.inv()).total));
    await set(w, { status: "PAID", paidAt: new Date(`${PAID_ON}T00:00:00Z`) });
    return w;
  };
  const sent = (o: Opt = TEN) => all.world("SENT", o);
  const paid = async (o?: Opt) => payAll(await sent(o));
  const draft = () => all.world("UNDELIVERED", TEN);
  const deposit = async (o: Opt = SIX) => {
    const w = await all.world("UNDELIVERED", o);
    await set(w, { status: "SENT", depositPercent: 50, sentAt: new Date() });
    return w;
  };
  /** 10 x 6.00 and 5 x 8.00 at 8%, a levy of 5% on the second: 110.00. `levy` 0: sold to an exempt customer, 100.00. */
  const levied = async (levy: number, pay = payAll) => {
    const w = await deposit({
      lines: [
        { qty: 10, price: 6, less: 0 },
        { qty: 5, price: 8, less: 0 },
      ],
      taxRate: levy ? "8" : undefined,
    });
    const { id } = await w.p.trackedCategory.create({
      data: { tenantId: w.tenantId, name: "Levy", taxType: "PERCENT_OF_SALE", rate: 0.05 },
    });
    const productId = w.products[1].id;
    await w.p.product.update({ where: { id: productId }, data: { trackedCategoryId: id } });
    const line = {
      trackedCategoryId: id,
      categoryTaxType: "PERCENT_OF_SALE" as const,
      categoryTaxRate: 0.05,
      categoryTaxAmount: levy,
      categoryPriceIncludesTax: false,
    };
    const where = { tenantId: w.tenantId, productId };
    await w.p.orderItem.updateMany({ where, data: line });
    await w.p.invoiceItem.updateMany({ where, data: line });
    const tax = levy ? 8 : 0;
    const total = 100 + tax + levy;
    await w.p.order.updateMany({ ...mine(w), data: { hasRegulated: true, tax, total } });
    await set(w, { taxAmount: tax + levy, total });
    return pay(w);
  };
  const delivered = async (w: World) => {
    const o = await w.order();
    for (const { id, qty, productId } of o.lineItems) {
      await w.p.orderItem.update({ where: { id }, data: { deliveredQty: qty } });
      const data = { tenantId: w.tenantId, orderId: o.id, orderItemId: id, productId };
      await w.p.deliveryMutation.create({
        data: { ...data, type: "DELIVERED", quantityDelivered: qty, note: "OFFICE_MARKED" },
      });
    }
    await w.p.order.update({ where: { id: o.id }, data: { status: "DELIVERED" } });
    return w;
  };
  /** Lines of 100.00 at 8%, delivered: 108.00 issued for A and a draft of 108.00 for each other line. */
  const issuedAndDraft = async (names = ["A", "B"]) => {
    const line = { qty: 5, price: 20, less: 0 };
    const w = await all.world("NO_BILL", { lines: names.map(() => line), taxRate: "8" });
    const o = await w.order();
    for (const name of names) {
      const { id } = o.lineItems.find((l: any) => w.nameOf(l) === name)!;
      const items = [{ orderItemId: id, qty: 5 }];
      await w.run(() => all.h.invoicesService.createPartialFromOrder(o.id, { items }));
      if (name === "A") await set(w, { status: "SENT" });
    }
    return delivered(w);
  };
  /** Every live invoice, oldest first, then the order. */
  const totals = async (w: World) => {
    const live = { tenantId: w.tenantId, status: { not: "VOID" as const } };
    const bills = await w.p.invoice.findMany({ where: live, orderBy: { createdAt: "asc" } });
    const each = bills.map((i: any) => `${i.status} ${Number(i.total)}`);
    return [...each, `order ${Number((await w.order()).total)}`];
  };
  const now = (rate: string) => (w: World) => all.taxNow(w.tenantId, rate);
  const exempt = (w: World) => w.p.customer.updateMany({ ...mine(w), data: { isTaxExempt: true } });

  const note =
    (notes = "x", header = {}) =>
    (w: World) =>
      w.save({ A: { notes } }, header);
  /** The order page's save: a note the invoice's payments refuse is saved alone. */
  const orderPage =
    (body: (id: string) => object = (id) => ({ items: [{ id, notes: "x" }] })) =>
    async (w: World) => {
      const { id, lineItems } = await w.order();
      const line = lineItems.find((l: any) => w.nameOf(l) === "A");
      const dto: any = { ackSentRevert: true, ...body(line!.id) };
      const [notes, user] = [notesOnly(dto), w.users.TENANT_ADMIN];
      return w.run(() =>
        all.h.orders
          .updateOrderItems(id, dto, user, { keepSent: true } as any)
          .catch((refusal: any) => {
            if (!notes) throw refusal;
            return all.h.orders.saveNotesAlone({ orderId: id, sent: notes, user, refusal });
          }),
      );
    };
  const again = (w: World) => w.save();

  /** Nothing moves: not at the save, not at a plain one after it, not when the note is cleared. */
  const keeps = async (w: World, save: (w: World) => Promise<unknown>, total: number) => {
    const was = await see(w);
    expect(was).toMatchObject({ total, order: total, credit: 0 });
    await save(w);
    expect(await see(w)).toEqual(was);
    await again(w);
    expect(await see(w)).toEqual(was);
    await note("")(w);
    expect(await see(w)).toEqual(was);
  };

  describe("a line note on the invoice page", () => {
    it.each<
      [string, () => Promise<World>, (w: World) => Promise<unknown>, number, { preview: true }?]
    >([
      ["1 a paid deposit", async () => payAll(await deposit()), now("10"), 108, { preview: true }],
      ["3 sent, unpaid", sent, now("10"), 216],
      ["4 paid, a lower tax now", paid, now("5"), 216],
      ["5 no tax when sold", () => paid({ lines: TEN.lines }), now("10"), 200],
      ["7 exempt now", paid, exempt, 216, { preview: true }],
      ["8 a levy", () => levied(2), now("10"), 110],
      ["8 a levy, exempt now", () => levied(2), exempt, 110],
      ["9 beside the order's discount", () => sent({ ...TEN, off: 20 }), now("10"), 194.4],
      ["11 a draft", draft, now("10"), 216],
      [
        "a tax that rounds",
        () => paid({ lines: [{ qty: 7, price: 3.33, less: 1.11 }], taxRate: "8.875" }),
        now("10"),
        24.17,
      ],
    ])(
      "%s",
      async (...[, make, change, total, o]) => {
        const w = await make();
        await change(w);
        if (o?.preview)
          expect(await w.preview({ A: { notes: "x" } })).toEqual({ after: total, refuse: null });
        await keeps(w, note(), total);
      },
      T,
    );

    it(
      "6 exempt when sold, its levy at 0.00, not exempt now",
      async () => {
        const w = await levied(0);
        await now("10")(w);
        await keeps(w, note(), 100);
        const { lineItems } = await w.order();
        expect(lineItems.map((l: any) => Number(l.categoryTaxAmount ?? 0))).toEqual([0, 0]);
      },
      T,
    );

    it(
      "2 beside a new reference and due date: both are saved",
      async () => {
        const w = await payAll(await deposit());
        await now("10")(w);
        await keeps(w, note("x", { referenceNumber: "PO 1", dueDate: "2027-02-01" }), 108);
        const i = await w.inv();
        expect([i.referenceNumber, i.dueDate?.toISOString().slice(0, 10)]).toEqual([
          "PO 1",
          "2027-02-01",
        ]);
      },
      T,
    );

    it(
      "12 a price at 10%, then 12%, then a note",
      async () => {
        const w = await sent();
        await now("10")(w);
        await w.save({ A: { unitPrice: 21 } });
        await now("12")(w);
        await keeps(w, note(), 231);
      },
      T,
    );

    it(
      "the order's line at 7.00, the invoice's at 8.00: the levy stays the invoice's too",
      async () => {
        const w = await levied(2);
        const where = { tenantId: w.tenantId, productId: w.products[1].id };
        const data = { unitPrice: 7, subtotal: 35, categoryTaxAmount: 1.75 };
        await w.p.orderItem.updateMany({ where, data });
        const order = { subtotal: 95, tax: 7.6, total: 104.35 };
        await w.p.order.updateMany({ ...mine(w), data: order });
        await note()(w);
        expect(await see(w)).toMatchObject({ total: 110, order: 110, status: "PAID" });
      },
      T,
    );
  });

  describe("13 the invoice's own details, each alone, on a paid deposit", () => {
    it.each([
      ["note", { notes: "hello" }],
      ["reference", { referenceNumber: "PO 1" }],
      ["due date", { dueDate: "2027-02-01" }],
      ["issue date", { issueDate: "2026-12-15" }],
    ])(
      "%s",
      async (_name, header) => {
        const w = await payAll(await deposit());
        await now("10")(w);
        await keeps(w, (x) => x.save({}, header), 108);
      },
      T,
    );
  });

  describe("a note on the order page", () => {
    it.each<[string, () => Promise<World>, number]>([
      [
        "10 delivered, a paid deposit",
        async () => {
          const w = await paid(SIX);
          await set(w, { depositPercent: 50 });
          return w;
        },
        108,
      ],
      ["11 a draft", draft, 216],
      ["a sent deposit, not paid", deposit, 108],
      ["a levy", () => levied(2), 110],
    ])(
      "%s",
      async (_name, make, total) => {
        const w = await make();
        await now("10")(w);
        await keeps(w, orderPage(), total);
      },
      T,
    );

    it(
      "the order's own note, and the same count sent back",
      async () => {
        const w = await sent();
        await now("10")(w);
        await keeps(
          w,
          orderPage(() => ({ items: [], orderNotes: "x" })),
          216,
        );
        await keeps(
          w,
          orderPage((id) => ({ items: [{ id, qty: 10 }] })),
          216,
        );
      },
      T,
    );
  });

  const TWO = { lines: [TEN.lines[0], { qty: 5, price: 10, less: 0 }], taxRate: "8" };
  it(
    "the customer's page, an open order: the same goods keep the tax",
    async () => {
      const w = await all.world("UNDELIVERED", TWO);
      await now("10")(w);
      await keeps(w, (x) => x.list({}, "CUSTOMER"), 270);
    },
    T,
  );
  /** These saves make the lines anew, so a levy is priced again from the line's own rate. */
  it.each([
    ["the customer's page, a levy at a new tax", 2, "CUSTOMER", now("10"), 110],
    ["a staff full list, a levy at a new tax", 2, "TENANT_ADMIN", now("10"), 110],
    ["the customer's page, a levy, exempt now", 2, "CUSTOMER", exempt, 110],
    ["the customer's page, exempt when sold, not now", 0, "CUSTOMER", now("10"), 100],
  ] as const)(
    "%s: a sent deposit, the same goods",
    async (_name, levy, who, change, total) => {
      const w = await levied(levy, async (x) => x);
      await change(w);
      await keeps(w, (x) => x.list({}, who), total);
    },
    T,
  );
  it(
    "guard: the customer leaves a line out, no invoice yet: today's tax",
    async () => {
      const w = await all.world("NO_BILL", TWO);
      await now("10")(w);
      const { id, lineItems } = await w.order();
      const a = lineItems.find((l: any) => w.nameOf(l) === "A")!;
      const items = [{ orderItemId: a.id, productId: a.productId, qty: 10 }];
      const dto: any = { namesLines: true, items };
      const own = { buyerLineIds: true } as any;
      await w.run(() => all.h.orders.updateOrderItems(id, dto, w.users.CUSTOMER, own));
      expect(await totals(w)).toContain("order 220");
    },
    T,
  );

  describe("16 the customer is exempt now, one issued invoice and one draft", () => {
    const GROUP = { invoiceGroupId: "3f0c8f52-6f0e-4c53-9f0e-3a1f6f3f3928" };
    const BOTH = ["SENT 108", "DRAFT 108", "order 216"];
    /** "Update invoice and save" on the draft, asked first, with a note and nothing else. */
    const updateInvoice = async (w: World) => {
      const o = await w.order();
      const { id } = o.lineItems.find((l: any) => w.nameOf(l) === "B")!;
      const where = { tenantId: w.tenantId, items: { some: { orderItemId: id } } };
      const invoiceId = (await w.p.invoice.findFirstOrThrow({ where })).id;
      const save = (invoiceUpdate: object) =>
        w.run(() => {
          const dto: any = { items: [{ id, notes: "x" }], ackSentRevert: true };
          dto.invoiceUpdate = { invoiceId, choices: {}, ...invoiceUpdate };
          return all.h.orders.updateOrderItems(o.id, dto, w.users.TENANT_ADMIN);
        });
      // a dry run answers by throwing, so that nothing is written
      const { result }: any = await save({ dryRun: true }).catch((e: unknown) => e);
      const p = result.invoicePreview;
      expect(result.wouldRefuse).toBeNull();
      await save({
        expectedUpdatedAt: p.updatedAt,
        expectedNewTotal: p.newInvoiceTotal,
        expectedOrderTotal: p.orderTotalAfter,
      });
    };
    it.each<[string, (w: World) => Promise<unknown>]>([
      ["Update invoice and save", updateInvoice],
      ["a note on the order page", orderPage()],
      // that page edits a sale with two invoices only when they are one group
      ["a note on the issued invoice's page", (w) => set(w, GROUP).then(() => note()(w))],
    ])(
      "%s",
      async (_name, save) => {
        const w = await issuedAndDraft();
        expect(await totals(w)).toEqual(BOTH);
        await exempt(w);
        await save(w);
        expect(await totals(w)).toEqual(BOTH);
        await orderPage()(w);
        expect(await totals(w)).toEqual(BOTH);
      },
      T,
    );
    it(
      "Update invoice and save on one of two drafts",
      async () => {
        const w = await issuedAndDraft(["A", "B", "C"]);
        const was = ["SENT 108", "DRAFT 108", "DRAFT 108", "order 324"];
        expect(await totals(w)).toEqual(was);
        await exempt(w);
        for (let i = 0; i < 2; i++) {
          await updateInvoice(w);
          expect(await totals(w)).toEqual(was);
        }
      },
      T,
    );
  });

  describe("15 the customer is exempt now, an issued invoice", () => {
    const part = async () => {
      const w = await sent();
      await w.pay(100);
      await set(w, { status: "PARTIAL" });
      return w;
    };
    it.each<[string, () => Promise<World>, (w: World) => Promise<unknown>, number]>([
      ["the invoice page, sent", sent, note(), 216],
      ["the invoice page, part paid", part, note(), 216],
      ["the order page, sent", sent, orderPage(), 216],
      ["the order page, paid", paid, orderPage(), 216],
      ["the order page, a levy", () => levied(2), orderPage(), 110],
      ["the order page, a sent deposit of an open order", () => deposit(TEN), orderPage(), 216],
      [
        "the customer's page, a sent deposit of an open order",
        () => deposit(TEN),
        (w) => w.list({}, "CUSTOMER"),
        216,
      ],
    ])(
      "%s",
      async (_name, make, save, total) => {
        const w = await make();
        await exempt(w);
        await keeps(w, save, total);
      },
      T,
    );
    it.each([true, false])(
      "the order page, paid, invoice-led %s",
      async (led) => {
        const w = await paid();
        await exempt(w);
        if (!led) all.h.switchOn.delete(w.tenantId);
        const was = await see(w);
        await orderPage()(w);
        expect(await see(w)).toEqual(was);
        await orderPage()(w);
        expect(await see(w)).toEqual(was);
      },
      T,
    );
    it(
      "a paid deposit, delivered in full without a save",
      async () => {
        const w = await payAll(await deposit(TEN));
        await exempt(w);
        await delivered(w);
        const { id } = await w.order();
        // what a driver's delivery does to the invoice
        await w.run(() =>
          w.p.$transaction((tx) => all.h.invoicesService.reconcileDeliveredOrdersInTx(tx, [id])),
        );
        expect(await see(w)).toMatchObject({ total: 216, order: 216, status: "PAID", credit: 0 });
      },
      T,
    );
    it(
      "guard: price 21.00 on the issued invoice takes the tax off",
      async () => {
        const w = await sent();
        await exempt(w);
        expect(await w.preview({ A: { unitPrice: 21 } })).toEqual({ after: 210, refuse: null });
        await w.save({ A: { unitPrice: 21 } });
        expect(await see(w)).toMatchObject({ total: 210, order: 210 });
        await again(w);
        expect(await see(w)).toMatchObject({ total: 210, order: 210 });
      },
      T,
    );
    it(
      "guard: a plain sent invoice of an open order, a note on the order page",
      async () => {
        const w = await draft();
        await set(w, { status: "SENT" });
        await exempt(w);
        await orderPage()(w);
        expect(await totals(w)).toEqual(["SENT 216", "order 216"]);
      },
      T,
    );
    it(
      "guard: no invoice yet, an order note: 200.00",
      async () => {
        const w = await all.world("NO_BILL", TEN);
        await exempt(w);
        for (let i = 0; i < 2; i++) {
          await orderPage(() => ({ items: [], orderNotes: "x" }))(w);
          expect(await totals(w)).toContain("order 200");
        }
      },
      T,
    );
    it(
      "guard: only a draft, delivered, a note on the order page: 200.00",
      async () => {
        const w = await sent();
        await set(w, { status: "DRAFT" });
        await exempt(w);
        for (let i = 0; i < 2; i++) {
          await orderPage()(w);
          expect(await totals(w)).toEqual(["DRAFT 200", "order 200"]);
        }
      },
      T,
    );
  });

  describe("14 guard: a real change uses today's tax", () => {
    it.each<[string, any, any, number]>([
      ["price 21.00", { unitPrice: 21 }, {}, 231],
      ["count 11", { qty: 11 }, {}, 242],
      ["discount 10.00", {}, { discount: 10 }, 209],
      ["shipping 5.00", {}, { shippingFee: 5 }, 225],
    ])(
      "%s",
      async (_name, line, header, total) => {
        const w = await sent();
        await now("10")(w);
        expect(await w.preview({ A: line }, header)).toEqual({ after: total, refuse: null });
        await w.save({ A: line }, header);
        expect(await see(w)).toMatchObject({ total, order: total });
        await again(w);
        expect(await see(w)).toMatchObject({ total, order: total });
      },
      T,
    );
  });

  it.each([
    ["the invoice page", note()],
    ["the order page", orderPage()],
  ])(
    "14 guard: a draft takes the customer's exemption at the next save on %s",
    async (_name, save) => {
      const w = await draft();
      await exempt(w);
      await save(w);
      expect(await see(w)).toMatchObject({ total: 200, order: 200 });
      await again(w);
      expect(await see(w)).toMatchObject({ total: 200, order: 200 });
    },
    T,
  );
});
