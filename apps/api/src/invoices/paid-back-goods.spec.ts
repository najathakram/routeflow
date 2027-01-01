/**
 * W-3415, amendment 1: the invoice that bills paid-out credit only ever holds its pay-out lines, so sales stay right with no
 * reader changed. A returned-check fee and goods added to it each land on an ordinary invoice.
 *
 * The real `InvoicesService` runs over the in-memory world of kept-credit-paid-out.spec.ts; the same cases on real Postgres:
 * paid-back-goods.db.spec.ts. The start of a row: invoice 300.00, check 500.00, 200.00 kept and paid out, check bounced.
 */
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: async (_o: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));

import { withDiscountCutover } from "../common/testing/discount-cutover"; // first: it mocks the cutover date
import { roundMoney } from "@routeflow/pricing";
import { counterPay } from "./counter-payment-guard";
import { classifyInvoiceBalance } from "./invoice-balance-classify";
import type { InvoicesService } from "./invoices.service";
import { buildInvoicesService, realCreditNotes } from "./testing/kept-credit-db-fixture";
import { BY, DAY, world, type Row } from "./testing/kept-credit-memory-world";

const GOODS = { description: "acme case", productId: null, qty: 1, unitPrice: 50, taxRate: 0 };

async function start(seed: Partial<Parameters<typeof world>[0]> = {}) {
  const w = world({ check: 500, invoiceA: 300, refunds: [{ amount: 200 }], ...seed });
  const commission = jest.fn().mockResolvedValue(undefined);
  const svc: InvoicesService = await buildInvoicesService(w.db, {} as any, commission);
  const ledger = {
    settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
    writeSaleEntries: jest.fn(),
  };
  const creditNotes = realCreditNotes(w.db);
  Object.assign(svc as any, { numbering: { reserveNext: w.reserveNext }, ledger, creditNotes });
  await w.bounce();
  commission.mockClear();
  const paidOut = w.charges()[0];
  const linesOf = (id: string) => w.t.invoiceItem.filter((l) => l.invoiceId === id);
  const body = (id: string, change: (lines: Row[]) => Row[], header: Row = {}): any => ({
    ...header,
    expectedUpdatedAt: w.t.invoice.find((i) => i.id === id)!.updatedAt.toISOString(),
    items: change(
      linesOf(id).map((l) => ({
        id: l.id,
        productId: l.productId ?? null,
        description: l.description,
        qty: l.qty,
        unitPrice: l.unitPrice,
        taxRate: l.taxRate,
        discount: l.discount,
      })),
    ),
  });
  return {
    w,
    svc,
    ledger,
    commission,
    paidOut,
    linesOf,
    body,
    save: (change: (lines: Row[]) => Row[], header?: Row, id = paidOut.id) =>
      svc.update(id, body(id, change, header), BY) as Promise<any>,
    preview: (change: (lines: Row[]) => Row[], header?: Row) =>
      svc.previewEdit(paidOut.id, body(paidOut.id, change, header), BY),
    /** Live and issued invoices alone: `world().owes` also counts drafts and voids. */
    owes: () =>
      roundMoney(
        w.t.invoice
          .filter((i) => !["DRAFT", "VOID"].includes(i.status))
          .reduce((s, i) => s + i.total, 0) -
          w.t.invoicePayment.filter((p) => p.status === "PAID").reduce((s, p) => s + p.amount, 0),
      ),
    sales: async () => (await w.sales())[0],
    pay: (invoiceId: string, amount: number, more: Row = {}) => {
      w.t.invoicePayment.push({
        id: `pay-${w.t.invoicePayment.length}`,
        invoiceId,
        amount,
        method: "CHECK",
        status: "PAID",
        checkStatus: "RECORDED",
        paymentGroupId: null,
        paidAt: DAY,
        reference: "2042",
        ...more,
      });
      Object.assign(
        w.t.invoice.find((i) => i.id === invoiceId)!,
        { status: "PAID", paidAt: DAY },
      );
      return w.t.invoicePayment.at(-1)!;
    },
    bounceWithFee: (invoiceId: string, paymentId: string) =>
      svc.setCheckStatus(
        invoiceId,
        paymentId,
        { status: "BOUNCED", nsfFeeAmount: 25 } as any,
        BY,
      ) as Promise<any>,
    /** No invoice with the mark holds a product line, a shipping fee or tax. */
    pure: () => {
      for (const i of w.t.invoice.filter((x) => x.feeForPaymentId?.startsWith("paid-back:"))) {
        expect(Number(i.shippingFee ?? 0)).toBe(0);
        expect(Number(i.taxAmount)).toBe(0);
        for (const l of linesOf(i.id))
          expect([l.systemKind, l.productId ?? null]).toEqual(["NSF_FEE", null]);
      }
    },
  };
}
const add =
  (...goods: Row[]) =>
  (lines: Row[]) => [...lines, ...goods];

