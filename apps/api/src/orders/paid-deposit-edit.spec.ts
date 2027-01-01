jest.mock("../notifications/notifications.service", () => ({ NotificationsService: jest.fn() }));
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoices/invoice-led";
import type { UserRole } from "@prisma/client";
import { groupPayableInvoicesByOrder } from "../routes/run-invoice-balance";
import { askEditTotal } from "./order-edit-total";
import { OrdersController } from "./orders.controller";
import { MemoryPrisma } from "./testing/memory-prisma";
import { answerOf, saleWorlds, type WorldOptions } from "./testing/sale-world";

/**
 * W-3671: an undelivered order's deposit invoice that is fully PAID follows the office's item edit while the new total covers
 * the money paid. The real services save over an in-memory store; each row says what the order and the invoice hold after.
 */
let tenant: string | null = null;
const prisma: any = new MemoryPrisma(() => tenant);
const run = async <T>(tenantId: string, fn: () => Promise<T>): Promise<T> => {
  const was = tenant;
  tenant = tenantId;
  try {
    return await fn();
  } finally {
    tenant = was;
  }
};
const { world, orders, invoicesService, setTaxRate } = saleWorlds(
  prisma,
  run,
  INVOICE_EDIT_MOVES_STOCK_KEY,
);
const route: OrdersController = Object.assign(Object.create(OrdersController.prototype), {
  ordersService: orders,
});

const REFUSED = "400 ORDER_EDIT_INVOICE_HAS_PAYMENTS";
const HALF: WorldOptions = { deposit: true, payments: [{ amount: 50 }] };
const FULL: WorldOptions = { deposit: true, payments: [{ amount: 100 }] };
type World = Awaited<ReturnType<typeof world>>;
const line = (w: World, change: object) => [{ id: w.line.id, action: "UPDATE", ...change }];
const at = (w: World, unitPrice: number, qty = 10) => line(w, { qty, unitPrice });

/** One save: its answer and the money after it, through the route unless a caller's `opts` are given. A refusal must leave every row as it was. */
async function saved(
  w: World,
  items: any[],
  more = {},
  who: UserRole = "TENANT_ADMIN",
  opts?: object,
) {
  const before = await w.rows();
  const { said, body } = await answerOf(
    run(w.tenantId, () =>
      opts
        ? orders.updateOrderItems(w.order.id, { items, ...more }, w.as(who), opts)
        : route.updateOrderItems(w.order.id, { items, ...more } as never, w.as(who) as never),
    ),
  );
  if (said !== "saved") {
    expect(await w.rows()).toEqual(before);
    if (said === REFUSED && w.invoice.status !== "WRITTEN_OFF")
      expect(body.message).toBe(
        `Invoice ${w.invoice.invoiceNumber} has payments recorded, so this order's items can't change here. ` +
          "Remove its payments first, or put the extra items on a new order.",
      );
  }
  return `${said}: ${await w.facts()}`;
}

