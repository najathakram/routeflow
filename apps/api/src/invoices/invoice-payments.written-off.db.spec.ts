/**
 * W-1797 (real Postgres): the payment doors on a WRITTEN_OFF invoice. Fixture (the lead's live repro): a 100.00
 * invoice, a 40.00 CHECK, 60.00 written off. After a refusal the two readers still agree (events 60.00, confirmed
 * balance 60.00); after an ACKNOWLEDGED bank-fact click (owner box 1 (a)) the returned money joins the write-off
 * (events 100.00, balance 100.00). Master: the click succeeds and the readers disagree (events 60.00, balance 100.00).
 *
 * Runs only under the DB lane; every tenant is a throwaway `qa-w1797-*` slug (assertTestTenant).
 */
import { describeDb } from "../common/testing/db-spec";
import { buildWrittenOffWorld } from "../../test/written-off-db-harness";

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

  it("3. Mark bounced with a 25.00 NSF fee is refused: total stays 100.00, no fee line, payment not VOID", async () => {
    const f = await fixture("t3");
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
    expect(r.body).toMatchObject({ code: LOCKED, door: "bounce-fee" });
    expect(await f.ledger()).toMatchObject({ events: 60, balance: 60, total: 100 });
    expect((await f.payment())?.status).toBe("PAID");
    expect(await w.prisma.invoiceItem.count({ where: { invoiceId: f.invoice.id } })).toBe(0);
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

  it("3b. acknowledged bounce WITH a fee is refused (bounce-fee) and writes nothing", async () => {
    const f = await fixture("t3b");
    const r = await f.s.refusal(
      f.s.run(() =>
        w.invoices.setCheckStatus(
          f.invoice.id,
          f.check.id,
          { status: "BOUNCED", nsfFeeAmount: 25, ackWriteOffGrow: true } as any,
          f.s.jwt,
        ),
      ),
    );
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: LOCKED, door: "bounce-fee" });
    expect(await f.ledger()).toMatchObject({ events: 60, balance: 60, total: 100 });
    expect((await f.payment())?.status).toBe("PAID");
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
