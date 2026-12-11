/**
 * W-1797 (real Postgres): the payment doors on a WRITTEN_OFF invoice. Fixture (the lead's live repro): a 100.00
 * invoice, a 40.00 CHECK, 60.00 written off. After a refusal the two readers still agree (events 60.00, confirmed
 * balance 60.00); after an ACKNOWLEDGED bank-fact click (owner box 1 (a)) the returned money joins the write-off
 * (events 100.00, balance 100.00). Master: the click succeeds and the readers disagree (events 60.00, balance 100.00).
 * W-1903: a bank fee on that bounce is billed on its own issued invoice to the same customer (the written-off invoice
 * never carries it); on any other status the fee stays a line on the invoice, as before.
 *
 * Runs only under the DB lane; every tenant is a throwaway `qa-w1797-*` slug (assertTestTenant).
 */
import { Logger } from "@nestjs/common";
import { describeDb } from "../common/testing/db-spec";
import { CustomersService } from "../customers/customers.service";
import * as checkBounce from "./check-bounce";
import { freezeDraftIssueUnits } from "./invoice-display-unit";
import { buildWrittenOffWorld } from "../../test/written-off-db-harness";
import {
  OPEN_BALANCE_INVOICE_SELECT,
  OPEN_BALANCE_INVOICE_WHERE,
} from "../customers/open-balance-basis";
import { statementOutstandingAmount } from "../customers/customer-statement";

