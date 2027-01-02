jest.mock("../notifications/notifications.service", () => ({ NotificationsService: jest.fn() }));
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../regulated/filing-lock", () => {
  const real = jest.requireActual("../regulated/filing-lock");
  return { ...real, assertOrderEditNotLocked: jest.fn(real.assertOrderEditNotLocked) };
});

import { ConflictException } from "@nestjs/common";
import type { UserRole } from "@prisma/client";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { PAYMENTS_CHANGED } from "@routeflow/types";
import { withAccess, withPrices } from "../auth/access/invoices-only";
import { editPreview } from "../auth/access/open-answers";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { InvoiceSaleEditor } from "../invoices/correction/invoice-line-to-order-edit";
import { UpdateInvoiceDto } from "../invoices/dto/update-invoice.dto";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoices/invoice-led";
import { newExcessMoves } from "../invoices/excess-to-credit";
import {
  correctsPayment,
  paidCutAnswerOf,
  WHY_PAYMENT_STAYS,
  paidCutChoices,
  type PaidCutAnswer,
} from "../invoices/paid-cut-choice";
import { settleLeftOverInTx } from "../invoices/restated-money";
import { assertOrderEditNotLocked } from "../regulated/filing-lock";
import { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { notesOnly } from "./note-alone";
import { onlyPricesMoved } from "./edit-return-price";
import { askEditTotal } from "./order-edit-total";
import { MemoryPrisma } from "./testing/memory-prisma";
import { answerOf, saleWorlds, type WorldOptions } from "./testing/sale-world";

/**
 * W-3353: a save that leaves an invoice paid past its new total takes the person's answer: keep the rest as credit, or lower
 * the payment that was typed wrong. The real services save over an in-memory store; every row reads the money back.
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
const { world, orders, invoicesService } = saleWorlds(prisma, run, INVOICE_EDIT_MOVES_STOCK_KEY);
invoicesService.saleEditor = new InvoiceSaleEditor(
  prisma,
  invoicesService,
  orders,
  invoicesService.featureConfig,
);
const monthFiled = jest.mocked(assertOrderEditNotLocked);
const synced = jest.spyOn(orders.commissionEngine, "syncInvoiceCommissionSafe");
beforeEach(() => synced.mockReset().mockResolvedValue(undefined));

type World = Awaited<ReturnType<typeof world>>;
type Door = "order page" | "invoice page";
const CREDIT = { answer: "CREDIT" };
const OVERPAY = "409 ORDER_EDIT_WOULD_OVERPAY";
const PAID: WorldOptions = { delivered: true, payments: [{ amount: 100 }], led: true };

const payments = async (w: World) => (await w.rows()).invoicePayment;
/** "The payment was typed wrong. Change it": the figures the page shows and sends back. */
const correct = async (w: World, to: number, change = {}) => {
  const [p] = await payments(w);
  return { answer: "PAYMENT", paymentId: p.id, from: Number(p.amount), to, ...change };
};

/** One save of a new price (and quantity) through one page: its answer. A refusal must leave every row as it was. */
async function save(
  w: World,
  door: Door,
  unitPrice: number,
  paidCut?: object,
  o: { who?: UserRole; qty?: number } = {},
) {
  const before = await w.rows();
  const { who = "TENANT_ADMIN", qty } = o;
  const [item] = before.invoiceItem;
  const line = { id: w.line.id, action: "UPDATE", qty: 10, unitPrice };
  const cut = qty == null ? {} : { qty, correctDelivered: true };
  const { said, body } = await answerOf(
    run(w.tenantId, () =>
      door === "order page"
        ? orders.updateOrderItems(w.order.id, { items: [{ ...line, ...cut }], paidCut }, w.as(who))
        : invoicesService.update(
            w.invoice.id,
            {
              expectedUpdatedAt: before.invoice[0].updatedAt.toISOString(),
              items: [{ id: item.id, description: "cola", qty: 10, unitPrice }],
              paidCut,
            },
            w.as(who),
          ),
    ),
  );
  if (said !== "saved") expect(await w.rows()).toEqual(before);
  return { said, body };
}
/** The money after a save: the sale, each payment row, each credit row. */
async function money(w: World) {
  const { invoicePayment, advancePayment } = await w.rows();
  const of = (rows: any[], key: string) => rows.map((r) => Number(r[key]).toFixed(2)).join("+");
  return `${await w.facts()} | payments ${of(invoicePayment, "amount")} | credit ${of(advancePayment, "balance") || "none"}`;
}
const edits = async (w: World) =>
  (await w.rows()).auditLog.filter((a) => a.action === "payment.edited");

const DOORS: Array<[Door, boolean]> = [
  ["order page", true],
  ["invoice page", true],
  ["invoice page", false],
  ["order page", false],
];
const SWITCH = [[true], [false]];
/** With nothing sent, the order page asks while the switch is off; every other page keeps the credit, as before. */
const asks = (door: Door, led: boolean) => door === "order page" && !led;
const AS_CREDIT = "order 80.00 | PAID 80.00 paid 80.00 owes 0.00 | payments 80.00 | credit 20.00";

describe("W-3353: paid 100.00, the price goes down to 80.00", () => {
  it.each(DOORS)(
    "%s, switch %s: credit when asked for, and as before when nothing is sent",
    async (door, led) => {
      for (const choice of asks(door, led) ? [CREDIT] : [undefined, CREDIT]) {
        const w = await world({ ...PAID, led });
        const { said, body } = await save(w, door, 8, choice);
        expect([said, await money(w)]).toEqual(["saved", AS_CREDIT]);
        if (door === "invoice page") expect(body.invoicesRestated[0].creditCreated).toBe(20);
        await save(w, door, 10);
        expect(await money(w)).toBe(
          "order 100.00 | PAID 100.00 paid 100.00 owes 0.00 | payments 80.00+20.00 | credit 0.00",
        );
      }
    },
  );

  it.each(DOORS)(
    "%s, switch %s: the payment is changed, no credit; up again owes 20.00",
    async (door, led) => {
      const w = await world({ ...PAID, led });
      const [was] = await payments(w);
      const { said, body } = await save(w, door, 8, await correct(w, 80));
      expect([said, await money(w)]).toEqual([
        "saved",
        "order 80.00 | PAID 80.00 paid 80.00 owes 0.00 | payments 80.00 | credit none",
      ]);
      for (const row of body.invoicesRestated ?? [])
        expect(row).not.toHaveProperty("creditCreated");
      const [now] = await payments(w);
      expect({ ...now, amount: 0, updatedAt: 0 }).toEqual({ ...was, amount: 0, updatedAt: 0 }); // the same row, only its amount
      const [row, ...more] = await edits(w);
      expect(more).toEqual([]);
      expect([row.entityId, row.userId]).toEqual([was.id, w.as("TENANT_ADMIN").sub]);
      expect([row.meta.before.amount, row.meta.after.amount].map(Number)).toEqual([100, 80]);
      expect(synced.mock.calls.map(([id]) => id)).toContain(w.invoice.id);

      expect((await save(w, door, 10)).said).toBe("saved");
      expect(await money(w)).toBe(
        "order 100.00 | PARTIAL 100.00 paid 80.00 owes 20.00 | payments 80.00 | credit none",
      );
    },
  );

  it.each(SWITCH)(
    "credit partly spent, then up again (switch %s): only the rest comes back",
    async (led) => {
      const w = await world({ ...PAID, led });
      await save(w, "order page", 8, CREDIT);
      const [credit] = (await w.rows()).advancePayment;
      await w.p.advancePayment.update({ where: { id: credit.id }, data: { balance: 5 } });
      await save(w, "order page", 10);
      expect(await money(w)).toBe(
        "order 100.00 | PARTIAL 100.00 paid 85.00 owes 15.00 | payments 80.00+5.00 | credit 0.00",
      );
    },
  );

  it.each(SWITCH)(
    "part paid, 90.00 of 100.00 (switch %s): credit 10.00, or the payment is 80.00",
    async (led) => {
      const part = { ...PAID, led, payments: [{ amount: 90 }] };
      const a = await world(part);
      await save(a, "order page", 8, CREDIT);
      expect(await money(a)).toBe(
        "order 80.00 | PAID 80.00 paid 80.00 owes 0.00 | payments 80.00 | credit 10.00",
      );
      const b = await world(part);
      await save(b, "order page", 8, await correct(b, 80));
      expect(await money(b)).toBe(
        "order 80.00 | PAID 80.00 paid 80.00 owes 0.00 | payments 80.00 | credit none",
      );
    },
  );

  it("a lower quantity on the order page, switch off: credit as today, or the payment when that was chosen", async () => {
    for (const [pick, credit] of [
      [undefined, "20.00"],
      ["PAYMENT", "none"],
    ]) {
      const w = await world({ ...PAID, led: false });
      const choice = pick ? await correct(w, 80) : undefined;
      expect((await save(w, "order page", 10, choice, { qty: 8 })).said).toBe("saved");
      expect(await money(w)).toBe(
        `order 80.00 | PAID 80.00 paid 80.00 owes 0.00 | payments 80.00 | credit ${credit}`,
      );
    }
  });
});

describe("W-3353: the figures changed since the page asked", () => {
  const SHOWN = { answer: "CREDIT", credit: 20 };
  it.each(DOORS)(
    "%s, switch %s: credit 20.00 picked, then another price: no payment is said to have changed",
    async (door, led) => {
      const w = await world({ ...PAID, led });
      const { said, body } = await save(w, door, 7, SHOWN);
      expect(said).toBe(OVERPAY);
      expect(body.message).toBe("The amounts changed, so nothing was saved. Choose again.");
      expect(body.choices).toMatchObject({ credit: 30, changed: true });
    },
  );

  it.each(DOORS)(
    "%s, switch %s: the credit shown was 20.00 and the payment is now another amount",
    async (door, led) => {
      for (const [now, credit] of [
        [90, 10],
        [150, 70],
      ]) {
        const w = await world({ ...PAID, led });
        const [{ id }] = await payments(w);
        await w.p.invoicePayment.update({ where: { id }, data: { amount: now } });
        const { said, body } = await save(w, door, 8, SHOWN);
        expect([said, body.message, body.paid]).toEqual([OVERPAY, PAYMENTS_CHANGED, now]);
        expect(body.choices).toEqual({
          ...{ credit, changed: true },
          correctPayment: { invoiceId: w.invoice.id, paymentId: id, from: now, to: 80 },
        });
        expect((await save(w, door, 8, { ...SHOWN, credit })).said).toBe("saved");
        const after = `order 80.00 | PAID 80.00 paid 80.00 owes 0.00 | payments 80.00 | credit ${credit}.00`;
        expect(await money(w)).toBe(after);
        // saved again as it is, with the same answer: nothing is over any more
        expect((await save(w, door, 8, { ...SHOWN, credit })).said).toBe("saved");
        expect(await money(w)).toBe(after);

        const old = await world({ ...PAID, led, payments: [{ amount: now }] });
        expect((await save(old, door, 8, CREDIT)).said).toBe("saved"); // a page that sends no amount: as before
        expect(await money(old)).toBe(after);
      }
    },
  );

  it("credit that still fits is taken without one more read", async () => {
    const answer = { answer: "CREDIT" as const, credit: 20, mayCorrect: true };
    const moves = [{ invoiceId: "a", rowId: "p", excess: 20, body: {} }];
    const noStore = {}; // any read throws
    expect(await correctsPayment(noStore, { answer, pending: moves, asks: false })).toBe(false);
  });

  it("the reason stands in for the general words when the payment can't be changed any more", async () => {
    const w = await world({ ...PAID, led: false });
    const choice = await correct(w, 80);
    expect((await save(w, "order page", 8, { ...choice, from: 90 })).body.message).toBe(
      PAYMENTS_CHANGED,
    );
    await check("DEPOSITED")(w);
    expect((await save(w, "order page", 8, choice)).body.message).toBe(WHY_PAYMENT_STAYS.AT_BANK);
  });

  it.each(DOORS)(
    "%s, switch %s: nothing is saved and the new figures come back",
    async (door, led) => {
      const w = await world({ ...PAID, led });
      const [p] = await payments(w);
      for (const change of [{ from: 90 }, { to: 70 }, { paymentId: w.invoice.id }]) {
        const { said, body } = await save(w, door, 8, await correct(w, 80, change));
        expect([said, body.paid, body.projectedTotal, body.excess]).toEqual([OVERPAY, 100, 80, 20]);
        expect(body.invoiceId).toBe(w.invoice.id);
        expect(body.heldBy).toBeUndefined();
        expect(body.choices).toEqual({
          ...{ credit: 20, changed: true },
          correctPayment: { invoiceId: w.invoice.id, paymentId: p.id, from: 100, to: 80 },
        });
      }
    },
  );

  it.each(DOORS)(
    "%s, switch %s: the payment is already lower, so nothing is over",
    async (door, led) => {
      const w = await world({ ...PAID, led });
      const choice = await correct(w, 80);
      const [{ id }] = await payments(w);
      await w.p.invoicePayment.update({ where: { id }, data: { amount: 80 } });
      expect([(await save(w, door, 8, choice)).said, await money(w)]).toEqual([
        "saved",
        "order 80.00 | PAID 80.00 paid 80.00 owes 0.00 | payments 80.00 | credit none",
      ]);
    },
  );

  it.each(DOORS)(
    "%s, switch %s: a higher or unchanged price moves no payment",
    async (door, led) => {
      for (const price of [10, 12]) {
        const w = await world({ ...PAID, led });
        const { said } = await save(w, door, price, await correct(w, 80));
        expect([said, (await money(w)).split("payments ")[1]]).toEqual([
          "saved",
          "100.00 | credit none",
        ]);
      }
    },
  );

  it.each(SWITCH)("only the invoice's details change (switch %s)", async (led) => {
    const w = await world({ ...PAID, led });
    const was = await money(w);
    const expectedUpdatedAt = (await w.rows()).invoice[0].updatedAt.toISOString();
    const dto = { expectedUpdatedAt, notes: "Back door", paidCut: await correct(w, 80) };
    const { said } = await answerOf(
      run(w.tenantId, () => invoicesService.update(w.invoice.id, dto, w.as("TENANT_ADMIN"))),
    );
    expect([said, await money(w)]).toEqual(["saved", was]);
  });
});

describe("W-3353: what the invoice page shows before it is saved", () => {
  it.each(SWITCH)("switch %s: the same as Save does, chosen or not", async (led) => {
    const w = await world({ ...PAID, led });
    const [item] = (await w.rows()).invoiceItem;
    const shown = async (paidCut?: object) => {
      const expectedUpdatedAt = (await w.rows()).invoice[0].updatedAt.toISOString();
      const items = [{ id: item.id, description: "cola", qty: 10, unitPrice: 8 }];
      const now: any = await run(w.tenantId, () =>
        invoicesService.previewEdit(
          w.invoice.id,
          { expectedUpdatedAt, items, paidCut },
          w.as("TENANT_ADMIN"),
        ),
      );
      return [
        now.totalAfter,
        now.saleEdit.byAnswer.KEPT.creditCreated,
        now.saleEdit.byAnswer.KEPT.wouldRefuse,
      ];
    };
    const before = await w.rows();
    expect(await shown()).toEqual([80, 20, null]);
    expect(await shown(CREDIT)).toEqual([80, 20, null]);
    expect(await shown(await correct(w, 80))).toEqual([80, undefined, null]);
    expect((await shown(await correct(w, 70))).at(-1)).toBe("ORDER_EDIT_WOULD_OVERPAY");
    expect(await w.rows()).toEqual(before);
  });
});

/** The invoice page's question, as its preview carries it. */
describe("W-3353: the preview says what can be chosen", () => {
  const ask = async (w: World, unitPrice = 8) => {
    const [item] = (await w.rows()).invoiceItem;
    const expectedUpdatedAt = (await w.rows()).invoice[0].updatedAt.toISOString();
    const items = [{ id: item.id, description: "cola", qty: 10, unitPrice }];
    const before = await w.rows();
    const now: any = await run(w.tenantId, () =>
      invoicesService.previewEdit(w.invoice.id, { expectedUpdatedAt, items }, w.as("TENANT_ADMIN")),
    );
    expect(await w.rows()).toEqual(before);
    return now;
  };
  const both = async (w: World) => {
    const [{ id }] = await payments(w);
    return {
      credit: 20,
      correctPayment: { invoiceId: w.invoice.id, paymentId: id, from: 100, to: 80 },
    };
  };
  const answers = (now: any) => [now.saleEdit.byAnswer.KEPT, now.saleEdit.byAnswer.CAME_BACK];

  it.each<[string, WorldOptions]>([
    ["delivered, switch on", PAID],
    ["delivered, switch off", { ...PAID, led: false }],
    ["not delivered, switch on", { ...PAID, delivered: false }],
  ])("%s: both choices, with the figures Save would take", async (_name, options) => {
    const w = await world(options);
    for (const answer of answers(await ask(w))) expect(answer.choices).toEqual(await both(w));
  });

  it.each<[string, WorldOptions, number]>([
    ["an unchanged price", PAID, 10],
    ["a higher price", PAID, 12],
    ["cash on a run", { ...PAID, onRun: true }, 8],
    ["nothing paid", { delivered: true, led: true }, 8],
    ["part paid, still under the new total", { ...PAID, payments: [{ amount: 50 }] }, 8],
  ])("%s: no question", async (_name, options, price) => {
    const now = await ask(await world(options), price);
    expect([now.choices, ...answers(now).map((a) => a.choices)]).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it("an invoice with no order: both choices beside the credit", async () => {
    const w = await world(PAID);
    await w.p.invoice.update({ where: { id: w.invoice.id }, data: { orderId: null } });
    const [item] = await w.p.invoiceItem.findMany({ where: { invoiceId: w.invoice.id } });
    await w.p.invoiceItem.update({ where: { id: item.id }, data: { orderItemId: null } });
    const [{ id }] = await w.p.invoicePayment.findMany({ where: { invoiceId: w.invoice.id } });
    const invoice = await w.p.invoice.findUnique({ where: { id: w.invoice.id } });
    const now: any = await run(w.tenantId, () =>
      invoicesService.previewEdit(
        w.invoice.id,
        {
          expectedUpdatedAt: invoice.updatedAt.toISOString(),
          items: [{ id: item.id, description: "cola", qty: 10, unitPrice: 8 }],
        },
        w.as("TENANT_ADMIN"),
      ),
    );
    const correctPayment = { invoiceId: w.invoice.id, paymentId: id, from: 100, to: 80 };
    const choices = { credit: 20, correctPayment };
    expect([now.route, now.creditCreated, now.choices]).toEqual(["in_place", 20, choices]);
  });
});

/** What stands in the way of changing the payment, set up on a paid sale. */
type Setup = (w: World) => Promise<unknown>;
const nothing: Setup = async () => undefined;
const group = async (w: World) => {
  const paymentGroupId = `receipt-${w.order.id}`;
  const [{ id }] = await payments(w);
  await w.p.invoicePayment.update({ where: { id }, data: { paymentGroupId } });
  return paymentGroupId;
};
const request = async (w: World, kind: string, status: string) =>
  prisma.add("BuyerPaymentRequest", {
    ...{ tenantId: w.tenantId, customerId: w.customer.id, amount: 100, kind, status },
    paymentGroupId: await group(w),
  });
const check =
  (checkStatus: string): Setup =>
  async (w) => {
    const [{ id }] = await payments(w);
    const data = { method: "CHECK", reference: "1001", checkStatus };
    await w.p.invoicePayment.update({ where: { id }, data });
  };
const kept = async (w: World, reference: string | null) => {
  const [{ id }] = await payments(w);
  prisma.add("AdvancePayment", {
    ...{ tenantId: w.tenantId, customerId: w.customer.id, amount: 5, balance: 0, method: "CASH" },
    ...{ receivedAt: new Date(), sourcePaymentId: id, reference },
  });
};
const alsoOnAnother: Setup = async (w) => {
  const own = { tenantId: w.tenantId, customerId: w.customer.id };
  const other = prisma.add("Invoice", {
    ...{ ...own, invoiceNumber: "INV-OTHER", status: "PAID", subtotal: 5, total: 5 },
  });
  prisma.add("InvoicePayment", {
    ...{ tenantId: w.tenantId, invoiceId: other.id, amount: 5, method: "CASH", status: "PAID" },
    paymentGroupId: await group(w),
  });
};
const noFinance: Setup = async (w) =>
  w.p.user.update({
    where: { id: w.as("OPERATOR").sub },
    data: { deniedPermissionGroups: ["FINANCE"] },
  });

describe("W-3353: when only credit can be left", () => {
  const { ONLINE, AT_BANK, SPREAD, MORE, LEFT_CREDIT, NO_RIGHT, TO_ZERO } = WHY_PAYMENT_STAYS;
  const { SPREAD_NO_RIGHT, MORE_NO_RIGHT } = WHY_PAYMENT_STAYS;
  it.each<[string, string, Setup, UserRole?, number?]>([
    ["paid online", ONLINE, (w) => request(w, "CARD", "SETTLED")],
    ["a deposited check", AT_BANK, check("DEPOSITED")],
    ["a cleared check", AT_BANK, check("CLEARED")],
    ["one payment over two invoices", SPREAD, alsoOnAnother],
    ["a payment that left credit", LEFT_CREDIT, (w) => kept(w, null)],
    ["no Finance permission", NO_RIGHT, noFinance, "OPERATOR"],
    [
      "one payment over two invoices, no Finance permission",
      SPREAD_NO_RIGHT,
      async (w) => {
        await noFinance(w);
        await alsoOnAnother(w);
      },
      "OPERATOR",
    ],
    ["a new total of 0.00", TO_ZERO, nothing, "TENANT_ADMIN", 0],
  ])("%s", async (_name, whyNot, setup, who = "TENANT_ADMIN", price = 8) => {
    for (const led of [true, false]) {
      const w = await world({ ...PAID, led });
      await setup(w);
      const rows = (await w.rows()).advancePayment.length;
      const choice = await correct(w, price * 10);
      for (const sent of led ? [choice] : [undefined, choice]) {
        const { said, body } = await save(w, "order page", price, sent, { who });
        expect([said, body.choices]).toEqual([OVERPAY, { credit: 100 - price * 10, whyNot }]);
      }
      expect((await save(w, "order page", price, CREDIT, { who })).said).toBe("saved");
      const after = await w.rows();
      expect(Number(after.invoicePayment[0].amount)).toBe(price * 10);
      expect(after.advancePayment.slice(rows).map((a) => Number(a.balance))).toEqual([
        100 - price * 10,
      ]);
    }
  });

  it.each(SWITCH)("a new total of 0.01 can be the payment (switch %s)", async (led) => {
    const w = await world({ ...PAID, led, less: 9.99, payments: [{ amount: 90.01 }] });
    expect((await save(w, "order page", 1, await correct(w, 0.01))).said).toBe("saved");
    const { invoicePayment, advancePayment } = await w.rows();
    expect([Number(invoicePayment[0].amount), advancePayment]).toEqual([0.01, []]);
  });

  it.each(SWITCH)("two payments of 50.00 (switch %s)", async (led) => {
    const w = await world({ ...PAID, led, payments: [{ amount: 50 }, { amount: 50 }] });
    const choice = await correct(w, 30);
    const { body } = await save(w, "order page", 8, choice);
    expect(body.choices).toEqual({ credit: 20, whyNot: MORE });
    await noFinance(w);
    const limited = await save(w, "order page", 8, choice, { who: "OPERATOR" });
    expect(limited.body.choices).toEqual({ credit: 20, whyNot: MORE_NO_RIGHT });
    expect((await save(w, "order page", 8, CREDIT)).said).toBe("saved");
  });

  it.each(SWITCH)("a receipt whose other part was voided isn't spread (switch %s)", async (led) => {
    const w = await world({ ...PAID, led });
    await alsoOnAnother(w);
    const other = (await w.rows()).invoicePayment.find((p) => p.invoiceId !== w.invoice.id)!;
    await w.p.invoicePayment.update({ where: { id: other.id }, data: { status: "VOID" } });
    const own = (await w.rows()).invoicePayment.find((p) => p.invoiceId === w.invoice.id)!;
    const choice = { answer: "PAYMENT", paymentId: own.id, from: 100, to: 80 };
    expect((await save(w, "order page", 8, choice)).said).toBe("saved");
    const now = await w.p.invoicePayment.findUnique({ where: { id: own.id } });
    expect([Number(now.amount), (await w.rows()).advancePayment]).toEqual([80, []]);
  });

  it("two invoices over at once", async () => {
    const [a, b] = [await world(PAID), await world(PAID)];
    const moves = [a, b].map((w) => ({ invoiceId: w.invoice.id, excess: 20 }));
    expect(await paidCutChoices(prisma, moves, true)).toEqual({ credit: 40, whyNot: MORE });
    // the page's sentence: what was paid, less the new total, is the credit it offers
    const body = { code: "ORDER_EDIT_WOULD_OVERPAY", paid: 50, projectedTotal: 30, excess: 20 };
    const pending = moves.map((m) => ({ ...m, rowId: "p", body }));
    const asked = correctsPayment(prisma, { answer: undefined, pending, asks: true });
    await expect(asked).rejects.toMatchObject({
      response: { paid: 100, projectedTotal: 60, excess: 40, choices: { credit: 40 } },
    });
  });

  it.each<[string, Setup, UserRole?]>([
    ["a check that is only recorded", check("RECORDED")],
    [
      "a hand-typed Zelle",
      async (w) => {
        const [{ id }] = await payments(w);
        await w.p.invoicePayment.update({ where: { id }, data: { method: "ZELLE" } });
      },
    ],
    ["a card request that never settled", (w) => request(w, "CARD", "PENDING")],
    ["a cash request the office approved", (w) => request(w, "CASH", "APPROVED")],
    ["its credit was reversed", (w) => kept(w, "x:REVERSED")],
    ["an operator with the Finance permission", nothing, "OPERATOR"],
  ])("the payment can be changed: %s", async (_name, setup, who = "TENANT_ADMIN") => {
    for (const led of [true, false]) {
      const w = await world({ ...PAID, led });
      await setup(w);
      const choice = await correct(w, 80);
      if (!led)
        expect((await save(w, "order page", 8, undefined, { who })).body.choices).toEqual({
          credit: 20,
          correctPayment: {
            invoiceId: w.invoice.id,
            paymentId: choice.paymentId,
            from: 100,
            to: 80,
          },
        });
      expect((await save(w, "order page", 8, choice, { who })).said).toBe("saved");
      expect(Number((await payments(w))[0].amount)).toBe(80);
    }
  });
});

describe("W-3353: answers that stay as they are", () => {
  it.each<[string, WorldOptions, string, Setup?]>([
    ["cash on a run", { onRun: true }, "PAYMENT_ON_RUN_OR_TILL"],
    [
      "a check not confirmed yet",
      { payments: [{ amount: 100, method: "CHECK", status: "PENDING" }], invoiceStatus: "SENT" },
      "UNCONFIRMED",
    ],
    [
      "a credit memo on the order",
      {},
      "CREDIT_ON_ORDER",
      async (w) =>
        prisma.add("CreditNote", {
          ...{ tenantId: w.tenantId, customerId: w.customer.id, invoiceId: w.invoice.id },
          ...{ creditNoteNumber: "CM-1", amount: 5, status: "ISSUED" },
        }),
    ],
  ])("%s: today's refusal, no choices", async (_name, more, heldBy, setup = nothing) => {
    for (const led of [true, false]) {
      const w = await world({ ...PAID, led, ...more });
      await setup(w);
      for (const choice of [undefined, CREDIT, await correct(w, 80)]) {
        const { said, body } = await save(w, "order page", 8, choice);
        expect([said, body.heldBy, "choices" in body]).toEqual([OVERPAY, heldBy, false]);
      }
    }
  });

  const REFUSED = {
    code: "ORDER_EDIT_WOULD_OVERPAY",
    message:
      "This change would leave an invoice paid beyond its new total. If the goods came back, record a return instead of cutting the order.",
    ...{ paid: 100, projectedTotal: 80, excess: 20 },
  };
  it("the order page with the switch off and nothing sent: the refusal it always gave, now with the choices", async () => {
    const w = await world({ ...PAID, led: false });
    const { id: invoiceId } = w.invoice;
    const { paymentId } = await correct(w, 80);
    expect((await save(w, "order page", 8)).body).toEqual({
      ...{ ...REFUSED, invoiceId },
      choices: { credit: 20, correctPayment: { invoiceId, paymentId, from: 100, to: 80 } },
    });
  });

  /** Switch off: one save of these entries as they are, with a choice or without. */
  const send = async (w: World, items: object[], paidCut?: object, more = {}) => {
    const before = await w.rows();
    const dto = { items, paidCut, ...more };
    const answer = await answerOf(
      run(w.tenantId, () => orders.updateOrderItems(w.order.id, dto, w.as("TENANT_ADMIN"))),
    );
    if (answer.said !== "saved") expect(await w.rows()).toEqual(before);
    return answer;
  };

  it("a price together with another change of the goods: the refusal it always gave, no choices", async () => {
    const w = await world({ ...PAID, led: false });
    const entry = { id: w.line.id, action: "UPDATE", qty: 10, unitPrice: 7 };
    const added = { productId: w.product.id, qty: 1, unitPrice: 10 };
    for (const choice of [undefined, CREDIT, await correct(w, 80)])
      expect((await send(w, [entry, added], choice)).body).toEqual({
        ...{ ...REFUSED, invoiceId: w.invoice.id },
      });
  });

  it("the delivery fee alone: the refusal it always gave, no choices", async () => {
    const w = await world({ ...PAID, led: false, shippingFee: 5, payments: [{ amount: 105 }] });
    const { said, body } = await send(
      w,
      [{ id: w.line.id, action: "UPDATE", qty: 10 }],
      undefined,
      {
        shippingFee: 0,
      },
    );
    expect([said, body.excess, body.choices]).toEqual([OVERPAY, 5, undefined]);
  });

  /** 4 of the 10 are billed, on a draft. */
  const partBilled = async (rows: NonNullable<WorldOptions["payments"]>) => {
    const w = await world({ ...PAID, led: false, payments: rows, invoiceStatus: "DRAFT" });
    const part = { qty: 4, subtotal: 40 };
    await w.p.invoiceItem.updateMany({ where: { invoiceId: w.invoice.id }, data: part });
    await w.p.invoice.update({ where: { id: w.invoice.id }, data: { subtotal: 40, total: 40 } });
    await w.p.orderItem.update({ where: { id: w.line.id }, data: { invoicedQty: 4 } });
    return w;
  };

  it("switch off: a part-billed order's draft that holds too much is refused as before, no choices and no reason", async () => {
    const w = await partBilled([{ amount: 40, method: "CHECK", status: "PENDING" }]);
    const { said, body } = await save(w, "order page", 8);
    expect([said, body.choices, body.heldBy]).toEqual([OVERPAY, undefined, undefined]);
  });

  it("switch off: invoices that can't be restated in the save are left to the step after it, as before", async () => {
    const w = await world({ ...PAID, led: false });
    const resync = jest
      .spyOn(invoicesService, "resyncOrderInvoicesForEdit")
      .mockResolvedValue(null);
    const answer = await save(w, "order page", 12);
    expect([answer.said, resync.mock.calls.map(([, , tx]) => !!tx)]).toEqual([
      "saved",
      [true, false],
    ]);
    resync.mockRestore();
  });

  it("switch off: the draft of a part-billed order takes the new price after the save, as before", async () => {
    const w = await partBilled([]);
    const follow = jest.spyOn(invoicesService, "followPartialPrices");
    expect((await save(w, "order page", 8)).said).toBe("saved");
    expect(follow.mock.calls.map(([, tx]) => tx)).toEqual([undefined]);
    follow.mockRestore();
    expect(Number((await w.rows()).invoice[0].total)).toBe(32);
  });

  it.each([
    ...["id", "productId", "status", "unitLabel", "unitsPerBox", "qty", "promoFreeUnits"],
    ...["deliveredQty", "nothing else"],
  ])("a new price beside another %s", async (key) => {
    const line = { id: "a", status: "DELIVERED", qty: 10, unitPrice: 10, subtotal: 100 };
    const twin = { ...line, id: "b", subtotal: 50 };
    const now: object[] = [{ ...line, subtotal: 80, promoFreeUnits: 0 }, twin];
    if (key !== "nothing else") now[1] = { ...twin, [key]: 7 };
    const tx = { orderItem: { findMany: async () => now } };
    expect(await onlyPricesMoved(tx, "order", [twin, line])).toBe(key === "nothing else");
  });

  it("a lower quantity with a lower price still keeps the credit without asking", async () => {
    const w = await world({ ...PAID, led: false });
    expect((await save(w, "order page", 9, undefined, { qty: 8 })).said).toBe("saved");
    expect(await money(w)).toBe(
      "order 72.00 | PAID 72.00 paid 72.00 owes 0.00 | payments 72.00 | credit 28.00",
    );
  });

  it("switch off: money that only a kept line discount leaves over still waits, as before", async () => {
    const w = await world({ ...PAID, led: false, less: 50, payments: [{ amount: 50 }] });
    expect((await save(w, "order page", 8)).said).toBe("saved");
    const after = await w.rows();
    expect(after.advancePayment).toEqual([]);
    expect(Number(after.invoicePayment[0].amount)).toBe(50);
  });

  it("switch off, put back in progress: the same kept discount is refused as before, now with the choices", async () => {
    const w = await world({ ...PAID, led: false, less: 50, payments: [{ amount: 50 }] });
    await w.p.order.update({ where: { id: w.order.id }, data: { status: "PARTIALLY_DELIVERED" } });
    const { said, body } = await save(w, "order page", 8);
    expect([said, body.excess, body.choices.credit]).toEqual([OVERPAY, 20, 20]);
  });

  it("switch off: the page can still ask what the order will cost, chosen or not", async () => {
    const w = await world({ ...PAID, led: false });
    const before = await w.rows();
    for (const paidCut of [undefined, CREDIT, await correct(w, 80)]) {
      const dto: any = {
        items: [{ id: w.line.id, action: "UPDATE", qty: 10, unitPrice: 8 }],
        paidCut,
      };
      const cost = await run(w.tenantId, () =>
        askEditTotal(orders, w.order.id, dto, w.as("TENANT_ADMIN")),
      );
      expect(cost).toMatchObject({ total: 80 });
      expect(await w.rows()).toEqual(before);
    }
  });
  it("switch off: a month filed while the save runs refuses it, and no money moves", async () => {
    const w = await world({ ...PAID, led: false });
    const filed = new ConflictException({ code: "FILED_PERIOD_LOCKED", periodKey: "2026-10" });
    monthFiled.mockResolvedValueOnce(undefined).mockRejectedValueOnce(filed); // open before the save, filed inside it
    const { said, body } = await save(w, "order page", 8, CREDIT);
    expect([said, body.periodKey]).toEqual(["409 FILED_PERIOD_LOCKED", "2026-10"]);
  });

  it.each([
    ["before delivery", false, 0],
    ["after delivery", true, 1],
  ])(
    "%s (%s), nothing sent: the Finance right is read %i times",
    async (_name, delivered, times) => {
      const w = await world({ led: false, delivered });
      const right = jest.spyOn(OperatorPermissionsService.prototype, "hasAny");
      await save(w, "order page", 12);
      const finance = right.mock.calls.filter(([, groups]) => groups.includes("FINANCE"));
      right.mockRestore();
      expect(finance).toHaveLength(times);
    },
  );

  /** Where the plain save goes through and no money is left to ask about, an answer that came along changes nothing. */
  it.each<[string, WorldOptions, number]>([
    ["part deposit, before delivery, down", { delivered: false, deposit: true }, 8],
    ["part deposit, before delivery, up", { delivered: false, deposit: true }, 12],
    ["part paid, delivered, down", {}, 8],
    ["part paid, delivered, up", {}, 12],
  ])("%s: the same with an answer and without", async (_name, more, price) => {
    for (const led of [true, false])
      for (const pick of ["none", "CREDIT", "PAYMENT"]) {
        const w = await world({ ...PAID, led, payments: [{ amount: 50 }], ...more });
        const choice = pick === "PAYMENT" ? await correct(w, 30) : { answer: pick };
        const { said } = await save(w, "order page", price, pick === "none" ? undefined : choice);
        const total = price * 10;
        expect([pick, said, await money(w)]).toEqual([
          ...[pick, "saved"],
          `order ${total}.00 | PARTIAL ${total}.00 paid 50.00 owes ${total - 50}.00 | payments 50.00 | credit none`,
        ]);
        expect(await edits(w)).toEqual([]);
      }
  });

  it("an answer counts from the office only", async () => {
    const w = await world(PAID);
    const took = (who: UserRole) => paidCutAnswerOf(prisma, w.as(who), { answer: "CREDIT" });
    for (const who of ["DRIVER", "CUSTOMER"] as const) expect(await took(who)).toBeUndefined();
    for (const who of ["OPERATOR", "TENANT_ADMIN"] as const)
      expect(await took(who)).toEqual({ answer: "CREDIT", mayCorrect: false });
  });

  it("a buyer and a driver can't send it: a buyer is refused, a driver gets today's answer", async () => {
    for (const led of [true, false]) {
      const w = await world({ ...PAID, led, onRun: true });
      const choice = await correct(w, 80);
      const buyer = await answerOf(
        run(w.tenantId, () =>
          orders.updateOrderItems(
            w.order.id,
            { items: [{ orderItemId: w.line.id, qty: 9 }], paidCut: choice },
            w.as("CUSTOMER"),
            { buyerLineIds: true },
          ),
        ),
      );
      expect(buyer.said).toBe("400 BUYER_EDIT_INPUT_NOT_ALLOWED");
      const paid = await money(w);
      for (const sent of [undefined, choice]) {
        const { said, body } = await save(w, "order page", 8, sent, { who: "DRIVER" });
        expect([said, body?.choices, await money(w)]).toEqual(["saved", undefined, paid]);
      }
    }
  });

  it.each(SWITCH)(
    "a failure after the payment was written puts everything back (switch %s)",
    async (led) => {
      const w = await world({ ...PAID, led });
      const choice = await correct(w, 80);
      const before = await w.rows();
      synced.mockImplementation(async () => {
        if (Number((await payments(w))[0].amount) === 80) throw new Error("forced");
      });
      await expect(save(w, "order page", 8, choice)).rejects.toThrow("forced");
      expect(await w.rows()).toEqual(before);
    },
  );

  it("a save that left its invoices as they were makes no credit of a payment to change", async () => {
    const w = await world({ ...PAID, payments: [{ amount: 120 }] });
    const user = w.as("TENANT_ADMIN");
    const chosen = { ...(await correct(w, 100)), mayCorrect: true } as PaidCutAnswer;
    const left = (answer?: PaidCutAnswer) =>
      answerOf(
        run(w.tenantId, () =>
          settleLeftOverInTx(prisma, [w.invoice], {
            ...{ deps: {}, orderId: w.order.id, tenantId: w.tenantId, user },
            excess: { ...newExcessMoves(user), answer },
          }),
        ),
      );
    expect((await left(chosen)).said).toBe("saved");
    expect(await money(w)).toContain("payments 120.00 | credit none");
    expect((await left({ mayCorrect: true })).said).toBe("saved"); // nothing chosen
    expect((await w.rows()).advancePayment.map((a) => Number(a.balance))).toEqual([20]);
  });

  it("money left over that nobody was asked about becomes credit, whatever amount the answer names", async () => {
    const w = await world({ ...PAID, payments: [{ amount: 120 }] });
    const user = w.as("TENANT_ADMIN");
    const answer: PaidCutAnswer = { answer: "CREDIT", credit: 5, mayCorrect: true };
    const { said } = await answerOf(
      run(w.tenantId, () =>
        settleLeftOverInTx(prisma, [w.invoice], {
          ...{ deps: {}, orderId: w.order.id, tenantId: w.tenantId, user },
          excess: { ...newExcessMoves(user), answer },
        }),
      ),
    );
    expect(said).toBe("saved");
    expect((await w.rows()).advancePayment.map((a) => Number(a.balance))).toEqual([20]);
  });

  it("notes a money refusal holds back are saved on their own, unless the choice itself is asked again", async () => {
    const w = await world({ ...PAID, led: false });
    const items = [{ id: w.line.id, action: "UPDATE", notes: "Back door" }];
    const save = (choices?: object) => {
      const sent = notesOnly({ items, paidCut: CREDIT } as any)!;
      const refusal = new ConflictException({ code: "ORDER_EDIT_WOULD_OVERPAY", choices });
      const user = w.as("TENANT_ADMIN");
      return answerOf(
        run(w.tenantId, () => orders.saveNotesAlone({ orderId: w.order.id, sent, user, refusal })),
      );
    };
    expect((await save({ credit: 20 })).said).toBe(OVERPAY);
    expect((await w.rows()).orderItem[0].notes).toBeFalsy();
    expect((await save()).said).toBe("saved");
    expect((await w.rows()).orderItem[0].notes).toBe("Back door");
  });
});

describe("W-3353: what the two pages may send", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  const wrong = (dto: any, paidCut: object) =>
    validateSync(plainToInstance(dto, { items: [], paidCut }) as object).some(
      (e) => e.property === "paidCut",
    );
  it.each([UpdateOrderItemsDto, UpdateInvoiceDto])("%p", (dto) => {
    expect(wrong(dto, CREDIT)).toBe(false);
    expect(wrong(dto, { ...CREDIT, credit: 20 })).toBe(false);
    for (const credit of [null, "20"]) expect(wrong(dto, { ...CREDIT, credit })).toBe(true);
    expect(wrong(dto, { answer: "PAYMENT", paymentId: id, from: 100, to: 80 })).toBe(false);
    expect(wrong(dto, { answer: "REFUND" })).toBe(true);
    for (const less of [{ paymentId: undefined }, { from: undefined }, { to: "80" }])
      expect(wrong(dto, { answer: "PAYMENT", paymentId: id, from: 100, to: 80, ...less })).toBe(
        true,
      );
  });
});

/** The invoice page's review says what Save then does with the money left over. */
describe("W-3353: the review's credit is the credit Save makes", () => {
  /** A second invoice of the same sale, with its own line of 5 at 10.00 and this much paid on it. */
  const split = async (w: World, paid: number) => {
    const own = { tenantId: w.tenantId };
    const [a] = (await w.rows()).invoice;
    const [item] = (await w.rows()).invoiceItem;
    const { id: _id, ...line }: any = await w.p.orderItem.findUnique({ where: { id: w.line.id } });
    const five = { qty: 5, unitPrice: 10, subtotal: 50 };
    const two = await w.p.orderItem.create({ data: { ...line, ...five } });
    await w.p.order.update({ where: { id: w.order.id }, data: { subtotal: 150, total: 150 } });
    await w.p.invoice.update({ where: { id: a.id }, data: { invoiceGroupId: "g1" } });
    const b = await w.p.invoice.create({
      data: {
        ...{ ...own, customerId: a.customerId, orderId: w.order.id, invoiceGroupId: "g1" },
        ...{ status: "PAID", invoiceNumber: "INV-b", subtotal: 50, total: 50 },
        ...{ taxAmount: 0, shippingFee: 0 },
      },
    });
    const billed = { ...own, productId: item.productId };
    await w.p.invoiceItem.create({
      data: {
        ...{ ...billed, invoiceId: b.id, orderItemId: two.id, description: "cola" },
        ...{ ...five, taxRate: 0 },
      },
    });
    await w.p.invoicePayment.create({
      data: {
        ...{ ...own, invoiceId: b.id, amount: paid, method: "CASH", status: "PAID" },
        paidAt: new Date("2026-10-05T09:00:00Z"),
      },
    });
    await w.p.deliveryMutation.create({
      data: {
        ...{ ...billed, orderId: w.order.id, orderItemId: two.id, type: "DELIVERED" },
        ...{ quantityDelivered: 5, note: "OFFICE_MARKED" },
      },
    });
  };
  /** The review's answer and the credit the save of the same body then makes. */
  const checkThenSave = async (w: World, unitPrice: number, who: any) => {
    const [item] = (await w.rows()).invoiceItem;
    const edited = (await w.rows()).invoice.find((i) => i.id === w.invoice.id)!;
    const dto = {
      expectedUpdatedAt: edited.updatedAt.toISOString(),
      items: [{ id: item.id, description: "cola", qty: 10, unitPrice }],
    };
    const now: any = await run(w.tenantId, () =>
      invoicesService.previewEdit(w.invoice.id, dto, who),
    );
    await run(w.tenantId, () => invoicesService.update(w.invoice.id, dto, who));
    const made = (await w.rows()).advancePayment.reduce((n, r) => n + Number(r.balance), 0);
    return { now, made };
  };

  it.each<[string, number, number, number, number | undefined, number | undefined]>([
    ["only this invoice is over", 50, 8, 20, 20, undefined],
    ["both invoices are over", 60, 8, 30, 20, 30],
    ["only the second invoice is over", 60, 12, 10, undefined, 10],
  ])("%s", async (_name, paidB, price, credit, own, inAll) => {
    const w = await world(PAID);
    await split(w, paidB);
    const { now, made } = await checkThenSave(w, price, w.as("TENANT_ADMIN"));
    const { KEPT, CAME_BACK } = now.saleEdit.byAnswer;
    for (const a of [KEPT, CAME_BACK])
      expect([a.creditCreated, a.creditInAll]).toEqual([own, inAll]);
    expect(made).toBe(credit);
    // the question's figures are one invoice's, so it is asked only when all the money is that invoice's
    expect(!!KEPT.choices).toBe(paidB === 50);
  });

  it("a ready-made access gets the amount and no choice, and Save keeps it as credit", async () => {
    const w = await world(PAID);
    const sub = w.as("OPERATOR").sub;
    await w.p.user.update({
      where: { id: sub },
      data: {
        deniedCapabilities: withAccess([], "INVOICES_AND_PAYMENTS"),
        grantedCapabilities: withPrices([], true),
      },
    });
    const who = { ...w.as("OPERATOR"), access: "INVOICES_AND_PAYMENTS" };
    const { now, made } = await checkThenSave(w, 8, who);
    const seen: any = editPreview(now);
    for (const answer of [seen.saleEdit.byAnswer.KEPT, seen.saleEdit.byAnswer.CAME_BACK]) {
      expect(answer).toMatchObject({ creditCreated: 20, creditMoved: true });
      expect(answer).not.toHaveProperty("choices");
    }
    // kept as credit, as today: the payment holds the new total and the rest is credit
    expect([made, await money(w)]).toEqual([20, AS_CREDIT]);
  });
});