withDiscountCutover(); // discount before tax, as every new invoice has it since the cutover
beforeEach(() => {
  jest.spyOn(counterPay, "voidScope").mockResolvedValue(null as any);
});
afterEach(() => jest.restoreAllMocks());

describe("a returned-check fee on it is its own invoice, and a sale", () => {
  it("T0 nothing more: owes 500.00, sales 300.00", async () => {
    const s = await start();
    expect([s.owes(), await s.sales()]).toEqual([500, 300]);
  });

  it("T1 the 200.00 invoice is paid by check, which bounces with a 25.00 fee", async () => {
    const s = await start();
    const res = await s.bounceWithFee(s.paidOut.id, s.pay(s.paidOut.id, 200).id);
    expect([s.owes(), await s.sales()]).toEqual([525, 325]);
    expect(s.paidOut.total).toBe(200);
    expect(res.feeInvoice.id).not.toBe(s.paidOut.id);
    expect(s.w.t.invoice.at(-1)).toMatchObject({ total: 25, feeForPaymentId: "pay-1" });
    s.pure();
  });

  it("T16 the customer was removed since: the fee still goes through", async () => {
    const s = await start();
    s.w.t.customer[0].deletedAt = DAY;
    await s.bounceWithFee(s.paidOut.id, s.pay(s.paidOut.id, 200).id);
    expect([s.owes(), await s.sales()]).toEqual([525, 325]);
  });

  it("T17 paid by a check of 300.00, the extra 100.00 paid out, bounced with a fee: 625.00 / 325.00", async () => {
    const s = await start();
    const p = s.pay(s.paidOut.id, 200);
    s.w.t.advancePayment.push({
      ...s.w.t.advancePayment[0],
      id: "ap-2",
      amount: 100,
      balance: 0,
      reference: "2042",
      sourcePaymentId: p.id,
    });
    s.w.t.customerRefund.push({
      ...s.w.t.customerRefund[0],
      id: "ref-9",
      amount: 100,
      advancePaymentId: "ap-2",
    });
    await s.bounceWithFee(s.paidOut.id, p.id);
    expect([s.owes(), await s.sales()]).toEqual([625, 325]);
    s.pure();
  });

  it("T20 an opening-balance invoice keeps its fee on it, as before", async () => {
    const s = await start();
    s.w.t.invoice.push({ ...s.w.t.invoice[0], id: "open", total: 80, legacyDocumentId: "doc-1" });
    await s.bounceWithFee("open", s.pay("open", 80).id);
    expect(await s.sales()).toBe(300);
    expect(s.w.t.invoice.find((i) => i.id === "open")!.total).toBe(105);
  });
});

