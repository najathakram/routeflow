/** W-3852: an order edit leaves the price of a line nobody touched as its invoice has it. Real services, real Postgres. */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));
import { describeDb } from "../common/testing/db-spec";
import { openBalancesByCustomer } from "../customers/open-balances";
import {
  lineDiscountWorlds,
  type Opt,
  type State,
  type World,
} from "../../test/line-discount-worlds";
import { noteOwed } from "./invoice-owed";
import { askEditTotal } from "./order-edit-total";
import { followUntouchedLines } from "./untouched-lines";

const T = 90_000;
const lines = (less = 0) => [
  { qty: 10, price: 20, less },
  { qty: 5, price: 10, less: 0 },
];

describeDb("W-3852: an untouched invoice line keeps its price, real Postgres", () => {
  let all: Awaited<ReturnType<typeof lineDiscountWorlds>>;
  beforeAll(async () => {
    all = await lineDiscountWorlds();
  }, T);
  afterAll(async () => all?.close(), T);

  type Mix = Opt & { less?: number; led?: boolean };
  /** The invoice bills A at 21, its order has it at 20. */
  const apart = async (state: State, { less = 0, led = true, ...o }: Mix = {}) => {
    const w = await all.world(state, { lines: lines(less), ...o });
    const i = await w.inv();
    const row = i.items.find((r: any) => w.nameOf(r) === "A");
    await w.p.invoiceItem.update({
      where: { id: row.id },
      data: { unitPrice: 21, subtotal: 210 - less, priceType: "MANUAL" },
    });
    const goods = 260 - less;
    const taxAmount = o.taxRate ? goods / 10 : 0;
    const data = { subtotal: goods, taxAmount, total: goods + taxAmount };
    await w.p.invoice.update({ where: { id: i.id }, data });
    if (!led) all.h.switchOn.delete(w.tenantId);
    return w;
  };
  /** An edit, then a save that changes nothing: the second one moves nothing either. */
  const twice = async (w: World, save: () => Promise<unknown>, again: () => Promise<unknown>) => {
    await save();
    const first = await w.show();
    await again();
    expect(await w.show()).toEqual(first);
    return first;
  };
  const same = (w: World) => () => w.edit({ B: {} });

  type Edit = [name: string, change: Record<string, any>, a: string, b: string, total: number];
  const A = "A 10x21 less 0 = 210";
  const B = "B 5x10 less 0 = 50";
  const edits: Edit[] = [
    ["the other line's price", { B: { unitPrice: 12 } }, A, "B 5x12 less 0 = 60", 270],
    [
      "the other line's count",
      { B: { qty: 6, correctDelivered: true } },
      A,
      "B 6x10 less 0 = 60",
      270,
    ],
    ["a note on the other line", { B: { notes: "x" } }, A, B, 260],
    ["a note on the line itself", { A: { notes: "x" } }, A, B, 260],
    // the line itself: as before W-3852
    ["its own price", { A: { unitPrice: 25 } }, "A 10x25 less 0 = 250", B, 300],
    ["its own count", { A: { qty: 12, correctDelivered: true } }, "A 12x20 less 0 = 240", B, 290],
  ];
  for (const state of ["SENT", "UNDELIVERED"] as State[])
    for (const led of [true, false])
      it.each(edits)(
        `${state}, invoice leads ${led}, order page: %s`,
        async (_name, change, a, b, total) => {
          const w = await apart(state, { led });
          const o = await w.order();
          const items = o.lineItems.flatMap((l: any) =>
            change[w.nameOf(l)] ? [{ id: l.id, qty: Number(l.qty), ...change[w.nameOf(l)] }] : [],
          );
          const asked = await w.run(() =>
            askEditTotal(all.h.orders, o.id, { items } as any, w.users.TENANT_ADMIN),
          );
          expect(asked.total).toBe(total);
          expect(await twice(w, () => w.edit(change), same(w))).toMatchObject({
            total,
            orderTotal: total,
            invoice: [a, b],
            order: [a, b].map((l) => l.replace(" less 0", "")),
          });
        },
        T,
      );

  it.each(["TENANT_ADMIN", "CUSTOMER"] as const)(
    "a full list from a %s sends the old price or none: A stays at 21",
    async (who) => {
      const w = await apart("UNDELIVERED", { led: false });
      const list = (qty: number) => () => w.list({ B: qty }, who);
      expect(await twice(w, list(6), list(6))).toMatchObject({
        total: 270,
        orderTotal: 270,
        invoice: [A, "B 6x10 less 0 = 60"],
      });
    },
    T,
  );

  it(
    "a full list with a new price for A, or without A, is the person's own change",
    async () => {
      const w = await apart("UNDELIVERED", { led: false });
      await w.list({}, "TENANT_ADMIN", { A: 25 });
      expect(await w.show()).toMatchObject({ total: 300, orderTotal: 300 });
      const gone = await apart("UNDELIVERED", { led: false });
      const o = await gone.order();
      const b = o.lineItems.find((l: any) => gone.nameOf(l) === "B");
      const items = [{ productId: b.productId, qty: 5, unitPrice: 10 }];
      const dto = { items, replaceAll: true, ackSentRevert: true };
      await gone.run(() => all.h.orders.updateOrderItems(o.id, dto, gone.users.TENANT_ADMIN));
      expect(await gone.show()).toMatchObject({ total: 50, orderTotal: 50, invoice: [B] });
    },
    T,
  );

  it(
    "more of A on a line of its own: the line that was there stays at 21",
    async () => {
      const w = await apart("UNDELIVERED", { led: false });
      const o = await w.order();
      const { productId } = o.lineItems.find((l: any) => w.nameOf(l) === "A");
      const items = [{ productId, qty: 10, unitPrice: 20 }];
      await w.run(() =>
        all.h.orders.updateOrderItems(o.id, { items, ackSentRevert: true }, w.users.TENANT_ADMIN),
      );
      const now = await w.show();
      expect(now.invoice).toContain(A);
      expect(now.total).toBe(now.orderTotal);
    },
    T,
  );

  it(
    "a line added and a line taken off leave A at 21",
    async () => {
      const w = await apart("SENT");
      const o = await w.order();
      const b = o.lineItems.find((l: any) => w.nameOf(l) === "B");
      const data = {
        name: "C",
        unit: "ea",
        pricePerUnit: 7,
        currentStock: 9,
        tenantId: w.tenantId,
      };
      const c = await w.p.product.create({ data });
      const save = (items: any[]) => () =>
        w.run(() => all.h.orders.updateOrderItems(o.id, { items }, w.users.TENANT_ADMIN));
      const off = [
        { productId: c.id, qty: 3 },
        { id: b.id, action: "CANCEL", deliveredTo: 0 },
      ];
      await save(off)();
      expect(await w.show()).toMatchObject({ total: 231, orderTotal: 231 });
      expect((await w.show()).invoice).toContain(A);
    },
    T,
  );

  it.each([true, false])(
    "invoice leads %s: A keeps its discount and the order its tax",
    async (led) => {
      const w = await apart("SENT", { led, less: 10, taxRate: "10" });
      expect(await twice(w, () => w.edit({ B: { unitPrice: 12 } }), same(w))).toMatchObject({
        total: 286,
        orderTotal: 286,
        invoice: ["A 10x21 less 10 = 200", "B 5x12 less 0 = 60"],
      });
    },
    T,
  );

  // the order has A at 10 x 20.00 less 10.00 = 190.00, the invoice at 10 x 21.00 less 10.00 = 200.00; B becomes 60.00
  it.each([
    ["SENT", true],
    ["SENT", false],
    ["UNDELIVERED", true],
    ["UNDELIVERED", false],
  ] as [State, boolean][])(
    "%s, invoice leads %s, no tax: A stays at 21 less its 10.00",
    async (state, led) => {
      const w = await apart(state, { led, less: 10 });
      expect(await twice(w, () => w.edit({ B: { unitPrice: 12 } }), same(w))).toMatchObject({
        total: 260,
        orderTotal: 260,
        invoice: ["A 10x21 less 10 = 200", "B 5x12 less 0 = 60"],
      });
    },
    T,
  );

  // list prices 25.00 and 12.00, this customer's tier 20.00 and 10.00: 10 x 21.00 and 6 x 10.00
  it.each(["order page", "customer's own list"])(
    "a customer with tier prices, %s: A takes neither its tier's 20 nor the list's 25",
    async (door) => {
      const priced = [
        { qty: 10, price: 20, less: 0, product: { pricePerUnit: 25, priceTier2: 20 } },
        { qty: 5, price: 10, less: 0, product: { pricePerUnit: 12, priceTier2: 10 } },
      ];
      const w = await apart("UNDELIVERED", { led: false, lines: priced });
      await w.p.customer.update({ where: { id: w.customer.id }, data: { pricingTier: 2 } });
      const save = () =>
        door === "order page" ? w.edit({ B: { qty: 6 } }) : w.list({ B: 6 }, "CUSTOMER");
      expect(await twice(w, save, save)).toMatchObject({
        total: 270,
        orderTotal: 270,
        invoice: [A, "B 6x10 less 0 = 60"],
      });
    },
    T,
  );

  it.each(["SENT", "UNDELIVERED"] as State[])(
    "%s, the only invoice is void: the order keeps its own 20, 200.00 and 60.00",
    async (state) => {
      const w = await apart(state, { led: false });
      const { id } = await w.inv();
      await w.voidAt(0);
      for (const change of [{ B: { unitPrice: 12 } }, { B: {} }]) {
        await w.edit(change);
        const o = await w.order();
        const a = o.lineItems.find((l: any) => w.nameOf(l) === "A");
        expect([a.unitPrice, a.subtotal, o.total].map(Number)).toEqual([20, 200, 260]);
      }
      const gone = await w.p.invoice.findUniqueOrThrow({ where: { id } });
      expect([gone.status, Number(gone.total)]).toEqual(["VOID", 260]);
    },
    T,
  );

  it(
    "a void invoice beside the live one doesn't count: A stays at 21",
    async () => {
      const w = await apart("UNDELIVERED", { led: false });
      const { tenantId, customerId, orderId, items } = await w.inv();
      const { orderItemId, productId } = items.find((r: any) => w.nameOf(r) === "A");
      const row = { tenantId, orderItemId, productId, description: "A", qty: 10 };
      await w.p.invoice.create({
        data: {
          ...{ tenantId, customerId, orderId, status: "VOID" },
          ...{ invoiceNumber: `VOID-${w.tenantId}`, subtotal: 220, total: 220 },
          items: { create: [{ ...row, unitPrice: 22, subtotal: 220 }] },
        },
      });
      expect(await twice(w, () => w.edit({ B: { unitPrice: 12 } }), same(w))).toMatchObject({
        total: 270,
        orderTotal: 270,
      });
    },
    T,
  );

  it(
    "the last save left the invoice behind: the order's 20 is the newer price, 200.00 and 50.00",
    async () => {
      const w = await apart("SENT");
      const { id: orderId, tenantId } = await w.order();
      await w.p.$transaction((tx: any) => noteOwed(tx, { orderId, tenantId }, { kept: true }));
      expect(await twice(w, () => w.edit({ B: { notes: "x" } }), same(w))).toMatchObject({
        total: 250,
        orderTotal: 250,
      });
    },
    T,
  );

  it(
    "all of A billed on two live invoices at 21 and 22: neither is taken",
    async () => {
      const w = await apart("UNDELIVERED");
      const { tenantId, customerId, orderId, items } = await w.inv();
      const { orderItemId, productId } = items.find((r: any) => w.nameOf(r) === "A");
      const row = { tenantId, orderItemId, productId, description: "A", qty: 10 };
      const create = [{ ...row, unitPrice: 22, subtotal: 220 }];
      const bill = { tenantId, customerId, orderId, invoiceNumber: `TWO-${w.tenantId}` };
      await w.p.invoice.create({ data: { ...bill, subtotal: 220, total: 220, items: { create } } });
      const held = (await w.order()).lineItems;
      const sent = { entries: [], replaces: false, draftsOnly: false };
      const rose = await w.p.$transaction((tx: any) =>
        followUntouchedLines(tx, orderId, held, sent),
      );
      const a = (await w.order()).lineItems.find((l: any) => w.nameOf(l) === "A");
      expect([rose, Number(a.unitPrice), Number(a.subtotal)]).toEqual([0, 20, 200]);
    },
    T,
  );

  // before W-3852 the first save was refused (409 ORDER_EDIT_BELOW_CREDIT): A would have gone down to 20 under its memo
  it.each([
    [true, { notes: "x" }, 260],
    [false, { notes: "x" }, 260],
    [true, { unitPrice: 12 }, 270],
  ] as [boolean, Record<string, any>, number][])(
    "invoice leads %s, a credit memo of 5.00 on A, then B gets %j: saved; A itself below the credit is refused, as before",
    async (led, change, total) => {
      const w = await apart("SENT", { led });
      const { id: invoiceId, tenantId, customerId, items } = await w.inv();
      const { id: invoiceItemId } = items.find((r: any) => w.nameOf(r) === "A");
      const cited = { tenantId, invoiceItemId, qty: 1, amount: 5 };
      const memo = { tenantId, customerId, invoiceId, creditNoteNumber: `CN-${tenantId}` };
      await w.p.creditNote.create({
        data: { ...memo, amount: 5, status: "ISSUED", items: { create: [cited] } },
      });
      /** The bill and the order, the memo, and what the customers list says is owed. */
      const figures = async () => {
        const open = await w.run(() =>
          openBalancesByCustomer(all.h.prisma, [customerId], new Date()),
        );
        const memos = await w.p.creditNote.findMany({
          where: { tenantId },
          include: { items: true },
        });
        return { ...(await w.show()), memos, owed: open.get(customerId) };
      };
      const { memos } = await figures();
      await w.edit({ B: change });
      const saved = await figures();
      expect(saved).toMatchObject({ total, orderTotal: total, owed: total, memos });
      expect(saved.invoice).toContain(A);
      expect(saved.order).toContain("A 10x21 = 210");
      await same(w)();
      expect(await figures()).toEqual(saved);
      // 10 x 0.40 = 4.00 is less than the 5.00 credited
      await expect(w.edit({ A: { unitPrice: 0.4 } })).rejects.toMatchObject({
        status: 409,
        response: {
          code: "ORDER_EDIT_BELOW_CREDIT",
          message:
            "This change lowers an invoice line that a credit memo or return already covers.",
          invoiceId,
          uncited: false,
        },
      });
      expect(await figures()).toEqual(saved);
    },
    T,
  );

  // Adjust prices takes its new price to the order (W-3195); the next order save leaves both there: 220.00 and 60.00
  it.each(["SENT", "UNDELIVERED"] as State[])(
    "%s, A adjusted from 21 to 22 on the invoice, then the order saved: 22 on both",
    async (state) => {
      const w = await apart(state, { led: false });
      await w.adjust(22);
      expect(await twice(w, () => w.edit({ B: { unitPrice: 12 } }), same(w))).toMatchObject({
        total: 280,
        orderTotal: 280,
        invoice: ["A 10x22 less 0 = 220", "B 5x12 less 0 = 60"],
      });
    },
    T,
  );

  // Known limit, as before W-3852: a line billed in parts has no one price to take. Step two of W-3852, after #6329.
  it.each([
    ["6 of 10 billed", true, [[6, 5]], ["A 6x20 less 0 = 120"]],
    ["6 of 10 billed, the draft grows", false, [[6, 5]], ["A 10x20 less 0 = 200"]],
    [
      "billed on two invoices",
      false,
      [
        [6, 0],
        [4, 5],
      ],
      ["A 6x20 less 0 = 120", "A 4x20 less 0 = 80"],
    ],
  ] as [string, boolean, number[][], string[]][])(
    "STEP TWO, not cured here: A %s (invoice leads %s) still goes from 21 to the order's 20",
    async (_name, led, bills, want) => {
      const w = await all.world("NO_BILL", { lines: lines() });
      const o = await w.order();
      const idOf = (name: string) => o.lineItems.find((l: any) => w.nameOf(l) === name).id;
      for (const [a, b] of bills) {
        const items = [
          { orderItemId: idOf("A"), qty: a },
          { orderItemId: idOf("B"), qty: b },
        ].filter((i) => i.qty);
        await w.run(() => all.h.invoicesService.createPartialFromOrder(o.id, { items }));
      }
      const at21 = { unitPrice: 21, priceType: "MANUAL" };
      for (const r of await w.p.invoiceItem.findMany({ where: { orderItemId: idOf("A") } })) {
        const gap = Number(r.qty);
        const data = { ...at21, subtotal: gap * 21 };
        await w.p.invoiceItem.update({ where: { id: r.id }, data });
        const more = { subtotal: { increment: gap }, total: { increment: gap } };
        await w.p.invoice.update({ where: { id: r.invoiceId }, data: more });
      }
      if (!led) all.h.switchOn.delete(w.tenantId);
      await w.edit({ B: { unitPrice: 12 } });
      expect(await w.bills()).toEqual(want);
      expect(Number((await w.order()).total)).toBe(260);
    },
    T,
  );

  it(
    "a paid invoice: a note no longer takes money off it",
    async () => {
      const w = await apart("SENT", { led: false });
      await w.pay(260);
      await w.p.invoice.update({ where: { id: (await w.inv()).id }, data: { status: "PAID" } });
      const first = await twice(w, () => w.edit({ B: { notes: "x" } }), same(w));
      expect(first).toMatchObject({ total: 260, orderTotal: 260, paid: 260, credit: 0 });
    },
    T,
  );

  it(
    "over the credit limit: a save that raises nothing isn't refused, a raise is",
    async () => {
      const w = await apart("UNDELIVERED", { led: false, taxRate: "10" });
      const { customerId } = await w.order();
      await w.p.customer.update({ where: { id: customerId }, data: { creditLimit: 100 } });
      await w.edit({ B: { notes: "x" } });
      expect(await w.show()).toMatchObject({ total: 286, orderTotal: 286 });
      const other = await apart("UNDELIVERED", { led: false, taxRate: "10" });
      const { customerId: id } = await other.order();
      await other.p.customer.update({ where: { id }, data: { creditLimit: 100 } });
      await expect(other.edit({ B: { unitPrice: 11 } })).rejects.toMatchObject({ status: 409 });
    },
    T,
  );

  // all of A on one invoice, B on none, the switch off: 200.00 of the order's 250.00
  const partly = async (
    order: string,
    status: string,
    { done = true, at = 20, sold = lines() } = {},
  ) => {
    const w = await all.world("NO_BILL", { lines: sold });
    all.h.switchOn.delete(w.tenantId);
    const { id: orderId } = await w.order();
    await w.part(10);
    const { id } = await w.inv();
    const figures = { subtotal: 10 * at, total: 10 * at };
    await w.p.invoiceItem.updateMany({
      where: { invoiceId: id },
      data: { unitPrice: at, subtotal: 10 * at, priceType: "MANUAL" },
    });
    await w.p.invoice.update({ where: { id }, data: { ...figures, status } });
    for (const l of done ? (await w.order()).lineItems : [])
      await w.p.orderItem.update({
        where: { id: l.id },
        data: { deliveredQty: l.qty, status: "DELIVERED" },
      });
    await w.p.order.update({ where: { id: orderId }, data: { status: order } });
    return w;
  };
  it.each([
    ["DELIVERED", true],
    ["CONFIRMED", true], // reopened
    ["OUT_FOR_DELIVERY", false],
  ])(
    "%s (delivered lines %s), billed in part, the switch off: the sent invoice stays and so does the order's newer price",
    async (order, done) => {
      const w = await partly(order, "SENT", { done });
      await w.edit({ A: { unitPrice: 25 } });
      const typed = { total: 200, orderTotal: 300, invoice: ["A 10x20 less 0 = 200"] };
      expect(await twice(w, () => w.edit({ B: { notes: "x" } }), same(w))).toMatchObject(typed);
    },
    T,
  );

  it(
    "reopened, billed in part on a sent invoice, the switch off: 45.00 typed makes the order 500.00, and the next save leaves it there, not at 550.00",
    async () => {
      const sold = [
        { qty: 10, price: 50, less: 0 },
        { qty: 5, price: 10, less: 0 },
      ];
      const w = await partly("CONFIRMED", "SENT", { at: 50, sold });
      expect(await w.show()).toMatchObject({ total: 500, orderTotal: 550 });
      await w.edit({ A: { unitPrice: 45 } });
      const typed = await w.show();
      expect(typed).toMatchObject({
        total: 500,
        orderTotal: 500,
        invoice: ["A 10x50 less 0 = 500"],
      });
      expect(typed.order).toContain("A 10x45 = 450");
      for (const again of [{ B: { notes: "x" } }, { B: {} }]) {
        await w.edit(again);
        expect(await w.show()).toEqual(typed);
      }
    },
    T,
  );

  it.each([
    ["DELIVERED", "DRAFT", true, 210, 260],
    ["CONFIRMED", "DRAFT", true, 210, 260],
    ["OUT_FOR_DELIVERY", "DRAFT", false, 210, 260],
    ["CONFIRMED", "SENT", false, 260, 260], // nothing delivered: the save bills the whole order again
  ])(
    "%s, a %s bill of A alone at 21 (delivered lines %s), the switch off: A stays at 21",
    async (order, status, done, total, orderTotal) => {
      const w = await partly(order, status, { done, at: 21 });
      const now = await twice(w, () => w.edit({ B: { notes: "x" } }), same(w));
      expect(now).toMatchObject({ total, orderTotal });
      expect(now.invoice).toContain(A);
    },
    T,
  );
});
