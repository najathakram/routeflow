/**
 * W-2900, W-2901, W-2874: goods refused or left behind on a visit stay on the order. The invoice -> order sync goes by the
 * delivered count on record, never by the order's status: a driver's ordinary short visit makes the order DELIVERED.
 * The stock settle is proven on Postgres (backsync-stock-parity.db.spec.ts).
 */
jest.mock("./backsync-stock-settle", () => ({ settleBackSyncStock: jest.fn() }));
jest.mock("../orders/order-composition", () => ({ syncOrderLineCompositions: jest.fn() }));
jest.mock("../orders/order-revisions", () => ({ appendInvoiceSyncRevisionInTx: jest.fn() }));

import { Logger } from "@nestjs/common";
import { createMockPrisma } from "../testing/prisma-mock";
import { recomputeOrderFromInvoices } from "./order-backsync";

type Row = Record<string, any>;
const PRICES: Record<string, number> = { A: 5, B: 4, C: 3 };
const ORDERED: Record<string, number> = { A: 10, B: 5, C: 2 };
const SHORT = { A: 6, B: 5, C: 2 };
const NONE = { A: 0, B: 0, C: 0 };
const CHARGE = { id: "charge", productId: null, orderItemId: null, qty: 1, unitPrice: 7 };

interface Visit {
  status: string;
  /** Pieces that came per line; a line left out has no delivery on record. */
  came?: Partial<Record<string, number>>;
  led?: boolean;
  invoice?: string;
  /** Marks kept beside the deliveries: a count raised on the invoice after delivery (`qty` = the count before). */
  marks?: Row[];
  lines?: Record<string, Row>;
}

/** An order of 76.00 whose one invoice bills `billed`, each at its order price unless `at` names another. */
function sale({
  status,
  came = {},
  led = false,
  invoice = "DRAFT",
  marks = [],
  lines = {},
}: Visit) {
  const db = createMockPrisma();
  const rows: Row[] = Object.entries(ORDERED).map(([id, qty]) => ({
    ...{ id, productId: `p-${id}`, status: "PENDING", qty, unitPrice: PRICES[id] },
    ...{ subtotal: qty * PRICES[id], invoicedQty: came[id] ?? qty, boxes: null, pieces: null },
    ...{ unitsPerBox: null, categoryTaxAmount: 0, promoFreeUnits: null, ...lines[id] },
  }));
  const subtotal = rows.reduce((t, r) => t + r.subtotal, 0);
  const order: Row = { id: "o1", customerId: "c1", status, subtotal, tax: 0, total: subtotal };
  Object.assign(order, { shippingFee: 0, discountAmount: 0 });
  const inv: Row = { id: "i1", status: invoice, shippingFee: 0, discount: 0, taxAmount: 0 };

  db.order.findUnique.mockImplementation(async () =>
    structuredClone({ ...order, lineItems: rows }),
  );
  db.order.update.mockImplementation(async ({ data }: Row) => Object.assign(order, data));
  db.orderItem.findMany.mockImplementation(async () => structuredClone(rows));
  db.orderItem.update.mockImplementation(async ({ where, data }: Row) =>
    Object.assign(
      rows.find((r) => r.id === where.id)!,
      data,
    ),
  );
  db.invoice.findUnique.mockResolvedValue({ orderId: "o1" });
  db.invoice.findMany.mockImplementation(async () => structuredClone([inv]));
  db.invoiceItem.updateMany.mockResolvedValue({ count: 1 });
  db.customer.findUnique.mockResolvedValue({ isTaxExempt: false });
  db.deliveryMutation.findMany.mockResolvedValue([
    ...Object.entries(came).map(([orderItemId, n]) => ({
      ...{ orderItemId, type: n ? "DELIVERED" : "REFUSED", quantityDelivered: n, note: null },
    })),
    ...marks,
  ]);

  const host: any = { prisma: db, logger: new Logger("w2900") };
  if (led) host.featureConfig = { getEffectiveMode: async () => "on" };
  return {
    db,
    /** The invoice is saved with these rows, and the order is brought in step. */
    async bill(billed: Partial<Record<string, number>>, at: Row = {}, more: Row[] = []) {
      const goods = Object.entries(billed).map(([id, qty]) => {
        const unitPrice = at[id] ?? PRICES[id];
        return { id: `ii-${id}`, productId: `p-${id}`, orderItemId: id, qty, unitPrice };
      });
      inv.items = [...goods, ...more].map((it: Row) => ({
        ...{ invoiceId: "i1", categoryTaxAmount: 0, promoFreeUnits: 0, boxes: null, pieces: null },
        ...it,
        subtotal: Number(it.qty) * it.unitPrice,
      }));
      await recomputeOrderFromInvoices(host, "o1", db);
    },
    counts: () =>
      Object.fromEntries(rows.map((r) => [r.id, r.status === "CANCELLED" ? "off" : Number(r.qty)])),
    line: (id: string) => rows.find((r) => r.id === id)!,
    total: () => Number(order.total),
  };
}