describe("goods added to it move to an ordinary invoice", () => {
  it("T2 goods of 50.00: owes 550.00, sales 350.00, and the answer names the invoice", async () => {
    const s = await start();
    const res = await s.save(add(GOODS));
    expect([s.owes(), await s.sales()]).toEqual([550, 350]);
    const made = s.w.t.invoice.at(-1)!;
    expect(res.goodsInvoice).toEqual({ id: made.id, invoiceNumber: "INV-2026-0100", total: 50 });
    expect(res).toMatchObject({ id: s.paidOut.id, total: 200 });
    expect(res.items).toHaveLength(1);
    expect(made).toMatchObject({
      customerId: "c-1",
      status: "SENT",
      total: 50,
      issueDate: s.paidOut.issueDate,
      dueDate: s.paidOut.dueDate,
      paymentTermsLabel: s.paidOut.paymentTermsLabel,
    });
    expect([made.orderId ?? null, made.feeForPaymentId ?? null]).toEqual([null, null]);
    expect(s.linesOf(made.id)).toMatchObject([{ description: "acme case", subtotal: 50 }]);
    // both are followed by commission, and each has one history line; the new one is not "Revised"
    expect(s.commission.mock.calls.map((c) => c[0]).sort()).toEqual([made.id, s.paidOut.id].sort());
    const history = s.w.t.auditLog.filter((a) => a.action === "invoice.revised");
    expect(history.map((a) => [a.entityId, a.meta.totalAfter, a.meta.unsent ?? false])).toEqual([
      [made.id, 50, true],
      [s.paidOut.id, 200, false],
    ]);
    s.pure();
  });

  it("T3 a tobacco product is booked once, under the new invoice", async () => {
    const s = await start();
    s.w.t.product = [{ id: "p-1", tenantId: "t-1", name: "acme tin", trackedCategoryId: "cat-1" }];
    await s.save(add({ ...GOODS, productId: "p-1" }));
    const made = s.w.t.invoice.at(-1)!;
    const booked = s.ledger.settleRegulatedLedger.mock.calls.map((c) => ({
      ...c[1],
      lines: c[1].lines.filter((l: Row) => l.trackedCategoryId),
    }));
    expect(booked.filter((e) => e.lines.length).map((e) => [e.invoiceId, e.lines.length])).toEqual([
      [made.id, 1],
    ]);
    // the source is settled too, with none of its lines left
    expect(booked.map((e) => e.invoiceId)).toContain(s.paidOut.id);
  });

  it("T4 goods of 100.00: sales 400.00", async () => {
    const s = await start();
    await s.save(add({ ...GOODS, unitPrice: 100 }));
    expect([s.owes(), await s.sales()]).toEqual([600, 400]);
  });

  it("T5 goods of 100.00 taxed at 8.25%: the tax goes with them", async () => {
    const s = await start();
    await s.save(add({ ...GOODS, unitPrice: 100, taxRate: 0.0825 }));
    expect(s.owes()).toBe(608.25);
    expect(s.w.t.invoice.at(-1)).toMatchObject({ subtotal: 100, taxAmount: 8.25, total: 108.25 });
    s.pure();
  });

  it("T6 a second save with no change makes no third invoice", async () => {
    const s = await start();
    await s.save(add(GOODS));
    const count = s.w.t.invoice.length;
    const again = await s.save((l) => l);
    expect(again.goodsInvoice).toBeUndefined();
    expect(s.w.t.invoice).toHaveLength(count);
    expect([s.owes(), await s.sales()]).toEqual([550, 350]);
  });

  it("T7 already PAID: it stays PAID with its paid date, the new invoice owes 50.00", async () => {
    const s = await start();
    s.pay(s.paidOut.id, 200);
    await s.save(add(GOODS));
    expect(s.paidOut).toMatchObject({ status: "PAID", paidAt: DAY, total: 200 });
    expect(s.w.t.invoice.at(-1)).toMatchObject({ status: "SENT", total: 50 });
  });

  it("T9 a shipping fee alone moves to an invoice with no lines", async () => {
    const s = await start();
    await s.save((l) => l, { shippingFee: 10 });
    expect([s.owes(), await s.sales()]).toEqual([510, 310]);
    const made = s.w.t.invoice.at(-1)!;
    expect(made).toMatchObject({ shippingFee: 10, total: 10 });
    expect(s.linesOf(made.id)).toEqual([]);
    s.pure();
  });

  it("T9 the same with the header alone", async () => {
    const s = await start();
    const { items: _i, ...header } = s.body(s.paidOut.id, (l) => l, { shippingFee: 10 });
    const res: any = await s.svc.update(s.paidOut.id, header, BY);
    expect(res.goodsInvoice).toMatchObject({ total: 10 });
    expect([s.owes(), await s.sales()]).toEqual([510, 310]);
    s.pure();
  });

  it("T10 goods of 50.00 with a discount of 10.00: the discount goes with the goods", async () => {
    const s = await start();
    await s.save(add(GOODS), { discount: 10 });
    expect([s.owes(), await s.sales()]).toEqual([540, 340]);
    expect(s.paidOut).toMatchObject({ total: 200, discount: 0 });
  });

  it("a discount larger than the goods: the rest comes off the pay-out", async () => {
    const s = await start();
    await s.save(add(GOODS), { discount: 70 });
    expect(s.paidOut.total).toBe(180);
    expect(s.w.t.invoice.at(-1)).toMatchObject({ discount: 50, total: 0 });
  });

  it("T11 10.00 already off the pay-out, goods at 10%: tax 5.00, and What changes says the same", async () => {
    const s = await start();
    await s.save((l) => l, { discount: 10 });
    expect(s.paidOut.total).toBe(190);
    const change = add({ ...GOODS, taxRate: 0.1 });
    const shown = await s.preview(change, { discount: 10 });
    expect(shown).toMatchObject({
      totalAfter: 190,
      taxAfter: 0,
      statusAfter: "SENT",
      balanceAfter: 190,
      goodsInvoice: { total: 55, owed: 55 },
    });
    await s.save(change, { discount: 10 });
    expect(s.owes()).toBe(545);
    expect([s.paidOut.total, s.w.t.invoice.at(-1)!.taxAmount]).toEqual([190, 5]);
  });

  it("the invoice made for a shipping fee alone is saved again without lines", async () => {
    const s = await start();
    const { goodsInvoice } = await s.save((l) => l, { shippingFee: 10 });
    const alone = (shippingFee: number): any => {
      const { items: _none, ...header } = s.body(goodsInvoice.id, (l) => l, { shippingFee });
      return header;
    };
    expect(await s.svc.previewEdit(goodsInvoice.id, alone(12), BY)).toMatchObject({
      wouldRefuse: null,
      totalAfter: 12,
    });
    expect(await s.svc.update(goodsInvoice.id, alone(12), BY)).toMatchObject({ total: 12 });
    expect([s.owes(), s.linesOf(goodsInvoice.id)]).toEqual([512, []]);
    const { items: _some, ...bare } = s.body(s.paidOut.id, (l) => l);
    await expect(s.svc.previewEdit(s.paidOut.id, bare, BY)).rejects.toMatchObject({ status: 400 });
    s.w.t.invoice.find((i) => i.id === goodsInvoice.id)!.orderId = "o-1"; // an order's invoice always has lines to send
    const sent = alone(12);
    await expect(s.svc.previewEdit(goodsInvoice.id, sent, BY)).rejects.toMatchObject({
      status: 400,
    });
  });

  it("T12 the pay-out line replaced by goods: an ordinary invoice, the mark gone", async () => {
    const s = await start();
    const count = s.w.t.invoice.length;
    await s.save(() => [GOODS]);
    expect([s.owes(), await s.sales()]).toEqual([350, 350]);
    expect(s.paidOut.feeForPaymentId).toBeNull();
    expect(s.w.t.invoice).toHaveLength(count);
    s.pure();
  });

  it("T12 the pay-out line itself turned into a product: no longer a fee line", async () => {
    const s = await start();
    s.w.t.product = [{ id: "p-1", tenantId: "t-1", name: "acme tin" }];
    await s.save(([l]) => [{ ...GOODS, id: l.id, productId: "p-1" }]);
    expect(s.paidOut.feeForPaymentId).toBeNull();
    expect(s.linesOf(s.paidOut.id)).toMatchObject([{ systemKind: null, subtotal: 50 }]);
  });

  it("T14 a restored draft: the goods get their own draft; both sent owe 550.00, sales 350.00", async () => {
    const s = await start();
    s.paidOut.status = "DRAFT";
    await s.save(add(GOODS));
    const made = s.w.t.invoice.at(-1)!;
    expect(made).toMatchObject({ status: "DRAFT", total: 50 });
    expect(made.sentAt ?? null).toBeNull();
    expect(await s.sales()).toBe(300);
    made.status = s.paidOut.status = "SENT";
    expect([s.owes(), await s.sales()]).toEqual([550, 350]);
    s.pure();
  });
});