describe("W-3671: a paid deposit invoice follows its undelivered order", () => {
  it.each<[UserRole, boolean]>([
    ["TENANT_ADMIN", false],
    ["OPERATOR", false],
    ["TENANT_ADMIN", true], // the invoice-first switch on
  ])("deposit 50.00, down to 50.00, up to 80.00, then a note (%s, switch %s)", async (who, led) => {
    const w = await world({ ...HALF, led });
    const paid = (await w.rows()).invoicePayment;
    expect(await saved(w, at(w, 5), {}, who)).toBe(
      "saved: order 50.00 | PAID 50.00 paid 50.00 owes 0.00",
    );
    // a note on the paid order, in the shape that also names the quantity, then one that doesn't
    expect(await saved(w, line(w, { qty: 10, notes: "Back door" }), {}, who)).toBe(
      "saved: order 50.00 | PAID 50.00 paid 50.00 owes 0.00",
    );
    expect(await saved(w, at(w, 8), {}, who)).toBe(
      "saved: order 80.00 | PARTIAL 80.00 paid 50.00 owes 30.00",
    );
    expect(await saved(w, line(w, { notes: "Ring twice" }), {}, who)).toBe(
      "saved: order 80.00 | PARTIAL 80.00 paid 50.00 owes 30.00",
    );
    const after = await w.rows();
    expect(after.orderItem[0].notes).toBe("Ring twice");
    expect(after.invoicePayment).toEqual(paid); // no money moved
    expect(after.advancePayment).toEqual([]);
    expect(after.invoiceItem.map((i) => [Number(i.qty), Number(i.unitPrice)])).toEqual([[10, 8]]);
  });

  it("a note and a new count in one save, from the order page", async () => {
    const w = await world(FULL);
    expect(await saved(w, line(w, { qty: 11, notes: "Back door" }))).toBe(
      "saved: order 110.00 | PARTIAL 110.00 paid 100.00 owes 10.00",
    );
    expect((await w.rows()).orderItem[0].notes).toBe("Back door");
  });

  it("an invoice that stops being paid in full loses its paid date", async () => {
    const w = await world(FULL);
    await w.p.invoice.update({ where: { id: w.invoice.id }, data: { paidAt: new Date() } });
    await saved(w, at(w, 10));
    expect((await w.rows()).invoice[0].paidAt).toBeInstanceOf(Date);
    await saved(w, at(w, 11));
    expect((await w.rows()).invoice[0].paidAt).toBeNull();
  });

  it.each<[string, (w: World) => any[], object, string]>([
    ["a note", (w) => line(w, { notes: "Back door" }), {}, "saved"],
    ["a note beside the same count", (w) => line(w, { qty: 10, notes: "Back door" }), {}, "saved"],
    [
      "a note beside the same count and price",
      (w) => at(w, 10, 10).map((e) => ({ ...e, notes: "x" })),
      {},
      "saved",
    ],
    ["an order note alone", () => [], { orderNotes: "Call first" }, "saved"],
    ["a price reason alone", (w) => line(w, { overrideReason: "Regular" }), {}, REFUSED],
    [
      "the same credit list",
      () => [],
      { appliedCreditNotes: [{ creditNoteId: "cn1", amount: 50 }] },
      REFUSED,
    ],
    ["the same count and price, no note", (w) => at(w, 10), {}, REFUSED],
    [
      "the full list without line ids",
      (w) => [{ productId: w.product.id, qty: 10, unitPrice: 10 }],
      { replaceAll: true },
      REFUSED,
    ],
    ["the same count and delivery fee", (w) => line(w, { qty: 10 }), { shippingFee: 0 }, REFUSED],
  ])(
    "the tax went from 8%% to 10%%: %s leaves a paid invoice alone",
    async (_name, items, more, said) => {
      const w = await world({ deposit: true, taxRate: 8, payments: [{ amount: 108 }] });
      await w.p.invoice.update({ where: { id: w.invoice.id }, data: { paidAt: new Date() } });
      setTaxRate(w.tenantId, 10);
      const { invoice, invoiceItem, invoicePayment } = await w.rows();
      expect(await saved(w, items(w), more)).toBe(
        `${said}: order 108.00 | PAID 108.00 paid 108.00 owes 0.00`,
      );
      expect(await w.rows()).toMatchObject({ invoice, invoiceItem, invoicePayment });
    },
  );

  it("the tax went from 8% to 10%: a changed line, or fee, is billed at today's tax", async () => {
    const taxed: WorldOptions = { deposit: true, taxRate: 8, payments: [{ amount: 108 }] };
    const goods = await world(taxed);
    setTaxRate(goods.tenantId, 10);
    expect(await saved(goods, line(goods, { qty: 11, notes: "x" }))).toBe(
      "saved: order 121.00 | PARTIAL 121.00 paid 108.00 owes 13.00",
    );
    const fee = await world(taxed);
    setTaxRate(fee.tenantId, 10);
    expect(await saved(fee, line(fee, { qty: 10 }), { shippingFee: 5 })).toBe(
      "saved: order 115.00 | PARTIAL 115.00 paid 108.00 owes 7.00",
    );
  });

  it.each<[string, WorldOptions, (w: World) => any[], string]>([
    [
      "down to 40.00 from a paid 50.00",
      HALF,
      (w) => at(w, 4),
      `${REFUSED}: order 50.00 | PAID 50.00 paid 50.00 owes 0.00`,
    ],
    [
      "up by quantity",
      HALF,
      (w) => at(w, 5, 16),
      "saved: order 80.00 | PARTIAL 80.00 paid 50.00 owes 30.00",
    ],
    [
      "up by a new line",
      HALF,
      (w) => [{ productId: w.product.id, qty: 3, unitPrice: 10 }],
      "saved: order 80.00 | PARTIAL 80.00 paid 50.00 owes 30.00",
    ],
  ])("%s", async (_name, o, items, expected) => {
    const w = await world(o);
    await saved(w, at(w, 5));
    expect(await saved(w, items(w))).toBe(expected);
  });

  it.each<[string, WorldOptions, number, string]>([
    [
      "deposit 100.00 paid, down to 80.00",
      FULL,
      8,
      `${REFUSED}: order 100.00 | PAID 100.00 paid 100.00 owes 0.00`,
    ],
    [
      "0.10 under the money paid",
      FULL,
      9.99,
      `${REFUSED}: order 100.00 | PAID 100.00 paid 100.00 owes 0.00`,
    ],
    [
      "the same, switch on",
      { ...FULL, led: true },
      8,
      `${REFUSED}: order 100.00 | PAID 100.00 paid 100.00 owes 0.00`,
    ],
    [
      "tax and a delivery fee on the invoice, up",
      { deposit: true, taxRate: 10, shippingFee: 5, payments: [{ amount: 115 }] },
      12,
      "saved: order 137.00 | PARTIAL 137.00 paid 115.00 owes 22.00",
    ],
    [
      "a part paid deposit, down below its money (as before)",
      HALF,
      4,
      "saved: order 40.00 | SENT 40.00 paid 50.00 owes -10.00",
    ],
    [
      "a second invoice on the order",
      { ...FULL, secondInvoice: true },
      11,
      `${REFUSED}: order 100.00 | PAID 100.00 paid 100.00 owes 0.00 | SENT 5.00 paid 0.00 owes 5.00`,
    ],
    [
      "a delivery batch's invoice stays as it is",
      { ...FULL, batch: true },
      11,
      "saved: order 110.00 | PAID 100.00 paid 100.00 owes 0.00",
    ],
    [
      "a delivery batch's invoice, down",
      { ...FULL, batch: true },
      8,
      "saved: order 80.00 | PAID 100.00 paid 100.00 owes 0.00",
    ],
    [
      "delivered, up",
      { ...FULL, delivered: true },
      11,
      "saved: order 110.00 | PARTIAL 110.00 paid 100.00 owes 10.00",
    ],
    [
      "written off",
      { deposit: true, invoiceStatus: "WRITTEN_OFF" },
      11,
      `${REFUSED}: order 100.00 | WRITTEN_OFF 100.00 paid 0.00 owes 100.00`,
    ],
    [
      "void",
      { deposit: true, invoiceStatus: "VOID" },
      11,
      "saved: order 110.00 | VOID 100.00 paid 0.00 owes 100.00",
    ],
    [
      "paid, not a deposit invoice",
      { payments: [{ amount: 100 }] },
      11,
      `${REFUSED}: order 100.00 | PAID 100.00 paid 100.00 owes 0.00`,
    ],
  ])("%s", async (_name, o, price, expected) => {
    const w = await world(o);
    expect(await saved(w, at(w, price))).toBe(expected);
  });

  it("a line that keeps its discount (#6174): up and down as before", async () => {
    const w = await world({ deposit: true, less: 20, payments: [{ amount: 80 }] });
    expect(await saved(w, at(w, 11))).toBe(
      "saved: order 90.00 | PARTIAL 90.00 paid 80.00 owes 10.00",
    );
    const down = await world({ deposit: true, less: 20, payments: [{ amount: 80 }] });
    expect(await saved(down, at(down, 9))).toBe(
      "saved: order 70.00 | SENT 70.00 paid 80.00 owes -10.00",
    );
  });

  it("an uncleared check on the paid invoice counts as money the new total must cover", async () => {
    const w = await world(HALF);
    await w.pay({ amount: 30, method: "CHECK", status: "PENDING" });
    await saved(w, at(w, 5));
    expect(await saved(w, at(w, 7))).toBe(
      `${REFUSED}: order 50.00 | PAID 50.00 paid 50.00 owes 0.00`,
    );
    expect(await saved(w, at(w, 8))).toBe(
      "saved: order 80.00 | PARTIAL 80.00 paid 50.00 owes 30.00",
    );
  });

  it("the page's question for the new total answers as the save does, and saves nothing", async () => {
    const w = await world(FULL);
    const before = await w.rows();
    const ask = (price: number) =>
      run(w.tenantId, () =>
        askEditTotal(orders, w.order.id, { items: at(w, price) } as never, w.as("OPERATOR")),
      );
    expect(await ask(11)).toMatchObject({ total: 110 });
    await expect(ask(8)).rejects.toMatchObject({
      response: { code: "ORDER_EDIT_INVOICE_HAS_PAYMENTS" },
    });
    expect(await w.rows()).toEqual(before);
  });
});