describe.each([false, true])("goods a visit left behind stay on the order (switch: %s)", (led) => {
  it("everything refused, a 7.00 charge typed on the draft: every line stays, the order stays 76.00", async () => {
    const s = sale({ status: "REFUSED", came: NONE, led });
    await s.bill({}, {}, [CHARGE]);
    expect(s.counts()).toEqual(ORDERED);
    expect(s.total()).toBe(76);
  });

  it.each(["DELIVERED", "PARTIALLY_DELIVERED", "CONFIRMED"])(
    "6 of 10 came, the order %s, the draft's price goes to 4.00: the line stays 10, at 4.00",
    async (status) => {
      const s = sale({ status, came: SHORT, led });
      await s.bill(SHORT, { A: 4 });
      expect(s.counts()).toEqual(ORDERED);
      expect(s.line("A")).toMatchObject({ unitPrice: 4, subtotal: 40, invoicedQty: 6 });
      expect(s.total()).toBe(66);
    },
  );

  it("an unchanged save of the draft, one line refused: nothing shrinks, nothing is cancelled", async () => {
    const s = sale({ status: "DELIVERED", came: { A: 6, B: 0, C: 2 }, led });
    await s.bill({ A: 6, C: 2 });
    expect(s.counts()).toEqual(ORDERED);
    expect(s.total()).toBe(76);
  });

  it("the invoice was sent and its price corrected: the order takes the price, at its own count", async () => {
    const s = sale({ status: "DELIVERED", came: SHORT, led, invoice: "SENT" });
    await s.bill(SHORT, { A: 4 });
    expect(s.line("A")).toMatchObject({ qty: 10, unitPrice: 4, subtotal: 40 });
    expect(s.total()).toBe(66);
  });

  it("the draft billed all 10 and goes down to the 6 that came: the order keeps 10", async () => {
    const s = sale({ status: "DELIVERED", came: SHORT, led, lines: { A: { invoicedQty: 10 } } });
    await s.bill(SHORT);
    expect(s.counts()).toEqual(ORDERED);
    expect(s.line("A").invoicedQty).toBe(6);
  });

  it("refused goods typed on the draft and taken off again: the line stays", async () => {
    const s = sale({ status: "REFUSED", came: NONE, led });
    await s.bill({ A: 10, B: 5, C: 2 });
    await s.bill({});
    expect(s.counts()).toEqual(ORDERED);
    expect(s.line("A").invoicedQty).toBe(0);
  });

  it("a line that came in full and is taken off the invoice leaves the order, beside a short one too", async () => {
    const s = sale({ status: "DELIVERED", came: SHORT, led });
    await s.bill({ A: 6, C: 2 });
    expect(s.counts()).toEqual({ A: 10, B: "off", C: 2 });
    expect(s.total()).toBe(56);
  });

  it("a line with no delivery on record, taken off the invoice beside a short one, stays: it can still come", async () => {
    const s = sale({ status: "DELIVERED", came: { A: 6, C: 2 }, led });
    await s.bill({ A: 6, C: 2 });
    expect(s.counts()).toEqual(ORDERED);
    expect(s.line("B").invoicedQty).toBe(0);
  });

  it("the same save twice writes nothing the second time", async () => {
    const s = sale({ status: "DELIVERED", came: SHORT, led });
    await s.bill(SHORT, { A: 4 });
    s.db.order.update.mockClear();
    s.db.orderItem.update.mockClear();
    await s.bill(SHORT, { A: 4 });
    expect(s.db.order.update).not.toHaveBeenCalled();
    expect(s.db.orderItem.update).not.toHaveBeenCalled();
  });

  it("the rest comes on the next visit and is billed: the order is as ordered", async () => {
    const s = sale({ status: "DELIVERED", came: ORDERED, led, lines: { A: { invoicedQty: 6 } } });
    await s.bill(ORDERED);
    expect([s.counts(), s.total()]).toEqual([ORDERED, 76]);
  });

  it("everything came and a line is lowered on purpose on the invoice: the order follows", async () => {
    const s = sale({ status: "DELIVERED", came: ORDERED, led });
    await s.bill({ ...ORDERED, A: 8 });
    expect(s.counts()).toEqual({ ...ORDERED, A: 8 });
    expect(s.total()).toBe(66);
  });

  it("office Delivered, no delivery on record, a line lowered on the invoice: the order follows", async () => {
    const s = sale({ status: "DELIVERED", led });
    await s.bill({ ...ORDERED, A: 8 });
    expect(s.counts()).toEqual({ ...ORDERED, A: 8 });
  });

  it("everything came, then a line raised on the invoice: that is no short visit, the order follows down", async () => {
    const mark = { orderItemId: "A", type: "ADD_ON", quantityDelivered: null, qty: 10 };
    const s = sale({
      ...{ status: "DELIVERED", came: ORDERED, led },
      marks: [{ ...mark, note: "RAISED_ON_INVOICE" }],
      lines: { A: { qty: 12, subtotal: 60, invoicedQty: 12 } },
    });
    await s.bill(ORDERED);
    expect([s.counts(), s.total()]).toEqual([ORDERED, 76]);
  });
});

it("a price typed on a sent invoice that bills only part of what came: the order's price stands", async () => {
  const s = sale({ status: "DELIVERED", came: SHORT, led: true, invoice: "SENT" });
  await s.bill({ ...SHORT, A: 4 }, { A: 4 });
  expect(s.line("A")).toMatchObject({ qty: 10, unitPrice: 5, subtotal: 50 });
});