describe("money already on it", () => {
  /** Two pay-outs of 120.00 and 80.00 on the invoice, paid in full. */
  async function paidTwo(more: Row = {}) {
    const s = await start({ refunds: [{ amount: 120 }, { amount: 80, tender: "CHECK" }] });
    s.pay(s.paidOut.id, 200, { method: "CASH", checkStatus: null, ...more });
    return s;
  }
  const swap = (l: Row[]) => [l[0], { ...GOODS, unitPrice: 80 }];

  it("T8 a paid pay-out line is removed and goods added: What changes keeps the 80.00 as credit", async () => {
    const s = await paidTwo();
    expect(await s.preview(swap)).toMatchObject({
      route: "in_place",
      creditCreated: 80,
      statusAfter: "PAID",
      balanceAfter: 0,
      totalAfter: 120,
      goodsInvoice: { total: 80, owed: 80 },
    });
  });

  it.each([50, 80, 100])(
    "goods of %d.00: What changes says what this invoice and the new one become",
    async (unitPrice) => {
      const s = await paidTwo();
      const change = (l: Row[]) => [l[0], { ...GOODS, unitPrice }];
      const said: any = await s.preview(change);
      const res = await s.save(change);
      expect(said).toMatchObject({
        ...{ route: "in_place", totalBefore: 200, totalAfter: 120, subtotalAfter: 120 },
        ...{ balanceAfter: 0, statusAfter: "PAID", creditCreated: 80 },
        goodsInvoice: { total: unitPrice, owed: unitPrice },
      });
      expect([said.totalAfter, said.goodsInvoice.total]).toEqual([
        res.total,
        res.goodsInvoice.total,
      ]);
      // edited once more without the goods: one invoice, so none is named
      const again: any = await s.preview((l) => l);
      expect(again).toMatchObject({ totalBefore: 120, totalAfter: 120, balanceAfter: 0 });
      expect(again).not.toHaveProperty("goodsInvoice");
    },
  );

  it("the credit limit still counts both invoices", async () => {
    const s = await start();
    const c = s.w.t.customer.find((x) => x.id === "c-1")!;
    c.creditLimit = 549; // owes 500.00 now, 550.00 after
    expect((await s.preview(add(GOODS))).wouldRefuse).not.toBeNull();
    c.creditLimit = 550;
    expect(await s.preview(add(GOODS))).toMatchObject({ wouldRefuse: null, totalAfter: 200 });
  });

  it("T8 saved: 120.00 paid, 80.00 kept as credit, the new invoice owes 80.00", async () => {
    const s = await paidTwo();
    const res = await s.save(swap);
    expect(res).toMatchObject({ total: 120, status: "PAID", goodsInvoice: { total: 80 } });
    expect(res.invoicesRestated).toMatchObject([{ creditCreated: 80 }]);
    expect([s.owes(), await s.sales()]).toEqual([380, 380]);
    s.pure();
  });

  it("paid with the customer's credit: 80.00 of it is free again, the new invoice owes 80.00", async () => {
    const s = await paidTwo({ method: "ADVANCE", advancePaymentId: "ap-2" });
    const used: Row = { id: "ap-2", tenantId: "t-1", customerId: "c-1", amount: 200, balance: 0 };
    s.w.t.advancePayment.push(used);
    expect(await s.preview(swap)).toMatchObject({ creditReturned: 80, statusAfter: "PAID" });
    const res = await s.save(swap);
    expect(res).toMatchObject({ total: 120, status: "PAID", goodsInvoice: { total: 80 } });
    expect(res.invoicesRestated).toMatchObject([{ creditReturned: 80 }]);
    expect([s.owes(), used.balance]).toEqual([380, 80]);
  });
});

