/**
 * W-1897 (R-3014 on #5383): `OrdersService.deleteOrder` decided on outside money BEFORE its transaction and hard-deleted every
 * InvoicePayment row inside it, so a payment committed by a second client between the pre-check and the delete was erased with
 * the order (R-3014 lost the 40.00 row in 5 of 6 rounds). The delete now locks the Order, then EVERY invoice of the order
 * (`FOR UPDATE NOWAIT`), re-checks the money under those locks with its own delete rule, and tears down the list it locked.
 *
 * Real Postgres, two clients (the second one runs the REAL payment and advance doors on its own pooled connection). Deterministic
 * hooks, no sleeps to win a race:
 *  - H1 spies `cancelImpact`: the real pre-check runs, the second client commits, the stale answer comes back.
 *  - H2 wraps `tenantTransaction` once: the second client commits just before the delete's transaction opens.
 *  - H3 wraps `releaseWalletPaymentsInTx`: after the real call, the second client's write starts (not awaited) and gets at most
 *    1.5 s to commit, then the delete goes on.
 * Collected only by `jest.db.config.js`. Throwaway `qa-w1897-*` tenant through `assertTestTenant`.
 */
import { Pool } from "pg";
import { runWithImpersonation } from "../tenant/impersonation-context";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildOrderStockWorld, type OrderStockWorld } from "../inventory/testing/order-stock-world";
import { writeInvoicePayment } from "../invoices/invoice-payments";
import { CustomersService } from "../customers/customers.service";
import { NumberingService } from "../import/numbering.service";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describeDb("W-1897: order delete vs a payment committed by a second client", () => {
  let w: OrderStockWorld;
  let seq = 0;
  let customers: any;
  let holder: Pool;
  const advanceIds: string[] = [];

  beforeAll(async () => {
    w = await buildOrderStockWorld("w1897", "order-delete-payment-race.db.spec.ts");
    holder = new Pool({ connectionString: requireLocalDatabaseUrl(), max: 3 });
    // The REAL advance-apply door (its Invoice FOR UPDATE and its wallet debit); only the commission hook is a stand-in.
    customers = Object.assign(Object.create(CustomersService.prototype), {
      prisma: w.prisma,
      commissionEngine: { syncInvoiceCommissionSafe: async () => undefined },
    });
  }, 120_000);

  afterAll(async () => {
    const swallow = () => undefined;
    const t = { where: { tenantId: w.tenantId } };
    await w.prisma.invoicePayment.deleteMany(t).catch(swallow);
    await w.prisma.paymentCounter.deleteMany(t).catch(swallow);
    await w.prisma.creditNote.deleteMany(t).catch(swallow);
    await w.prisma.advancePayment.deleteMany(t).catch(swallow);
    await w.prisma.invoiceItem
      .deleteMany({ where: { invoice: { tenantId: w.tenantId } } })
      .catch(swallow);
    await w.prisma.invoiceWriteOffEvent.deleteMany(t).catch(swallow);
    await w.prisma.invoice.deleteMany(t).catch(swallow);
    await holder?.end();
    await w?.cleanup();
  }, 120_000);

  /** A PENDING order of 3 from stock 10, one invoice of `status` (total 100) per entry. */
  async function seed(statuses: string[]) {
    seq += 1;
    const p = await w.product(`r${seq}`, 10);
    const { order } = await w.bookOrder({ status: "PENDING", lines: [{ productId: p, qty: 3 }] });
    const invoices: Array<Awaited<ReturnType<typeof w.prisma.invoice.create>>> = [];
    for (const [i, status] of statuses.entries()) {
      invoices.push(
        await w.prisma.invoice.create({
          data: {
            tenantId: w.tenantId,
            customerId: w.customerId,
            orderId: order.id,
            invoiceNumber: `INV-W1897-${seq}-${i}`,
            status: status as any,
            subtotal: 100,
            taxAmount: 0,
            total: 100,
          },
        }),
      );
    }
    return { order, product: p, invoices };
  }

  const deleteIt = (id: string) => w.inTenant(() => w.orders.deleteOrder(id, w.jwt));

  /** The second client: the REAL record-payment door on its own connection. */
  const pay = (invoiceId: string, amount: number, over: Record<string, unknown> = {}) =>
    w.inTenant(() =>
      writeInvoicePayment(
        {
          prisma: w.prisma,
          gateway: { emitInvoiceUpdated: () => undefined } as any,
          commissionEngine: { syncInvoiceCommissionSafe: async () => undefined } as any,
          numbering: new NumberingService(w.prisma),
          creditNotes: (w.orders as any).creditNotes,
          svc: {
            requirePaymentTenant: () => ({ tenantId: w.tenantId, tenantShort: "W97" }),
          } as any,
        },
        invoiceId,
        { amount, method: "CASH", ...over } as any,
        { by: TEST_RECORDER },
      ),
    );

  const rowsOf = (invoiceId: string) => w.prisma.invoicePayment.findMany({ where: { invoiceId } });

  /** H1: the real pre-check runs; then `second` commits; the stale answer is returned to deleteOrder. */
  function afterPreCheck(second: () => Promise<unknown>) {
    const real = w.orders.cancelImpact.bind(w.orders);
    return jest.spyOn(w.orders, "cancelImpact").mockImplementation((async (id: string) => {
      const impact = await real(id);
      await second();
      return impact;
    }) as any);
  }

  /** H2: `second` commits just before the delete's transaction opens (after every pre-check). */
  function beforeTransaction(second: () => Promise<unknown>) {
    const real = w.prisma.tenantTransaction.bind(w.prisma);
    return jest.spyOn(w.prisma, "tenantTransaction").mockImplementationOnce((async (
      ...a: any[]
    ) => {
      await second();
      return (real as any)(...a);
    }) as any);
  }

  afterEach(() => jest.restoreAllMocks());

  it("A1: a 40.00 CASH payment committed after the pre-check is refused under the lock, not deleted", async () => {
    const s = await seed(["SENT"]);
    afterPreCheck(() => pay(s.invoices[0].id, 40));

    const err: any = await deleteIt(s.order.id).catch((e: unknown) => e);

    expect((await rowsOf(s.invoices[0].id)).map((r) => Number(r.amount))).toEqual([40]); // red: [] (the row was erased)
    expect(err?.getStatus?.()).toBe(409);
    expect(err?.message).toBe(
      `This order has recorded payments ($40.00 on INV-W1897-${seq}-0). Reverse or refund them first, then delete the order.`,
    );
    const rows = await rowsOf(s.invoices[0].id);
    expect(rows.map((r) => Number(r.amount))).toEqual([40]);
    expect(await w.prisma.order.count({ where: { id: s.order.id } })).toBe(1);
    expect(await w.stockOf(s.product)).toBe(7);
  }, 60_000);

  it("A2: a DRAFT post-dated CHECK committed after the pre-check refuses the same way", async () => {
    const s = await seed(["SENT"]);
    const later = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
    afterPreCheck(() =>
      pay(s.invoices[0].id, 25, {
        method: "CHECK",
        status: "DRAFT",
        checkNumber: "1001",
        checkDate: later,
        settledAt: later,
      }),
    );

    const err: any = await deleteIt(s.order.id).catch((e: unknown) => e);

    expect((await rowsOf(s.invoices[0].id)).map((r) => [r.status, Number(r.amount)])).toEqual([
      ["DRAFT", 25],
    ]);
    expect(err?.getStatus?.()).toBe(409);
    expect(err?.message).toBe(
      `This order has recorded payments ($25.00 on INV-W1897-${seq}-0). Reverse or refund them first, then delete the order.`,
    );
    const rows = await rowsOf(s.invoices[0].id);
    expect(rows.map((r) => [r.status, Number(r.amount)])).toEqual([["DRAFT", 25]]);
    expect(await w.stockOf(s.product)).toBe(7);
  }, 60_000);

  it("A3: an ADVANCE of 15.00 applied after the wallet release is never used up with no row", async () => {
    const s = await seed(["SENT"]);
    const ap = await w.prisma.advancePayment.create({
      data: {
        tenantId: w.tenantId,
        customerId: w.customerId,
        amount: 50,
        balance: 50,
        method: "CASH",
      } as any,
    });
    advanceIds.push(ap.id);
    const balance = async () =>
      Number((await w.prisma.advancePayment.findUniqueOrThrow({ where: { id: ap.id } })).balance);
    const before = await balance();

    let apply: Promise<unknown> = Promise.resolve();
    const realRelease = w.orders.invoicesService.releaseWalletPaymentsInTx.bind(
      w.orders.invoicesService,
    );
    jest.spyOn(w.orders.invoicesService, "releaseWalletPaymentsInTx").mockImplementation((async (
      tx: any,
      id: string,
    ) => {
      const out = await realRelease(tx, id);
      // the second client starts its apply and is NOT awaited; it gets at most 1.5 s to commit
      apply = w
        .inTenant(() =>
          customers.applyAdvancePaymentToInvoiceLocked(
            ap.id,
            { invoiceId: s.invoices[0].id, amount: 15 },
            null,
          ),
        )
        .then(
          () => ({ ok: true }),
          (e: any) => ({ ok: false, status: e?.getStatus?.(), message: e?.message }),
        );
      await Promise.race([apply, sleep(1500)]);
      return out;
    }) as any);

    await deleteIt(s.order.id);
    const outcome: any = await apply;

    expect(await balance()).toBe(before); // red: 35 (15.00 lower, and the ADVANCE row erased by the delete)
    expect(outcome).toMatchObject({ ok: false, status: 404, message: "Invoice not found" });
    expect(await w.prisma.invoicePayment.count({ where: { invoiceId: s.invoices[0].id } })).toBe(0);
    expect(await w.prisma.order.count({ where: { id: s.order.id } })).toBe(0);
  }, 60_000);

  it("A4: an invoice created for the order after the pre-read refuses ORDER_CHANGED_DURING_EDIT", async () => {
    const s = await seed(["SENT"]);
    let extra = "";
    afterPreCheck(async () => {
      extra = (
        await w.prisma.invoice.create({
          data: {
            tenantId: w.tenantId,
            customerId: w.customerId,
            orderId: s.order.id,
            invoiceNumber: `INV-W1897-${seq}-late`,
            status: "SENT" as any,
            subtotal: 10,
            taxAmount: 0,
            total: 10,
          },
        })
      ).id;
    });

    const err: any = await deleteIt(s.order.id).catch((e: unknown) => e);

    expect(await w.prisma.order.count({ where: { id: s.order.id } })).toBe(1);
    expect(
      await w.prisma.invoice.findUnique({ where: { id: extra }, select: { orderId: true } }),
    ).toEqual({
      orderId: s.order.id,
    }); // red: { orderId: null } (the late invoice survived with its order gone)
    expect(err?.getStatus?.()).toBe(409);
    expect(err?.getResponse?.()).toMatchObject({ code: "ORDER_CHANGED_DURING_EDIT" });
    expect(await w.prisma.order.count({ where: { id: s.order.id } })).toBe(1);
    expect(await w.prisma.invoice.count({ where: { id: { in: [s.invoices[0].id, extra] } } })).toBe(
      2,
    );
    expect(await w.stockOf(s.product)).toBe(7);
  }, 60_000);

  it("A5: written-off INV-A and SENT INV-B: 40.00 CASH on INV-B committed after the pre-checks refuses, row kept", async () => {
    const s = await seed(["WRITTEN_OFF", "SENT"]);
    beforeTransaction(() => pay(s.invoices[1].id, 40));

    const err: any = await deleteIt(s.order.id).catch((e: unknown) => e);

    expect((await rowsOf(s.invoices[1].id)).map((r) => Number(r.amount))).toEqual([40]); // red: [] (the row was erased)
    expect(err?.getStatus?.()).toBe(409);
    expect(err?.getResponse?.()).toMatchObject({
      code: "INVOICE_WRITTEN_OFF_LOCKED",
      door: "order-cancel",
    });
    expect((await rowsOf(s.invoices[1].id)).map((r) => Number(r.amount))).toEqual([40]);
    expect(await w.prisma.order.count({ where: { id: s.order.id } })).toBe(1);
    expect(await w.stockOf(s.product)).toBe(7);
  }, 60_000);

  it("A6: an order with one VOID and one SENT invoice deletes both; no Invoice row is left with orderId NULL", async () => {
    const s = await seed(["VOID", "SENT"]);

    await expect(deleteIt(s.order.id)).resolves.toEqual({ success: true });

    expect(
      await w.prisma.invoice.count({ where: { id: { in: s.invoices.map((i) => i.id) } } }),
    ).toBe(0);
    expect(await w.stockOf(s.product)).toBe(10);
  }, 60_000);

  it("A8 (W-1503 K3): order delete keeps its teardown and writes one payment.released row per payment row it erases", async () => {
    const s = await seed(["VOID"]);
    const inv = s.invoices[0];
    const mk = (amount: number, status: string) =>
      w.prisma.invoicePayment.create({
        data: { tenantId: w.tenantId, invoiceId: inv.id, amount, method: "CASH", status } as any,
      });
    const [paid, pending] = [await mk(40, "PAID"), await mk(25.5, "PENDING")];

    await expect(
      runWithImpersonation(null, () => deleteIt(s.order.id), w.jwt.sub, "OPERATOR"),
    ).resolves.toEqual({ success: true });

    expect(await rowsOf(inv.id)).toEqual([]); // the teardown is unchanged
    const rows = await w.prisma.auditLog.findMany({
      where: {
        tenantId: w.tenantId,
        action: "payment.released",
        entityId: { in: [paid.id, pending.id] },
      },
    });
    expect(rows.map((r) => r.entityId).sort()).toEqual([paid.id, pending.id].sort());
    const byId = Object.fromEntries(rows.map((r) => [r.entityId, r]));
    expect(byId[paid.id]).toMatchObject({ userId: w.jwt.sub });
    expect(JSON.stringify((byId[paid.id].meta as any).before)).toMatch(/"amount":40/);
    expect(JSON.stringify((byId[pending.id].meta as any).before)).toMatch(/"status":"PENDING"/);
    expect(JSON.stringify(byId[paid.id].meta)).toContain(inv.id); // the invoice ref
    expect(JSON.stringify(byId[paid.id].meta)).toContain('"type":"Customer"'); // K4: survives the invoice delete
  }, 60_000);

  describe("A7: a held Invoice row is a coded retryable 409 at once, single and bulk", () => {
    /** A second client holding `FOR KEY SHARE` on the invoice row (what a payment insert holds). */
    async function holdKeyShare(invoiceId: string) {
      const c = await holder.connect();
      await c.query("BEGIN");
      await c.query('SELECT id FROM "Invoice" WHERE id = $1 FOR KEY SHARE', [invoiceId]);
      return async () => {
        await c.query("ROLLBACK");
        c.release();
      };
    }

    it("single", async () => {
      const s = await seed(["SENT"]);
      const release = await holdKeyShare(s.invoices[0].id);
      try {
        const t0 = Date.now();
        const err: any = await deleteIt(s.order.id).catch((e: unknown) => e);
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(err?.getStatus?.()).toBe(409);
        expect(err?.getResponse?.()).toMatchObject({
          code: "CONCURRENT_UPDATE",
          reason: "INVOICE_BUSY",
          retryable: true,
        });
        expect(await w.prisma.order.count({ where: { id: s.order.id } })).toBe(1);
        expect(await w.stockOf(s.product)).toBe(7);
      } finally {
        await release();
      }
    }, 60_000);

    it("bulk", async () => {
      const s = await seed(["SENT"]);
      const release = await holdKeyShare(s.invoices[0].id);
      try {
        const t0 = Date.now();
        const out: any = await w.inTenant(() => w.orders.bulkDeleteOrders([s.order.id], w.jwt));
        expect(Date.now() - t0).toBeLessThan(1000);
        expect(out.deleted).toBe(0);
        expect(out.errors).toHaveLength(1);
        expect(out.errors[0]).toMatch(
          /Another update to this record is in progress\. Try again in a moment\.$/,
        );
        expect(await w.prisma.order.count({ where: { id: s.order.id } })).toBe(1);
        expect(await w.stockOf(s.product)).toBe(7);
      } finally {
        await release();
      }
    }, 60_000);
  });

  describe("A8: no deadlock from the moved lock", () => {
    it("20 rounds each of delete against a payment, an advance apply, an invoice void and a credit apply: no 40P01, one winner, money kept", async () => {
      const kinds = ["payment", "advance", "void", "credit"] as const;
      for (let round = 0; round < 80; round++) {
        const kind = kinds[round % kinds.length];
        const s = await seed(["SENT"]);
        const invoiceId = s.invoices[0].id;
        const ap = await w.prisma.advancePayment.create({
          data: {
            tenantId: w.tenantId,
            customerId: w.customerId,
            amount: 50,
            balance: 50,
            method: "CASH",
          } as any,
        });
        advanceIds.push(ap.id);
        const cn = await w.prisma.creditNote.create({
          data: {
            tenantId: w.tenantId,
            customerId: w.customerId,
            creditNoteNumber: `CN-W1897-${seq}`,
            amount: 20,
          } as any,
        });
        const racer: () => Promise<unknown> = {
          payment: () => pay(invoiceId, 40),
          advance: () =>
            w.inTenant(() =>
              customers.applyAdvancePaymentToInvoiceLocked(ap.id, { invoiceId, amount: 15 }, null),
            ),
          void: () => w.inTenant(() => w.orders.invoicesService.voidInvoice(invoiceId, w.jwt)),
          credit: () =>
            w.inTenant(() =>
              w.orders.creditNotes.applyToInvoice(cn.id, invoiceId, TEST_RECORDER, 10),
            ),
        }[kind];

        // the racer starts 0, 15, 30, 45 or 60 ms after the delete, so the two sides meet at different steps
        const lag = (Math.floor(round / kinds.length) % 5) * 15;
        const [del, other] = await Promise.allSettled([
          deleteIt(s.order.id),
          sleep(lag).then(racer),
        ]);

        const text = JSON.stringify([del, other], (_k, v) => (v instanceof Error ? v.message : v));
        expect([kind, text]).not.toEqual([kind, expect.stringMatching(/40P01|deadlock/i)]);
        const gone = (await w.prisma.order.count({ where: { id: s.order.id } })) === 0;
        const rows = await w.prisma.invoicePayment.count({ where: { invoiceId } });
        const advance = Number(
          (await w.prisma.advancePayment.findUniqueOrThrow({ where: { id: ap.id } })).balance,
        );
        const credit = Number(
          (await w.prisma.creditNote.findUniqueOrThrow({ where: { id: cn.id } })).amountUsed,
        );
        // one winner: the delete either took the order (and every row with it) or was refused
        expect([kind, gone, del.status === "fulfilled"]).toEqual([kind, gone, gone]);
        if (gone) {
          expect([kind, rows]).toEqual([kind, 0]);
          // wallet money handed back, never used up with no row
          expect([kind, advance, credit]).toEqual([kind, 50, 0]);
        }
        // never gone while the racing write succeeded, for the writes that put outside money on the invoice
        if (kind === "payment")
          expect([kind, gone && other.status === "fulfilled"]).toEqual([kind, false]);
        if (!gone && kind === "payment") expect([kind, rows]).toEqual([kind, 1]);
      }
    }, 600_000);

    it("one order deleted twice in a bulk call gives one success and one coded refusal", async () => {
      const s = await seed(["SENT"]);
      const out: any = await w.inTenant(() =>
        w.orders.bulkDeleteOrders([s.order.id, s.order.id], w.jwt),
      );
      expect(out.deleted).toBe(1);
      expect(out.errors).toHaveLength(1);
      expect(out.errors[0]).not.toMatch(/40P01|deadlock|P2028/i);
    }, 60_000);
  });
});
