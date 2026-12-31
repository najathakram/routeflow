jest.mock("../notifications/notifications.service", () => ({ NotificationsService: jest.fn() }));
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import type { UserRole } from "@prisma/client";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { InvoiceSaleEditor } from "../invoices/correction/invoice-line-to-order-edit";
import { UpdateInvoiceDto } from "../invoices/dto/update-invoice.dto";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "../invoices/invoice-led";
import { newExcessMoves } from "../invoices/excess-to-credit";
import { WHY_PAYMENT_STAYS, paidCutChoices, type PaidCutAnswer } from "../invoices/paid-cut-choice";
import { settleLeftOverInTx } from "../invoices/restated-money";
import { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { notesOnly } from "./note-alone";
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
];
const AS_CREDIT = "order 80.00 | PAID 80.00 paid 80.00 owes 0.00 | payments 80.00 | credit 20.00";

describe("W-3353: paid 100.00, the price goes down to 80.00", () => {
  it.each(DOORS)(
    "%s, switch %s: credit when asked for, and as today when nothing is sent",
    async (door, led) => {
      for (const choice of [undefined, CREDIT]) {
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
      if (door === "invoice page") expect(body.invoicesRestated[0].creditCreated).toBeUndefined();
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

  it("credit partly spent before the price goes up again: only the rest comes back", async () => {
    const w = await world(PAID);
    await save(w, "order page", 8, CREDIT);
    const [credit] = (await w.rows()).advancePayment;
    await w.p.advancePayment.update({ where: { id: credit.id }, data: { balance: 5 } });
    await save(w, "order page", 10);
    expect(await money(w)).toBe(
      "order 100.00 | PARTIAL 100.00 paid 85.00 owes 15.00 | payments 80.00+5.00 | credit 0.00",
    );
  });

  it("part paid, 90.00 of 100.00: credit 10.00, or the payment is 80.00", async () => {
    const part = { ...PAID, payments: [{ amount: 90 }] };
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
  });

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
          credit: 20,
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
      expect((await save(w, door, 8, choice)).said).toBe("409 ORDER_CHANGED_DURING_EDIT");
    },
  );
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
  it.each<[string, string, Setup, UserRole?, number?]>([
    ["paid online", ONLINE, (w) => request(w, "CARD", "SETTLED")],
    ["a deposited check", AT_BANK, check("DEPOSITED")],
    ["a cleared check", AT_BANK, check("CLEARED")],
    ["one payment over two invoices", SPREAD, alsoOnAnother],
    ["a payment that left credit", LEFT_CREDIT, (w) => kept(w, null)],
    ["no Finance permission", NO_RIGHT, noFinance, "OPERATOR"],
    ["a new total of 0.00", TO_ZERO, nothing, "TENANT_ADMIN", 0],
  ])("%s", async (_name, whyNot, setup, who = "TENANT_ADMIN", price = 8) => {
    const w = await world(PAID);
    await setup(w);
    const rows = (await w.rows()).advancePayment.length;
    const refused = await save(w, "order page", price, await correct(w, price * 10), { who });
    expect([refused.said, refused.body.choices]).toEqual([
      OVERPAY,
      { credit: 100 - price * 10, whyNot },
    ]);
    expect((await save(w, "order page", price, CREDIT, { who })).said).toBe("saved");
    const after = await w.rows();
    expect(Number(after.invoicePayment[0].amount)).toBe(price * 10);
    expect(after.advancePayment.slice(rows).map((a) => Number(a.balance))).toEqual([
      100 - price * 10,
    ]);
  });

  it("two payments of 50.00", async () => {
    const w = await world({ ...PAID, payments: [{ amount: 50 }, { amount: 50 }] });
    const { body } = await save(w, "order page", 8, await correct(w, 30));
    expect(body.choices).toEqual({ credit: 20, whyNot: MORE });
  });

  it("two invoices over at once", async () => {
    const [a, b] = [await world(PAID), await world(PAID)];
    const moves = [a, b].map((w) => ({ invoiceId: w.invoice.id, excess: 20 }));
    expect(await paidCutChoices(prisma, moves, true)).toEqual({ credit: 40, whyNot: MORE });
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
    const w = await world(PAID);
    await setup(w);
    const choice = await correct(w, 80);
    expect((await save(w, "order page", 8, choice, { who })).said).toBe("saved");
    expect(Number((await payments(w))[0].amount)).toBe(80);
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
    const w = await world({ ...PAID, ...more });
    await setup(w);
    for (const choice of [undefined, CREDIT, await correct(w, 80)]) {
      const { said, body } = await save(w, "order page", 8, choice);
      expect([said, body.heldBy, "choices" in body]).toEqual([OVERPAY, heldBy, false]);
    }
  });

  it("the order page with the switch off: today's refusal byte for byte, whatever is sent", async () => {
    const w = await world({ ...PAID, led: false });
    for (const choice of [undefined, CREDIT, await correct(w, 80)])
      expect((await save(w, "order page", 8, choice)).body).toEqual({
        code: "ORDER_EDIT_WOULD_OVERPAY",
        message:
          "This change would leave an invoice paid beyond its new total. If the goods came back, record a return instead of cutting the order.",
        ...{ invoiceId: w.invoice.id, paid: 100, projectedTotal: 80, excess: 20 },
      });
  });

  it("a buyer and a driver can't send it: a buyer is refused, a driver gets today's answer", async () => {
    const w = await world({ ...PAID, payments: [{ amount: 100 }], onRun: true });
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
  });

  it("a failure after the payment was written puts back the price, the invoice and the payment", async () => {
    const w = await world(PAID);
    const choice = await correct(w, 80);
    const before = await w.rows();
    synced.mockImplementation(async () => {
      if (Number((await payments(w))[0].amount) === 80) throw new Error("forced");
    });
    await expect(save(w, "order page", 8, choice)).rejects.toThrow("forced");
    expect(await w.rows()).toEqual(before);
  });

  it("a save that left its invoices as they were never drops the choice or makes credit of it", async () => {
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
    expect((await left(chosen)).said).toBe("409 ORDER_CHANGED_DURING_EDIT");
    expect((await w.rows()).advancePayment).toEqual([]);
    expect((await left()).said).toBe("saved");
    expect((await w.rows()).advancePayment.map((a) => Number(a.balance))).toEqual([20]);
  });

  it("a choice is never dropped by the notes-only save", () => {
    const items = [{ id: "a", action: "UPDATE", notes: "Back door" }] as any;
    expect(notesOnly({ items })).not.toBeNull();
    expect(notesOnly({ items, paidCut: CREDIT } as any)).toBeNull();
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
    expect(wrong(dto, { answer: "PAYMENT", paymentId: id, from: 100, to: 80 })).toBe(false);
    expect(wrong(dto, { answer: "REFUND" })).toBe(true);
    for (const less of [{ paymentId: undefined }, { from: undefined }, { to: "80" }])
      expect(wrong(dto, { answer: "PAYMENT", paymentId: id, from: 100, to: 80, ...less })).toBe(
        true,
      );
  });
});