describe("a payment that hasn't cleared yet", () => {
  const swap = (l: Row[]) => [l[0], { ...GOODS, unitPrice: 80 }];
  /** Pay-outs of 120.00 and 80.00: `paid` in cash and a check of `waiting` still to clear. */
  async function waitingOn(paid: number, waiting: number) {
    const s = await start({ refunds: [{ amount: 120 }, { amount: 80, tender: "CHECK" }] });
    if (paid) s.pay(s.paidOut.id, paid, { method: "CASH", checkStatus: null });
    const check = s.pay(s.paidOut.id, waiting, { status: "DRAFT" });
    s.paidOut.status = paid >= 200 ? "PAID" : paid ? "PARTIAL" : "SENT";
    const kept = () =>
      s.w.t.advancePayment.filter((a) => a.id !== "ap-1").reduce((x, a) => x + a.balance, 0);
    /** What the screens add up (no invoice below 0.00) and the credit beside it, without the 300.00 invoice. */
    const says = () => {
      const due = s.w.t.invoice
        .filter((i) => i.id !== "inv-a")
        .map((i) => {
          const payments = s.w.t.invoicePayment.filter((p) => p.invoiceId === i.id);
          return classifyInvoiceBalance({ ...i, payments } as any, DAY).balanceDue;
        });
      return { due, credit: kept() };
    };
    const clear = () =>
      s.svc.updatePayment(
        s.paidOut.id,
        check.id,
        { amount: waiting, method: "CHECK", status: "PAID" } as any,
        { user: BY } as any,
      ) as Promise<any>;
    return { ...s, says, clear };
  }

  it.each([
    // paid, waiting, before, after the save, after the check clears
    [120, 80, [80], { due: [0, 80], credit: 0 }, { due: [0, 80], credit: 80 }],
    [200, 50, [0], { due: [0, 80], credit: 80 }, { due: [0, 80], credit: 130 }],
    [0, 200, [200], { due: [120, 80], credit: 0 }, { due: [0, 80], credit: 80 }],
  ])("%d.00 paid, %d.00 to clear: right before, after and once clear", async (...row) => {
    const [paid, waiting, before, saved, cleared] = row;
    const s = await waitingOn(paid, waiting);
    expect(s.says()).toEqual({ due: before, credit: 0 });
    expect(await s.preview(swap)).toMatchObject({ wouldRefuse: null });
    expect(await s.save(swap)).toMatchObject({ total: 120, goodsInvoice: { total: 80 } });
    expect(s.says()).toEqual(saved);

    const stored = JSON.stringify(s.w.t);
    await s.save((l) => l); // the same page saved again, nothing changed
    expect(JSON.stringify(s.w.t)).toBe(stored);

    const done = await s.clear();
    expect(done).toMatchObject({ status: "PAID" });
    expect(s.says()).toEqual(cleared);
    s.pure();
  });

  it("a shipping fee sent alone is saved too, on its own invoice", async () => {
    const s = await waitingOn(120, 80);
    const sent = {
      expectedUpdatedAt: s.body(s.paidOut.id, (l) => l).expectedUpdatedAt,
      shippingFee: 10,
    };
    const res: any = await s.svc.update(s.paidOut.id, sent as any, BY);
    expect(res).toMatchObject({ total: 200, goodsInvoice: { total: 10 } });
    expect(s.says()).toEqual({ due: [80, 10], credit: 0 });
  });

  it("with no pay-out line left it is an ordinary invoice, which waits for the payment as before", async () => {
    const s = await waitingOn(0, 200);
    await expect(s.save(() => [GOODS])).rejects.toMatchObject({
      response: { reason: "PENDING_PAYMENT" },
    });
  });

  it("a payment raised while it clears is held to the invoice, as before", async () => {
    const s = await waitingOn(120, 80);
    await s.save(swap);
    await expect(
      s.svc.updatePayment(
        s.paidOut.id,
        s.w.t.invoicePayment.at(-1)!.id,
        { amount: 90, method: "CHECK", status: "PAID" } as any,
        { user: BY } as any,
      ),
    ).rejects.toMatchObject({ response: { code: "UNCONFIRMED_PAYMENT_SUPERSEDED" } });
  });
});