describe("W-3671: every other road refuses, or leaves, a paid deposit as before", () => {
  const STAYS = `${REFUSED}: order 100.00 | PAID 100.00 paid 100.00 owes 0.00`;

  it("a buyer's, a driver's, a merge's and a correction's save", async () => {
    const buyer = await world(FULL);
    const goods = [{ productId: buyer.product.id, qty: 11 }];
    expect(await saved(buyer, goods, {}, "CUSTOMER", { buyerLineIds: true })).toBe(STAYS);
    const driver = await world({ ...FULL, onRun: true });
    expect(await saved(driver, line(driver, { qty: 11 }), {}, "DRIVER")).toBe(STAYS);
    const merge = await world(FULL);
    for (const opts of [{ isCreateMerge: true }, { idempotency: { key: "k", responseHash: "h" } }])
      expect(await saved(merge, at(merge, 11), {}, "TENANT_ADMIN", opts)).toBe(STAYS);
  });

  it("a save that also updates the invoice", async () => {
    const w = await world(FULL);
    expect(await saved(w, at(w, 11), { invoiceUpdate: { invoiceId: w.invoice.id } })).toBe(STAYS);
  });

  it.each<[string, WorldOptions, string]>([
    ["paid", FULL, "409 ORDER_EDIT_INVOICE_HAS_PAYMENTS"],
    ["part paid", HALF, "saved"],
  ])("a driver adding at the stop: %s", async (_name, o, expected) => {
    const w = await world({ ...o, onRun: true });
    const request = await w.p.changeRequest.create({
      data: {
        ...{ tenantId: w.tenantId, orderId: w.order.id, orderItemId: w.line.id },
        ...{
          productId: w.product.id,
          type: "CHANGE_QTY",
          status: "PENDING",
          payload: { newQty: 12 },
        },
      },
    });
    const before = await w.rows();
    const { said } = await answerOf(
      run(w.tenantId, () => orders.approveChangeRequestAtStop(request.id, w.as("DRIVER"))),
    );
    expect(said).toBe(expected);
    if (said !== "saved") expect(await w.rows()).toEqual(before);
    else expect(await w.facts()).toBe("order 120.00 | PARTIAL 120.00 paid 50.00 owes 70.00");
  });

  it("the customer's next order does not merge into it", async () => {
    const paid = await world(FULL);
    const open = await world({ deposit: true });
    const target = (w: World) =>
      run(w.tenantId, () => orders.findActiveOrder(w.customer.id, { forMerge: true }));
    expect(await target(paid)).toBeNull();
    expect(await target(open)).toMatchObject({ id: open.order.id });
  });

  /** What the other callers of the pre-delivery rebuild pass. The order is out of step, so a rebuild would show. */
  it.each<[string, object]>([
    ["marked delivered or shipped", { shortDraftIsPartial: true, owed: true, finish: {} }],
    ["merge fold", { owed: true }],
    ["pickup", { shortDraftIsPartial: false }],
    ["the invoice page", { actor: "u1" }],
    ["un-void", {}],
  ])("%s writes nothing on a paid deposit, and restates a part paid one", async (_name, opts) => {
    for (const [o, expected] of [
      [FULL, "order 110.00 | PAID 100.00 paid 100.00 owes 0.00"],
      [HALF, "order 110.00 | PARTIAL 110.00 paid 50.00 owes 60.00"],
    ] as const) {
      const w = await world(o);
      await w.p.orderItem.update({
        where: { id: w.line.id },
        data: { unitPrice: 11, subtotal: 110 },
      });
      await w.p.order.update({ where: { id: w.order.id }, data: { subtotal: 110, total: 110 } });
      const before = await w.rows();
      await run(w.tenantId, () =>
        invoicesService.reconcileOrderDraftInvoice(w.order.id, { basis: "order", ...opts }),
      );
      expect(await w.facts()).toBe(expected);
      if (o === FULL) expect(await w.rows()).toEqual(before);
    }
  });

  it("confirming the order writes nothing on its invoice", async () => {
    const w = await world(FULL);
    const { order: _o, orderRevision: _r, auditLog: _a, ...before } = await w.rows();
    await run(w.tenantId, () =>
      orders.changeStatus(w.order.id, { status: "CONFIRMED" }, w.as("OPERATOR")),
    );
    const now = await w.rows();
    expect(now.order[0].status).toBe("CONFIRMED");
    expect(now).toMatchObject(before);
  });

  it("the driver app's balance: nothing to collect on a paid deposit, 50.00 on a part paid one", () => {
    const row = (status: string, paid: number) =>
      groupPayableInvoicesByOrder([
        {
          ...{ id: "i1", orderId: "o1", status, total: 100, depositPercent: 50 },
          ...{ deliveryBatchId: null, payments: [{ amount: paid, status: "PAID" }] },
        },
      ]).o1;
    expect(row("PAID", 100)).toEqual([]);
    expect(row("PARTIAL", 50)).toEqual([
      { id: "i1", status: "PARTIAL", total: 100, balanceDue: 50, isDepositMirror: true },
    ]);
  });
});