describeDb("W-1797: payment doors on a WRITTEN_OFF invoice", () => {
  let w: Awaited<ReturnType<typeof buildWrittenOffWorld>>;
  beforeAll(async () => {
    w = await buildWrittenOffWorld("invoice-payments.written-off.db.spec.ts");
  });
  afterAll(async () => {
    await w?.cleanup();
  });

  /** 100.00 invoice, a 40.00 CHECK paid, 60.00 written off. */
  async function fixture(label: string, o: { total?: number; tax?: number } = {}) {
    const s = await w.seed(label);
    const { invoice } = await s.invoiceWithOrder(o.total ?? 100, o.tax ?? 0, "PARTIAL");
    const check = await s.pay(invoice.id, 40, "CHECK");
    await s.writeOff(invoice.id);
    /** The two readers: the event ledger and the confirmed balance. */
    const ledger = async () => {
      const inv = await w.prisma.invoice.findUnique({
        where: { id: invoice.id },
        include: { payments: true },
      });
      const paid = inv!.payments
        .filter((p) => p.status === "PAID")
        .reduce((a, p) => a + Number(p.amount), 0);
      return {
        events: await s.events(invoice.id),
        balance: Math.round((Number(inv!.total) - paid) * 100) / 100,
        total: Number(inv!.total),
        status: inv!.status,
      };
    };
    const payment = () => w.prisma.invoicePayment.findUnique({ where: { id: check.id } });
    return { s, invoice, check, ledger, payment };
  }
  const LOCKED = "INVOICE_WRITTEN_OFF_LOCKED";

  it("1. payment void on a WRITTEN_OFF invoice is refused without the confirm flag", async () => {
    const f = await fixture("t1");
    const r = await f.s.refusal(
      f.s.run(() => w.invoices.voidPayment(f.invoice.id, f.check.id, f.s.jwt)),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({
      code: LOCKED,
      door: "payment-void",
      invoiceNumber: f.invoice.invoiceNumber,
      amount: 40,
    });
    expect((await f.payment())?.status).toBe("PAID");
    expect(await f.ledger()).toMatchObject({ events: 60, balance: 60 });
  }, 60_000);

  it("1a. acknowledged: the payment is VOID and the 40.00 joins the write-off (events 100.00 = balance 100.00)", async () => {
    const f = await fixture("t1a");
    await f.s.run(() =>
      w.invoices.voidPayment(f.invoice.id, f.check.id, f.s.jwt, { ackWriteOffGrow: true }),
    );
    expect((await f.payment())?.status).toBe("VOID");
    expect(await f.ledger()).toMatchObject({ events: 100, balance: 100, status: "WRITTEN_OFF" });
    const ev = await w.prisma.invoiceWriteOffEvent.findMany({
      where: { invoiceId: f.invoice.id },
      orderBy: { createdAt: "asc" },
    });
    expect(ev.map((e) => Number(e.amount))).toEqual([60, 40]);
    expect(ev[1]).toMatchObject({ kind: "WRITE_OFF", reason: "Payment returned after write-off" });
  }, 60_000);

  it("1b. acknowledged on a taxed invoice: pre-tax parts add to the whole to the cent", async () => {
    const f = await fixture("t1b", { total: 107, tax: 7 });
    await f.s.run(() =>
      w.invoices.voidPayment(f.invoice.id, f.check.id, f.s.jwt, { ackWriteOffGrow: true }),
    );
    expect(await f.ledger()).toMatchObject({ events: 107, balance: 107 });
    const ev = await w.prisma.invoiceWriteOffEvent.findMany({ where: { invoiceId: f.invoice.id } });
    expect(ev.reduce((a, e) => a + Number(e.preTax), 0)).toBeCloseTo(100, 2);
  }, 60_000);

  it("1c. a legacy row with no events is refused even when acknowledged", async () => {
    const s = await w.seed("t1c");
    const { invoice } = await s.invoiceWithOrder(100, 0, "WRITTEN_OFF");
    const check = await s.pay(invoice.id, 40, "CHECK");
    const r = await s.refusal(
      s.run(() => w.invoices.voidPayment(invoice.id, check.id, s.jwt, { ackWriteOffGrow: true })),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "payment-void" });
    expect((await w.prisma.invoicePayment.findUnique({ where: { id: check.id } }))?.status).toBe(
      "PAID",
    );
  }, 60_000);

  it("1d. an applied credit or advance row is an internal move: refused even when acknowledged", async () => {
    const s = await w.seed("t1d");
    const { invoice } = await s.invoiceWithOrder(100, 0, "PARTIAL");
    const adv = await s.pay(invoice.id, 40, "ADVANCE");
    await s.writeOff(invoice.id);
    const r = await s.refusal(
      s.run(() => w.invoices.voidPayment(invoice.id, adv.id, s.jwt, { ackWriteOffGrow: true })),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "payment-void" });
    expect(await s.events(invoice.id)).toBe(60);
  }, 60_000);

  it("2. deletePayment on a WRITTEN_OFF invoice is refused; acknowledged it grows the write-off", async () => {
    const f = await fixture("t2");
    const r = await f.s.refusal(
      f.s.run(() => w.invoices.deletePayment(f.invoice.id, f.check.id, f.s.jwt)),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "payment-delete" });
    expect(await f.ledger()).toMatchObject({ events: 60, balance: 60 });
    await f.s.run(() =>
      w.invoices.deletePayment(f.invoice.id, f.check.id, f.s.jwt, { ackWriteOffGrow: true }),
    );
    expect(await f.ledger()).toMatchObject({ events: 100, balance: 100 });
  }, 60_000);

  /** The INVOICE number sequence's position for a tenant: a refusal must leave it where it was (no burned number). */
  const seqOf = async (tenantId: string) =>
    (await w.prisma.numberingSequence.findMany({ where: { tenantId, docType: "INVOICE" } })).reduce(
      (a, r) => a + r.nextNumber,
      0,
    );
  /** Every invoice that bills this payment's bounce fee (the link column on the invoice side). */
  const feeInvoices = (paymentId: string) =>
    w.prisma.invoice.findMany({ where: { feeForPaymentId: paymentId }, include: { items: true } });

  it("3. un-acknowledged bounce with a fee asks for the confirm (door bounce, the amount), writes nothing", async () => {
    const f = await fixture("t3");
    const before = await seqOf(f.s.tenantId);
    const r = await f.s.refusal(
      f.s.run(() =>
        w.invoices.setCheckStatus(
          f.invoice.id,
          f.check.id,
          { status: "BOUNCED", nsfFeeAmount: 25 } as any,
          f.s.jwt,
        ),
      ),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "bounce", amount: 40 });
    expect(await f.ledger()).toMatchObject({ events: 60, balance: 60, total: 100 });
    expect((await f.payment())?.status).toBe("PAID");
    expect(await w.prisma.invoiceItem.count({ where: { invoiceId: f.invoice.id } })).toBe(0);
    expect(await feeInvoices(f.check.id)).toHaveLength(0);
    expect(await seqOf(f.s.tenantId)).toBe(before);
  }, 60_000);

  it("3a. acknowledged bounce: payment VOID, events 100.00 = balance 100.00, total unchanged, still WRITTEN_OFF", async () => {
    const f = await fixture("t3a");
    await f.s.run(() =>
      w.invoices.setCheckStatus(
        f.invoice.id,
        f.check.id,
        { status: "BOUNCED", ackWriteOffGrow: true } as any,
        f.s.jwt,
      ),
    );
    expect((await f.payment())?.status).toBe("VOID");
    expect(await f.ledger()).toMatchObject({
      events: 100,
      balance: 100,
      total: 100,
      status: "WRITTEN_OFF",
    });
  }, 60_000);

  const bounceWithFee = (f: Awaited<ReturnType<typeof fixture>>, fee = 25) =>
    f.s.run(() =>
      w.invoices.setCheckStatus(
        f.invoice.id,
        f.check.id,
        { status: "BOUNCED", nsfFeeAmount: fee, ackWriteOffGrow: true } as any,
        f.s.jwt,
      ),
    );

  it("3b. acknowledged bounce with a 25.00 fee bills one SENT fee invoice linked both ways", async () => {
    const f = await fixture("t3b");
    const send = jest.spyOn(w.invoices, "send");
    let res: any;
    try {
      res = await bounceWithFee(f);
    } finally {
      send.mockRestore();
    }
    const p = await f.payment();
    expect(p).toMatchObject({ status: "VOID", checkStatus: "BOUNCED" });
    expect(Number(p?.nsfFeeAmount)).toBe(25);
    const fees = await feeInvoices(f.check.id);
    expect(fees).toHaveLength(1);
    const fee = fees[0];
    expect(p?.nsfFeeInvoiceId).toBe(fee.id);
    expect(res.feeInvoice).toMatchObject({ id: fee.id, invoiceNumber: fee.invoiceNumber });
    expect(fee).toMatchObject({
      customerId: f.s.customer.id,
      tenantId: f.s.tenantId,
      orderId: null,
      status: "SENT",
      feeForPaymentId: f.check.id,
    });
    expect(fee.sentAt).not.toBeNull();
    expect([Number(fee.subtotal), Number(fee.taxAmount), Number(fee.total)]).toEqual([25, 0, 25]);
    expect(fee.items).toHaveLength(1);
    expect(fee.items[0].systemKind).toBe("NSF_FEE");
    expect(Number(fee.items[0].qty)).toBe(1);
    expect([Number(fee.items[0].taxRate), Number(fee.items[0].subtotal)]).toEqual([0, 25]);
    // the written-off invoice is untouched: the returned 40.00 joined its write-off, the fee did not
    expect(await f.ledger()).toMatchObject({
      events: 100,
      balance: 100,
      total: 100,
      status: "WRITTEN_OFF",
    });
    expect(await w.prisma.invoiceItem.count({ where: { invoiceId: f.invoice.id } })).toBe(0);
    expect(send).not.toHaveBeenCalled(); // no send(): no notice, no email, no credit sweep
  }, 60_000);

  /** The customer's open balance on the statement's own basis. */
  const openBalance = async (tenantId: string, customerId: string) =>
    statementOutstandingAmount(
      await w.prisma.invoice.findMany({
        where: { tenantId, customerId, ...OPEN_BALANCE_INVOICE_WHERE },
        select: OPEN_BALANCE_INVOICE_SELECT,
      }),
      null,
    );

  it("3d. the open balance rises by 25.00 and an open credit memo stays unapplied", async () => {
    const f = await fixture("t3d");
    const memo = await w.prisma.creditNote.create({
      data: {
        tenantId: f.s.tenantId,
        customerId: f.s.customer.id,
        creditNoteNumber: `CN-W1903-${f.s.tenantId.slice(0, 8)}`,
        amount: 30,
        status: "ISSUED",
      },
    });
    const before = await openBalance(f.s.tenantId, f.s.customer.id);
    await bounceWithFee(f);
    expect(
      Math.round((await openBalance(f.s.tenantId, f.s.customer.id)) * 100 - before * 100),
    ).toBe(2500);
    const after = await w.prisma.creditNote.findUnique({ where: { id: memo.id } });
    expect(Number(after?.amountUsed)).toBe(0);
    const [fee] = await feeInvoices(f.check.id);
    expect(await w.prisma.invoicePayment.count({ where: { invoiceId: fee.id } })).toBe(0);
  }, 60_000);

  it("3e. a credit-enforced tenant with the customer over the limit still bills the fee (no credit gate)", async () => {
    const f = await fixture("t3e");
    await w.prisma.customer.update({ where: { id: f.s.customer.id }, data: { creditLimit: 10 } });
    await w.prisma.systemConfig.create({
      data: { tenantId: f.s.tenantId, key: "credit_limit.enforce_new_orders", value: "true" },
    });
    await f.s.invoiceWithOrder(500, 0, "SENT"); // the customer owes far over a 10.00 limit
    const res = await bounceWithFee(f);
    expect(res.success).toBe(true);
    const fees = await feeInvoices(f.check.id);
    expect(fees).toHaveLength(1);
    expect(fees[0].status).toBe("SENT");
  }, 60_000);

  it("3f. a tax-exempt and a taxed customer both get tax 0.00 and total 25.00 on the fee invoice", async () => {
    const exempt = await fixture("t3fx");
    await w.prisma.customer.update({
      where: { id: exempt.s.customer.id },
      data: { isTaxExempt: true },
    });
    const taxed = await fixture("t3ft", { total: 107, tax: 7 });
    await w.prisma.customer.update({
      where: { id: taxed.s.customer.id },
      data: { isTaxExempt: false },
    });
    for (const f of [exempt, taxed]) {
      await bounceWithFee(f);
      const [fee] = await feeInvoices(f.check.id);
      expect([Number(fee.taxAmount), Number(fee.total)]).toEqual([0, 25]);
    }
  }, 60_000);

  it("3g. a deleted, walk-in or supplier-only customer keeps the refusal (bounce-fee) and burns no number", async () => {
    const variants: Array<[string, Record<string, unknown>]> = [
      ["deleted", { deletedAt: new Date() }],
      ["walkin", { isWalkIn: true }],
      ["supplier", { supplierOnly: true }],
    ];
    for (const [label, data] of variants) {
      const f = await fixture(`t3g-${label}`);
      await w.prisma.customer.update({ where: { id: f.s.customer.id }, data });
      const before = await seqOf(f.s.tenantId);
      const r = await f.s.refusal(bounceWithFee(f));
      expect([label, r.status, r.body?.door]).toEqual([label, 409, "bounce-fee"]);
      expect(r.body).toMatchObject({ code: LOCKED });
      expect([label, (await f.payment())?.status]).toEqual([label, "PAID"]);
      expect(await feeInvoices(f.check.id)).toHaveLength(0);
      expect(await seqOf(f.s.tenantId)).toBe(before);
    }
  }, 120_000);

  it("3h. an unsound ledger (events differ from the balance), acknowledged, with a fee asks the bounce door and burns no number", async () => {
    const s = await w.seed("t3h");
    const { invoice } = await s.invoiceWithOrder(100, 0, "WRITTEN_OFF"); // legacy row: no write-off events
    const check = await s.pay(invoice.id, 40, "CHECK");
    const before = await seqOf(s.tenantId);
    const r = await s.refusal(
      s.run(() =>
        w.invoices.setCheckStatus(
          invoice.id,
          check.id,
          { status: "BOUNCED", nsfFeeAmount: 25, ackWriteOffGrow: true } as any,
          s.jwt,
        ),
      ),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "bounce" });
    expect((await w.prisma.invoicePayment.findUnique({ where: { id: check.id } }))?.status).toBe(
      "PAID",
    );
    expect(await feeInvoices(check.id)).toHaveLength(0);
    expect(await seqOf(s.tenantId)).toBe(before);
  }, 60_000);

  it("3i. two concurrent acknowledged bounces with a fee on one payment: one wins, one is refused, one fee invoice", async () => {
    const f = await fixture("t3i");
    const settled = await Promise.allSettled([bounceWithFee(f), bounceWithFee(f)]);
    const ok = settled.filter((x) => x.status === "fulfilled");
    const bad = settled.filter((x) => x.status === "rejected") as PromiseRejectedResult[];
    expect([ok.length, bad.length]).toEqual([1, 1]);
    expect(bad[0].reason?.getStatus?.()).toBe(400);
    expect(String(bad[0].reason?.message)).toContain("Payment is voided");
    const fees = await feeInvoices(f.check.id);
    expect(fees).toHaveLength(1);
    // one link, no orphan: the payment points at that one invoice, and the customer holds no other fee invoice
    expect((await f.payment())?.nsfFeeInvoiceId).toBe(fees[0].id);
    const customerFeeInvoices = await w.prisma.invoice.count({
      where: { customerId: f.invoice.customerId, feeForPaymentId: { not: null } },
    });
    expect(customerFeeInvoices).toBe(1);
    // numbers: the winner's, plus at most the loser's (reserved off the transaction before the race was lost): a gap of 0 or 1
    const minted = Number(fees[0].invoiceNumber.match(/(\d+)$/)?.[1]);
    const gap = (await seqOf(f.s.tenantId)) - minted - 1;
    expect([0, 1]).toContain(gap);
  }, 60_000);

  it("3i2. replay: a second acknowledgement of the same bounce mints no number and writes nothing", async () => {
    const f = await fixture("t3i2");
    await bounceWithFee(f);
    const [fee] = await feeInvoices(f.check.id);
    const seqAfterFirst = await seqOf(f.s.tenantId);
    const itemsBefore = await w.prisma.invoiceItem.count({ where: { invoiceId: f.invoice.id } });
    const r = await f.s.refusal(f.s.run(() => bounceWithFee(f)));
    expect(r.status).toBe(400);
    expect(String(r.body?.message)).toContain("Payment is voided");
    expect(await seqOf(f.s.tenantId)).toBe(seqAfterFirst); // the plan saw a voided payment: no number reserved
    expect(await feeInvoices(f.check.id)).toHaveLength(1);
    expect((await f.payment())?.nsfFeeInvoiceId).toBe(fee.id);
    expect(await w.prisma.invoiceItem.count({ where: { invoiceId: f.invoice.id } })).toBe(
      itemsBefore,
    );
  }, 60_000);

  it("3i3. a race lost AFTER the number was reserved burns exactly that one number and writes nothing", async () => {
    const f = await fixture("t3i3");
    const before = await seqOf(f.s.tenantId);
    // the other click wins between the plan's reservation and the transaction: void the check right after the number is minted
    const mintOne = w.invoices.nextInvoiceNumber.bind(w.invoices);
    const mint = jest.spyOn(w.invoices, "nextInvoiceNumber").mockImplementationOnce(async () => {
      const n = await mintOne();
      await w.prisma.invoicePayment.update({
        where: { id: f.check.id },
        data: { status: "VOID", checkStatus: "BOUNCED" },
      });
      return n;
    });
    let r: any;
    try {
      r = await f.s.refusal(f.s.run(() => bounceWithFee(f)));
    } finally {
      mint.mockRestore();
    }
    expect(r.status).toBe(400);
    expect(await feeInvoices(f.check.id)).toHaveLength(0);
    expect((await f.payment())?.nsfFeeInvoiceId).toBeNull();
    // the number is reserved outside the transaction, so it is NOT restored: one number consumed, no invoice carries it (a gap)
    expect(await seqOf(f.s.tenantId)).toBeGreaterThan(before);
  }, 60_000);

  /** Run `hook` after the fee plan has reserved its number and before the bounce's transaction opens (a true race). */
  const afterPlan = (hook: () => Promise<unknown>) => {
    const real = checkBounce.runCheckStatusTx;
    return jest
      .spyOn(checkBounce, "runCheckStatusTx")
      .mockImplementationOnce(async (...a: Parameters<typeof real>) => {
        await hook();
        return real(...a);
      });
  };

  // ── W-1903 round 2: a refusal staff can retry burns no number (only a true race after the pre-check may) ──────────
  it("3n. a closed till window refused three times leaves the INVOICE number counter where it was", async () => {
    const f = await fixture("t3n");
    const { orderId } = (await w.prisma.invoice.findUnique({ where: { id: f.invoice.id } }))!;
    await w.prisma.order.update({
      where: { id: orderId! },
      data: { counterSale: true, fulfillPath: "PICKUP" },
    });
    const MIN = 60_000;
    await w.prisma.invoicePayment.update({
      where: { id: f.check.id },
      data: { paidAt: new Date(Date.now() - 120 * MIN) },
    });
    await w.prisma.counterDayClose.create({
      data: {
        tenantId: f.s.tenantId,
        registerKey: "main",
        day: new Date(),
        zone: "UTC",
        windowStart: new Date(Date.now() - 180 * MIN),
        windowEnd: new Date(Date.now() - 60 * MIN),
        closedAt: new Date(Date.now() - 60 * MIN),
        expectedCash: 0,
        countedCash: 0,
        variance: 0,
        denominations: [],
        totals: {},
      },
    });
    const before = await seqOf(f.s.tenantId);
    for (let i = 0; i < 3; i++) {
      const r = await f.s.refusal(bounceWithFee(f));
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: "COUNTER_SALE_DAY_CLOSED" });
    }
    expect(await seqOf(f.s.tenantId)).toBe(before);
    expect((await f.payment())?.status).toBe("PAID");
    expect(await feeInvoices(f.check.id)).toHaveLength(0);
  }, 60_000);

  it("3o. a kept-credit refusal (the receipt's rows span two customers) burns no number", async () => {
    const f = await fixture("t3o");
    const other = await f.s.newCustomer("t3o-other");
    const elsewhere = await w.prisma.invoice.create({
      data: {
        tenantId: f.s.tenantId,
        customerId: other.id,
        invoiceNumber: `INV-W1903-3o-${f.s.tenantId.slice(0, 8)}`,
        status: "SENT",
        subtotal: 10,
        taxAmount: 0,
        total: 10,
      },
    });
    await f.s.pay(elsewhere.id, 10, "CASH", { paymentGroupId: "grp-w1903-3o" });
    await w.prisma.invoicePayment.update({
      where: { id: f.check.id },
      data: { paymentGroupId: "grp-w1903-3o" },
    });
    const before = await seqOf(f.s.tenantId);
    const r = await f.s.refusal(bounceWithFee(f));
    expect(r.status).toBe(400);
    expect(String(r.body?.message)).toContain("more than one customer");
    expect(await seqOf(f.s.tenantId)).toBe(before);
    expect((await f.payment())?.status).toBe("PAID");
    expect(await feeInvoices(f.check.id)).toHaveLength(0);
  }, 60_000);

  it("3p. a check already marked BOUNCED cannot move to BOUNCED, and the refusal burns no number", async () => {
    const f = await fixture("t3p");
    await w.prisma.invoicePayment.update({
      where: { id: f.check.id },
      data: { checkStatus: "BOUNCED" }, // legacy row: bounced status, payment still PAID
    });
    const before = await seqOf(f.s.tenantId);
    const r = await f.s.refusal(bounceWithFee(f));
    expect(r.status).toBe(400);
    expect(String(r.body?.message)).toContain("Cannot move check from BOUNCED to BOUNCED");
    expect(await seqOf(f.s.tenantId)).toBe(before);
    expect(await feeInvoices(f.check.id)).toHaveLength(0);
  }, 60_000);

  it("3q. a customer merge between the plan and the lock refuses cleanly, and the retry bills the surviving customer", async () => {
    const f = await fixture("t3q");
    const survivor = await f.s.newCustomer("t3q-survivor");
    await w.prisma.customer.update({
      where: { id: survivor.id },
      data: { defaultPaymentTerms: "Net 15" },
    });
    await w.prisma.tenantConfig.create({
      data: { tenantId: f.s.tenantId, invoiceTerms: "Fee terms text" },
    });
    const customers: CustomersService = Object.assign(Object.create(CustomersService.prototype), {
      prisma: w.prisma,
      logger: new Logger("w1903-customers"),
    });
    const before = await seqOf(f.s.tenantId);
    const spy = afterPlan(() =>
      f.s.run(() => customers.mergeCustomers(survivor.id, f.invoice.customerId)),
    );
    let r: any;
    try {
      r = await f.s.refusal(bounceWithFee(f));
    } finally {
      spy.mockRestore();
    }
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "INVOICE_CHANGED_CONCURRENTLY" });
    expect(await feeInvoices(f.check.id)).toHaveLength(0);
    expect((await f.payment())?.status).toBe("PAID");
    expect((await f.payment())?.nsfFeeInvoiceId).toBeNull();
    expect(await w.prisma.invoice.count({ where: { tenantId: f.s.tenantId } })).toBe(1);
    // the plan had reserved its number before the merge: a true race, the one case that burns one (never two)
    const afterRace = await seqOf(f.s.tenantId);
    expect(afterRace).toBeGreaterThan(before);
    // the staff's retry plans again and bills the SURVIVING customer, on its own terms, with the link set;
    // the seeded operator's user row was the merged customer's login and went with it, so a fresh operator acts
    const op = await w.prisma.user.create({
      data: {
        email: `t3q-op-${f.s.tenantId}@example.invalid`,
        username: `t3q-op-${f.s.tenantId}`,
        role: "OPERATOR",
        tenantId: f.s.tenantId,
      },
    });
    await f.s.run(() =>
      w.invoices.setCheckStatus(
        f.invoice.id,
        f.check.id,
        { status: "BOUNCED", nsfFeeAmount: 25, ackWriteOffGrow: true } as any,
        { ...f.s.jwt, sub: op.id },
      ),
    );
    const fees = await feeInvoices(f.check.id);
    expect(fees).toHaveLength(1);
    expect(fees[0].customerId).toBe(survivor.id);
    expect(fees[0].paymentTermsLabel).toBe("Net 15");
    expect(fees[0].terms).toBe("Fee terms text");
    expect((await f.payment())?.nsfFeeInvoiceId).toBe(fees[0].id);
    expect(await seqOf(f.s.tenantId)).toBe(afterRace + 1); // exactly one more number, the one it bills
  }, 90_000);

  it("3r. R4(d): the invoice is written off between the plan and the lock: 409 INVOICE_CHANGED_CONCURRENTLY, no number", async () => {
    const s = await w.seed("t3r");
    const { invoice } = await s.invoiceWithOrder(100, 0, "PARTIAL");
    const check = await s.pay(invoice.id, 40, "CHECK");
    const before = await seqOf(s.tenantId);
    const spy = afterPlan(() => s.writeOff(invoice.id)); // the plan saw PARTIAL: no number, no plan
    let r: any;
    try {
      r = await s.refusal(
        s.run(() =>
          w.invoices.setCheckStatus(
            invoice.id,
            check.id,
            { status: "BOUNCED", nsfFeeAmount: 25, ackWriteOffGrow: true } as any,
            s.jwt,
          ),
        ),
      );
    } finally {
      spy.mockRestore();
    }
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: "INVOICE_CHANGED_CONCURRENTLY" });
    expect((await w.prisma.invoicePayment.findUnique({ where: { id: check.id } }))?.status).toBe(
      "PAID",
    );
    expect(await feeInvoices(check.id)).toHaveLength(0);
    expect(await seqOf(s.tenantId)).toBe(before);
  }, 60_000);

  it("3s. R4(g): the invoice leaves WRITTEN_OFF between the plan and the lock: the fee falls to the in-invoice line", async () => {
    const f = await fixture("t3s");
    const before = await seqOf(f.s.tenantId);
    const spy = afterPlan(() =>
      w.prisma.invoice.update({ where: { id: f.invoice.id }, data: { status: "PARTIAL" } }),
    );
    try {
      await bounceWithFee(f);
    } finally {
      spy.mockRestore();
    }
    expect(await feeInvoices(f.check.id)).toHaveLength(0);
    const p = await f.payment();
    expect([p?.status, p?.nsfFeeInvoiceId]).toEqual(["VOID", null]);
    const inv = await w.prisma.invoice.findUnique({
      where: { id: f.invoice.id },
      include: { items: true },
    });
    expect(inv?.items.filter((i) => i.systemKind === "NSF_FEE")).toHaveLength(1);
    expect(Number(inv?.total)).toBe(125);
    // the number the plan reserved is the accepted gap
    expect(await seqOf(f.s.tenantId)).toBeGreaterThan(before);
  }, 60_000);

  it("3t. a blank tenant terms value gives a fee invoice with null terms (newInvoiceText, as create() does with a blank terms field)", async () => {
    for (const blank of ["", "   "]) {
      const f = await fixture(`t3t${blank.length}`);
      await w.prisma.tenantConfig.create({
        data: { tenantId: f.s.tenantId, invoiceTerms: blank },
      });
      await bounceWithFee(f);
      const [fee] = await feeInvoices(f.check.id);
      expect(fee.terms).toBeNull();
    }
  }, 90_000);

  it("3v. R8: the raw issue needs neither the display-unit freeze nor the base-label write: they write nothing on the fee line", async () => {
    const f = await fixture("t3v");
    await bounceWithFee(f);
    const [fee] = await feeInvoices(f.check.id);
    const line = (await w.prisma.invoiceItem.findMany({ where: { invoiceId: fee.id } }))[0];
    expect(line.productId).toBeNull();
    await freezeDraftIssueUnits(w.prisma, w.prisma, { id: fee.id, tenantId: f.s.tenantId }, null);
    const after = (await w.prisma.invoiceItem.findMany({ where: { invoiceId: fee.id } }))[0];
    expect([after.invoiceUnitLabel, after.invoiceUnitFactor, after.baseLabel]).toEqual([
      null,
      null,
      null,
    ]);
  }, 60_000);

  it("3j. a retried transaction reuses the reserved number (one number, not two)", async () => {
    const f = await fixture("t3j");
    const sync = (w.invoices as any).commissionEngine.syncInvoiceCommissionSafe as jest.Mock;
    let calls = 0;
    sync.mockRejectedValueOnce(Object.assign(new Error("write conflict"), { code: "P2034" }));
    try {
      await bounceWithFee(f);
      calls = sync.mock.calls.length;
    } finally {
      sync.mockReset();
      sync.mockResolvedValue(undefined);
    }
    expect(calls).toBeGreaterThanOrEqual(3); // the written-off invoice's sync failed once, then both ran on the retry
    expect(await feeInvoices(f.check.id)).toHaveLength(1);
    // one number reserved: the sequence stands one past the fee invoice's own number (a re-reserve on the retry would leave a gap)
    const [fee] = await feeInvoices(f.check.id);
    const minted = Number(fee.invoiceNumber.match(/(\d+)$/)?.[1]);
    expect((await seqOf(f.s.tenantId)) - minted).toBe(1);
  }, 60_000);

  it("3k. the fee invoice number takes the tenant-local year at 23:30 on 31 December", async () => {
    const f = await fixture("t3k");
    await w.prisma.tenantConfig.create({
      data: { tenantId: f.s.tenantId, timezone: "America/New_York" },
    });
    // 23:30 on 31 Dec 2026 in New York is already 2027 in UTC; only Date is faked (the pg pool keeps its timers).
    jest.useFakeTimers({
      now: new Date("2027-01-01T04:30:00.000Z"),
      doNotFake: [
        "hrtime",
        "nextTick",
        "performance",
        "queueMicrotask",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "requestIdleCallback",
        "cancelIdleCallback",
        "setImmediate",
        "clearImmediate",
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
      ],
    });
    try {
      await bounceWithFee(f);
    } finally {
      jest.useRealTimers();
    }
    const [fee] = await feeInvoices(f.check.id);
    expect(fee.invoiceNumber).toMatch(/^INV-2026-/);
  }, 60_000);

  it("3l2. the link key is absent, never null, when the fee stays on the invoice: an existing link survives the bounce", async () => {
    const s = await w.seed("t3l2");
    const { invoice } = await s.invoiceWithOrder(100, 0, "PARTIAL");
    const check = await s.pay(invoice.id, 40, "CHECK");
    await w.prisma.invoicePayment.update({
      where: { id: check.id },
      data: { nsfFeeInvoiceId: "legacy-link" },
    });
    await s.run(() =>
      w.invoices.setCheckStatus(
        invoice.id,
        check.id,
        { status: "BOUNCED", nsfFeeAmount: 25 } as any,
        s.jwt,
      ),
    );
    const p = await w.prisma.invoicePayment.findUnique({ where: { id: check.id } });
    expect([p?.status, p?.nsfFeeInvoiceId]).toEqual(["VOID", "legacy-link"]);
  }, 60_000);

  it("3m. the fee invoice takes the customer's default terms, the tenant's terms text, and no notes", async () => {
    const f = await fixture("t3m");
    await w.prisma.tenantConfig.create({
      data: {
        tenantId: f.s.tenantId,
        invoiceTerms: "Fee terms text",
        invoiceNotes: "Tenant default note",
      },
    });
    await w.prisma.customer.update({
      where: { id: f.invoice.customerId },
      data: { defaultPaymentTerms: "Net 15" },
    });
    await bounceWithFee(f);
    const [fee] = await feeInvoices(f.check.id);
    expect(fee.paymentTermsLabel).toBe("Net 15");
    expect(fee.terms).toBe("Fee terms text");
    expect(fee.notes).toBeNull();
    // due 15 calendar days after the issue day, the same arithmetic as an order-built invoice
    const days = (Number(fee.dueDate) - Number(fee.issueDate)) / 86_400_000;
    expect(days).toBe(15);
  }, 60_000);

  it("3l. guard: a bounce with a fee on an open invoice still adds the fee line to that invoice (no fee invoice)", async () => {
    const s = await w.seed("t3l");
    const { invoice } = await s.invoiceWithOrder(100, 0, "PARTIAL");
    const check = await s.pay(invoice.id, 40, "CHECK");
    await s.run(() =>
      w.invoices.setCheckStatus(
        invoice.id,
        check.id,
        { status: "BOUNCED", nsfFeeAmount: 25 } as any,
        s.jwt,
      ),
    );
    const inv = await w.prisma.invoice.findUnique({
      where: { id: invoice.id },
      include: { items: true },
    });
    expect(Number(inv?.total)).toBe(125);
    expect(inv?.items).toHaveLength(1);
    expect(inv?.items[0].systemKind).toBe("NSF_FEE");
    expect(Number(inv?.items[0].qty)).toBe(1);
    expect([Number(inv?.items[0].taxRate), Number(inv?.items[0].subtotal)]).toEqual([0, 25]);
    expect(await feeInvoices(check.id)).toHaveLength(0);
    const p = await w.prisma.invoicePayment.findUnique({ where: { id: check.id } });
    expect([p?.status, p?.nsfFeeInvoiceId]).toEqual(["VOID", null]);
  }, 60_000);

  it("3c. DEPOSITED and CLEARED stay allowed on a WRITTEN_OFF invoice (they move no balance)", async () => {
    const f = await fixture("t3c");
    await f.s.run(() =>
      w.invoices.setCheckStatus(f.invoice.id, f.check.id, { status: "DEPOSITED" } as any, f.s.jwt),
    );
    expect((await f.payment())?.checkStatus).toBe("DEPOSITED");
    expect(await f.ledger()).toMatchObject({ events: 60, balance: 60 });
  }, 60_000);

  it("4. a check group over a live and a written-off invoice: the live row bounces, the written-off row refuses", async () => {
    const s = await w.seed("t4");
    const live = await s.invoiceWithOrder(100, 0, "PARTIAL");
    const off = await s.invoiceWithOrder(100, 0, "PARTIAL");
    const group = `grp-w1797-${live.invoice.id}`;
    const liveRow = await s.pay(live.invoice.id, 40, "CHECK", { paymentGroupId: group });
    const offRow = await s.pay(off.invoice.id, 40, "CHECK", { paymentGroupId: group });
    await s.writeOff(off.invoice.id);
    await s.run(() =>
      w.invoices.setCheckStatus(live.invoice.id, liveRow.id, { status: "BOUNCED" } as any, s.jwt),
    );
    const r = await s.refusal(
      s.run(() =>
        w.invoices.setCheckStatus(off.invoice.id, offRow.id, { status: "BOUNCED" } as any, s.jwt),
      ),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "bounce" });
    const rows = await w.prisma.invoicePayment.findMany({
      where: { id: { in: [liveRow.id, offRow.id] } },
    });
    expect(Object.fromEntries(rows.map((p) => [p.id, p.status]))).toEqual({
      [liveRow.id]: "VOID",
      [offRow.id]: "PAID",
    });
    expect(await s.events(off.invoice.id)).toBe(60);
  }, 60_000);

  it("5. payment edit on a WRITTEN_OFF invoice is refused both ways (40 to 10 and 40 to 50)", async () => {
    const f = await fixture("t5");
    for (const amount of [10, 50]) {
      const r = await f.s.refusal(
        f.s.run(() =>
          w.invoices.updatePayment(
            f.invoice.id,
            f.check.id,
            { amount, method: "CHECK" } as any,
            { user: f.s.jwt } as any,
          ),
        ),
      );
      expect(r.status).toBe(409);
      expect(r.body).toMatchObject({ code: LOCKED, door: "payment-edit" });
    }
    expect(Number((await f.payment())?.amount)).toBe(40);
    expect(await f.ledger()).toMatchObject({ events: 60, balance: 60 });
  }, 60_000);

  it("customer overpayment on an invoice that is NOT written off is never refused or clamped (owner 2026-12-09)", async () => {
    const s = await w.seed("over");
    const { invoice } = await s.invoiceWithOrder(100, 0, "SENT");
    const check = await s.pay(invoice.id, 130, "CHECK");
    await s.run(() => w.invoices.voidPayment(invoice.id, check.id, s.jwt));
    expect((await w.prisma.invoicePayment.findUnique({ where: { id: check.id } }))?.status).toBe(
      "VOID",
    );
    const again = await s.pay(invoice.id, 130, "CASH");
    expect(Number(again.amount)).toBe(130);
  }, 60_000);
});