describe("the answer was lost and the same save is sent again", () => {
  const goodsOf = (s: Awaited<ReturnType<typeof start>>) =>
    s.w.t.invoice.filter((i) => !i.feeForPaymentId && i.id !== "inv-a");

  it.each([
    ["goods", add(GOODS), {}, 50],
    ["shipping alone", (l: Row[]) => l, { shippingFee: 10 }, 10],
  ])("%s: the same answer, nothing written", async (_n, change, header, total) => {
    const s = await start();
    const sent = s.body(s.paidOut.id, change, header);
    const first: any = await s.svc.update(s.paidOut.id, sent, BY);
    const stored = JSON.stringify(s.w.t);
    const again: any = await s.svc.update(s.paidOut.id, sent, BY);
    expect(again.goodsInvoice).toMatchObject(first.goodsInvoice);
    expect(again).toMatchObject({ id: s.paidOut.id, total: 200 });
    expect(JSON.stringify(s.w.t)).toBe(stored);
    expect(goodsOf(s)).toMatchObject([{ total }]);
  });

  it("someone else's save, or other goods, from the same old page is asked to reload", async () => {
    const s = await start();
    const sent = s.body(s.paidOut.id, add(GOODS));
    await s.svc.update(s.paidOut.id, sent, BY);
    const stale = { response: { code: "INVOICE_STALE" } };
    const other = { ...sent, items: [...sent.items, GOODS] };
    await expect(s.svc.update(s.paidOut.id, other, BY)).rejects.toMatchObject(stale);
    const her = { ...BY, sub: "user-2" };
    await expect(s.svc.update(s.paidOut.id, sent, her)).rejects.toMatchObject(stale);
    expect(goodsOf(s)).toHaveLength(1);
  });

  it("the same goods added again from the current page are a second invoice", async () => {
    const s = await start();
    await s.save(add(GOODS));
    await s.save(add(GOODS));
    expect(goodsOf(s)).toHaveLength(2);
  });
});

describe("a copy and a delete", () => {
  it("T15 a duplicate sent: owes 700.00, sales stay 300.00", async () => {
    const s = await start();
    const copy: any = await s.svc.duplicate(s.paidOut.id, BY);
    s.w.t.invoice.find((i) => i.id === copy.id)!.status = "SENT";
    expect([s.owes(), await s.sales()]).toEqual([700, 300]);
  });

  it("a returned-check fee's copy still carries no link", async () => {
    const s = await start();
    const res = await s.bounceWithFee(s.paidOut.id, s.pay(s.paidOut.id, 200).id);
    const copy: any = await s.svc.duplicate(res.feeInvoice.id, BY);
    expect(copy.feeForPaymentId ?? null).toBeNull();
  });
});
