/**
 * W-3415 on real Postgres: the invoice that bills paid-out credit after a returned check (T0 to T21), the same save sent
 * twice, a payment on it that hasn't cleared, and credit or a credit memo on it that goes back when it is made smaller.
 * The same cases over an in-memory world: paid-back-goods.spec.ts, paid-back-goods.table.spec.ts and
 * kept-credit-paid-out.spec.ts. Run with `npm run local:test:db` or `RUN_DB_SPECS=1` on an `rf_dbspec_*` database.
 *
 * The start of a row: invoice 300.00 paid by a check of 500.00, 200.00 kept as credit and paid out in cash, check returned.
 * SAFETY: throwaway `qa-w3415-*` tenants only; afterAll deletes what it made.
 */
import { PAYMENTS_CHANGED } from "@routeflow/types";
import { withDiscountCutover } from "../common/testing/discount-cutover"; // first: it mocks the cutover date
import { randomUUID } from "crypto";
import { roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { _resetLockPoolForTests } from "../common/db-locks";
import { fetchAccrualNetSales } from "../common/invoiced-sales";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { buildDbPaymentServices } from "../common/testing/payment-db-harness";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { unlinkSourcedCredits } from "../credit-notes/sourced-credit-guard";
import { PrismaService } from "../prisma/prisma.service";
import { recordRefund } from "../refunds/refund-writer";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { runWithImpersonation } from "../tenant/impersonation-context";
import { TenantContextService } from "../tenant/tenant-context.service";
import { TILL_ADMIN } from "../testing/till-user";
import { classifyInvoiceBalance } from "./invoice-balance-classify";
import type { InvoicesService } from "./invoices.service";
import {
  buildInvoicesService,
  cleanupTenant,
  n,
  realCreditNotes,
  RUN_SUFFIX,
} from "./testing/kept-credit-db-fixture";

// eslint-disable-next-line @typescript-eslint/no-var-requires, @typescript-eslint/no-require-imports
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

type Row = Record<string, any>;
type Change = (lines: Row[]) => Row[];
const DAY = new Date("2026-11-20T15:00:00Z");
const WINDOW = { gte: new Date("2020-01-01"), lte: new Date("2100-01-01") } as any;
const GOODS = { description: "acme case", productId: null, qty: 1, unitPrice: 50, taxRate: 0 };
const same: Change = (lines) => lines;
const add =
  (...goods: Row[]): Change =>
  (lines) => [...lines, ...goods];
/** The second pay-out line is swapped for goods of the same 80.00. */
const swap: Change = (lines) => [lines[0], { ...GOODS, unitPrice: 80 }];
const TWO = [{ amount: 120 }, { amount: 80 }];

describeDb("W-3415 the invoice that bills paid-out credit — real Postgres", () => {
  withDiscountCutover(); // discount before tax, as every new invoice has it since the cutover
  let tenantCtx: TenantContextService;
  let prisma: PrismaService;
  let invoices: InvoicesService;
  let seq = 0;
  const tenantIds: string[] = [];
  const commissionSync = jest.fn().mockResolvedValue(undefined);

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    tenantCtx = new TenantContextService();
    prisma = new PrismaService(tenantCtx);
    await prisma.$connect();
    invoices = await buildInvoicesService(prisma, tenantCtx, commissionSync);
    // the real regulated ledger: T3 reads what it booked
    Object.assign(invoices as any, { ledger: new RegulatedLedgerService(prisma) });
  });

  afterAll(async () => {
    for (const id of tenantIds) {
      await prisma.regulatedSalesLedger.deleteMany({ where: { tenantId: id } });
      await prisma.invoicePayment.updateMany({
        where: { tenantId: id },
        data: { advancePaymentId: null },
      });
      await prisma.$executeRaw`DELETE FROM "CustomerRefund" WHERE "tenantId" = ${id}`;
      await prisma.invoiceItem.deleteMany({ where: { invoice: { tenantId: id } } });
      await prisma.product.deleteMany({ where: { tenantId: id } });
      await prisma.trackedCategory.deleteMany({ where: { tenantId: id } });
      await cleanupTenant(prisma, id).catch(() => undefined);
    }
    await prisma?.$disconnect();
    await _resetLockPoolForTests();
  });

  async function start(label: string, payOuts: Array<{ amount: number }> = [{ amount: 200 }]) {
    seq += 1;
    const slug = assertTestTenant(`qa-w3415-${RUN_SUFFIX}-${seq}-${label}`, "paid-back-goods");
    const { id: tenantId } = await prisma.tenant.create({ data: { slug, name: `W3415 ${slug}` } });
    tenantIds.push(tenantId);
    const buyer = await prisma.user.create({
      data: {
        email: `w3415-${tenantId}@example.invalid`,
        username: `w3415-${tenantId}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    const customer = await prisma.customer.create({
      data: { userId: buyer.id, businessName: "acme-w3415", contactName: "acme-w3415", tenantId },
    });
    const run = <T>(fn: () => Promise<T>) => tenantCtx.run(tenantId, fn);
    const invoice = (total: number, more: Row = {}) =>
      prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          invoiceNumber: `INV-W3415-${randomUUID().slice(0, 8)}`,
          status: "PAID",
          issueDate: DAY,
          sentAt: DAY,
          paidAt: DAY,
          subtotal: total,
          total,
          ...more,
        } as any,
      });
    const seedRow = (
      model: "invoicePayment" | "advancePayment" | "creditNote" | "creditNoteItem",
      data: Row,
    ): Promise<Row> => (prisma as any)[model].create({ data: { tenantId, ...data } });
    /** A check on an invoice; `more` turns it into cash, or into one still to clear. */
    const pay = async (invoiceId: string, amount: number, more: Row = {}) => {
      const row = await seedRow("invoicePayment", {
        invoiceId,
        amount,
        method: "CHECK",
        status: "PAID",
        checkStatus: "RECORDED",
        reference: "2042",
        paidAt: DAY,
        ...more,
      });
      const all = await prisma.invoicePayment.findMany({ where: { invoiceId, status: "PAID" } });
      const inv = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      const sum = all.reduce((x, p) => roundMoney(x + n(p.amount)), 0);
      const status = sum >= n(inv.total) ? "PAID" : sum > 0 ? "PARTIAL" : "SENT";
      await prisma.invoice.update({
        where: { id: invoiceId },
        data: { status, paidAt: status === "PAID" ? DAY : null },
      });
      return row;
    };
    /** `amount` kept from a check as credit, then paid out to the customer in cash. */
    const keepAndPayOut = async (sourcePaymentId: string, outs: Array<{ amount: number }>) => {
      const kept = outs.reduce((x, o) => roundMoney(x + o.amount), 0);
      const advance = await seedRow("advancePayment", {
        customerId: customer.id,
        amount: kept,
        balance: kept,
        method: "CHECK",
        reference: "2042",
        receivedAt: DAY,
        sourcePaymentId,
      });
      for (const { amount } of outs) {
        await run(() =>
          recordRefund(prisma, {
            tenantId,
            customerId: customer.id,
            sourceKind: "ADVANCE",
            sourceId: advance.id,
            amount,
            tender: "CASH",
            reason: "acme asked for cash",
            registerKey: null,
            idempotencyKey: randomUUID(),
            requestedById: "user-admin",
            threshold: 0,
            selfApprove: true,
          } as any),
        );
      }
    };
    const bounce = (invoiceId: string, paymentId: string, more: Row = {}) =>
      run(() =>
        invoices.setCheckStatus(
          invoiceId,
          paymentId,
          { status: "BOUNCED", ...more } as any,
          TILL_ADMIN as any,
        ),
      ) as Promise<any>;

    const first = await invoice(300);
    const check = await pay(first.id, 300);
    await keepAndPayOut(check.id, payOuts);
    await bounce(first.id, check.id);
    const paidOut = await prisma.invoice.findFirstOrThrow({
      where: { tenantId, feeForPaymentId: { startsWith: "paid-back:" } },
    });
    commissionSync.mockClear();

    const read = (id: string) =>
      prisma.invoice.findUniqueOrThrow({ where: { id }, include: { items: true, payments: true } });
    const all = () =>
      prisma.invoice.findMany({ where: { tenantId }, include: { payments: true, items: true } });
    const body = async (change: Change, header: Row = {}): Promise<any> => {
      const inv = await prisma.invoice.findUniqueOrThrow({
        where: { id: paidOut.id },
        include: { items: { orderBy: { position: "asc" } } },
      });
      const lines = inv.items.map((l) => ({
        id: l.id,
        productId: l.productId,
        description: l.description,
        qty: n(l.qty),
        unitPrice: n(l.unitPrice),
        taxRate: n(l.taxRate),
        discount: n(l.discount),
      }));
      return { ...header, expectedUpdatedAt: inv.updatedAt.toISOString(), items: change(lines) };
    };
    const send = (sent: any, by: any = TILL_ADMIN) =>
      run(() => invoices.update(paidOut.id, sent, by)) as Promise<any>;
    return {
      tenantId,
      customer,
      first,
      paidOut,
      run,
      invoice,
      seedRow,
      pay,
      keepAndPayOut,
      bounce,
      read,
      all,
      body,
      send,
      save: async (change: Change, header?: Row) => send(await body(change, header)),
      preview: async (change: Change, header?: Row) => {
        const asked = await body(change, header);
        return run(() => invoices.previewEdit(paidOut.id, asked, TILL_ADMIN as any));
      },
      issue: (id: string) => run(() => invoices.send(id, { suppressNotify: true })),
      goods: async () => (await all()).filter((i) => !i.feeForPaymentId && i.id !== first.id),
      /** What the customer owes: issued invoices less their confirmed payments. */
      owes: async () =>
        (await all())
          .filter((i) => !["DRAFT", "VOID", "WRITTEN_OFF"].includes(i.status))
          .reduce(
            (x, i) =>
              i.payments
                .filter((p) => p.status === "PAID")
                .reduce((y, p) => roundMoney(y - n(p.amount)), roundMoney(x + n(i.total))),
            0,
          ),
      sales: () =>
        run(async () => (await fetchAccrualNetSales(prisma as any, tenantId, WINDOW)).net),
      credit: async () =>
        (await prisma.advancePayment.findMany({ where: { tenantId } })).reduce(
          (x, a) => roundMoney(x + n(a.balance)),
          0,
        ),
      /** The balance each screen shows on the pay-out invoice, then on the goods invoice. */
      due: async () =>
        (await all())
          .filter((i) => i.id !== first.id)
          .sort((a) => (a.id === paidOut.id ? -1 : 1))
          .map((i) => classifyInvoiceBalance(i as any, new Date()).balanceDue),
      /** No invoice with the mark holds a product, a shipping fee or tax. */
      pure: async () => {
        for (const i of (await all()).filter((x) => x.feeForPaymentId?.startsWith("paid-back:"))) {
          expect([n(i.shippingFee), n(i.taxAmount)]).toEqual([0, 0]);
          for (const l of i.items) expect([l.systemKind, l.productId]).toEqual(["NSF_FEE", null]);
        }
      },
    };
  }
  const row = (name: string, fn: () => Promise<void>) => it(name, fn, 60_000);

  describe("a returned-check fee is its own invoice, and a sale", () => {
    row("T0 nothing more: owes 500.00, sales 300.00", async () => {
      const s = await start("t0");
      expect([await s.owes(), await s.sales()]).toEqual([500, 300]);
      expect(await s.credit()).toBe(0);
    });

    row("T1 the 200.00 paid by check, returned with a 25.00 fee: 525.00 / 325.00", async () => {
      const s = await start("t1");
      const res = await s.bounce(s.paidOut.id, (await s.pay(s.paidOut.id, 200)).id, {
        nsfFeeAmount: 25,
      });
      expect([await s.owes(), await s.sales()]).toEqual([525, 325]);
      expect(res.feeInvoice.id).not.toBe(s.paidOut.id);
      expect(n((await s.read(s.paidOut.id)).total)).toBe(200);
      await s.pure();
    });

    row("T16 the customer was removed since: the fee still goes through", async () => {
      const s = await start("t16");
      const check = await s.pay(s.paidOut.id, 200);
      await prisma.customer.update({ where: { id: s.customer.id }, data: { deletedAt: DAY } });
      await s.bounce(s.paidOut.id, check.id, { nsfFeeAmount: 25 });
      expect([await s.owes(), await s.sales()]).toEqual([525, 325]);
    });

    row("T17 a check of 300.00, its extra 100.00 paid out, returned: 625.00 / 325.00", async () => {
      const s = await start("t17");
      const check = await s.pay(s.paidOut.id, 200);
      await s.keepAndPayOut(check.id, [{ amount: 100 }]);
      await s.bounce(s.paidOut.id, check.id, { nsfFeeAmount: 25 });
      expect([await s.owes(), await s.sales()]).toEqual([625, 325]);
      await s.pure();
    });

    row("T20 the fee of an opening-balance invoice stays on it, as before", async () => {
      const s = await start("t20");
      const open = await s.invoice(80, { legacyDocumentId: `doc-${randomUUID()}` });
      await s.bounce(open.id, (await s.pay(open.id, 80)).id, { nsfFeeAmount: 25 });
      expect(await s.sales()).toBe(300);
      expect(n((await s.read(open.id)).total)).toBe(105);
    });

    row("T21 written off: it asks first, then the fee is its own invoice", async () => {
      const s = await start("t21");
      const check = await s.pay(s.paidOut.id, 150);
      await prisma.invoice.update({
        where: { id: s.paidOut.id },
        data: { status: "WRITTEN_OFF" },
      });
      const office = { id: TILL_ADMIN.sub, role: TILL_ADMIN.role, tenantId: s.tenantId }; // the entry names a stored person
      const email = `w3415-office-${s.tenantId}@example.invalid`;
      await prisma.user.create({ data: { ...office, email, username: email } });
      const due = { amount: 50, preTax: 50, at: DAY, reason: "acme closed" }; // what 150.00 left open
      await prisma.invoiceWriteOffEvent.create({
        data: { tenantId: s.tenantId, invoiceId: s.paidOut.id, kind: "WRITE_OFF", ...due },
      });
      const fee = { nsfFeeAmount: 25 };
      await expect(s.bounce(s.paidOut.id, check.id, fee)).rejects.toMatchObject({ status: 409 });
      expect(await s.all()).toHaveLength(2);
      await s.bounce(s.paidOut.id, check.id, { ...fee, ackWriteOffGrow: true });
      expect((await s.all()).map((i) => n(i.total)).sort((a, b) => a - b)).toEqual([25, 200, 300]);
      expect(await s.sales()).toBe(325);
    });
  });

  describe("goods added to it move to an ordinary invoice", () => {
    row("T2 goods of 50.00: 550.00 / 350.00, and commission is asked for both", async () => {
      const s = await start("t2");
      const res = await s.save(add(GOODS));
      expect([await s.owes(), await s.sales()]).toEqual([550, 350]);
      const [made] = await s.goods();
      expect(res.goodsInvoice).toEqual({
        id: made.id,
        invoiceNumber: made.invoiceNumber,
        total: 50,
      });
      expect(made).toMatchObject({ status: "SENT", orderId: null, issueDate: s.paidOut.issueDate });
      expect(made.items).toHaveLength(1);
      const asked = commissionSync.mock.calls.flat();
      expect(asked).toEqual(expect.arrayContaining([made.id, s.paidOut.id]));
      await s.pure();
    });

    row("T3 a tobacco product is booked once, under the new invoice", async () => {
      const s = await start("t3");
      const { id: trackedCategoryId } = await prisma.trackedCategory.create({
        data: { tenantId: s.tenantId, name: "acme tobacco", taxType: "EXCISE_PER_UNIT", rate: 0 },
      });
      const product = await prisma.product.create({
        data: {
          tenantId: s.tenantId,
          name: "acme tin",
          sku: `W3415-${randomUUID().slice(0, 8)}`,
          unit: "ea",
          pricePerUnit: 50,
          trackedCategoryId,
        } as any,
      });
      await s.save(add({ ...GOODS, productId: product.id }));
      const [made] = await s.goods();
      const booked = await prisma.regulatedSalesLedger.findMany({
        where: { tenantId: s.tenantId },
      });
      expect(booked.map((b) => [b.invoiceId, b.entryType, n(b.netSales)])).toEqual([
        [made.id, "SALE", 50],
      ]);
    });

    row("T4 goods of 100.00: sales 400.00", async () => {
      const s = await start("t4");
      await s.save(add({ ...GOODS, unitPrice: 100 }));
      expect([await s.owes(), await s.sales()]).toEqual([600, 400]);
    });

    row("T5 goods of 100.00 at 8.25%: owes 608.25, sales 400.00, tax 8.25", async () => {
      const s = await start("t5");
      await s.save(add({ ...GOODS, unitPrice: 100, taxRate: 0.0825 }));
      expect([await s.owes(), await s.sales()]).toEqual([608.25, 400]);
      expect(n((await s.goods())[0].taxAmount)).toBe(8.25);
      await s.pure();
    });

    row("T6 a second save with no change makes no third invoice", async () => {
      const s = await start("t6");
      await s.save(add(GOODS));
      expect((await s.save(same)).goodsInvoice).toBeUndefined();
      expect(await s.goods()).toHaveLength(1);
      expect([await s.owes(), await s.sales()]).toEqual([550, 350]);
    });

    row("T7 already PAID: it stays PAID with its date, the new invoice owes 50.00", async () => {
      const s = await start("t7");
      await s.pay(s.paidOut.id, 200);
      await s.save(add(GOODS));
      expect(await s.read(s.paidOut.id)).toMatchObject({ status: "PAID", paidAt: DAY });
      expect(await s.due()).toEqual([0, 50]);
    });

    row("T8 a paid pay-out of 80.00 swapped for goods: 80.00 credit, 80.00 owed", async () => {
      const s = await start("t8", TWO);
      await s.pay(s.paidOut.id, 200, { method: "CASH", checkStatus: null });
      expect(await s.preview(swap)).toMatchObject({ creditCreated: 80, statusAfter: "PAID" });
      const res = await s.save(swap);
      expect(res).toMatchObject({ status: "PAID", goodsInvoice: { total: 80 } });
      expect(n((await s.read(s.paidOut.id)).total)).toBe(120);
      expect([await s.due(), await s.credit()]).toEqual([[0, 80], 80]);
      await s.pure();
    });

    row("T9 a shipping fee of 10.00 alone: 510.00 / 310.00, and its page opens", async () => {
      const s = await start("t9");
      const { goodsInvoice } = await s.save(same, { shippingFee: 10 });
      expect([await s.owes(), await s.sales()]).toEqual([510, 310]);
      const page: any = await s.run(() => invoices.findOne(goodsInvoice.id, TILL_ADMIN as any));
      expect([n(page.shippingFee), n(page.total), page.items]).toEqual([10, 10, []]);
      await s.pure();
    });

    row("T10 goods of 50.00 with a discount of 10.00: 540.00 / 340.00", async () => {
      const s = await start("t10");
      await s.save(add(GOODS), { discount: 10 });
      expect([await s.owes(), await s.sales()]).toEqual([540, 340]);
      expect(n((await s.read(s.paidOut.id)).total)).toBe(200);
    });

    row("T11 10.00 already off it, goods at 10%: tax 5.00, owes 545.00, as previewed", async () => {
      const s = await start("t11");
      await s.save(same, { discount: 10 });
      const change = add({ ...GOODS, taxRate: 0.1 });
      expect(await s.preview(change, { discount: 10 })).toMatchObject({
        totalAfter: 190,
        taxAfter: 0,
        goodsInvoice: { total: 55, owed: 55 },
      });
      await s.save(change, { discount: 10 });
      expect(await s.owes()).toBe(545);
      expect(n((await s.goods())[0].taxAmount)).toBe(5);
    });

    row("T12 the pay-out replaced by goods of 50.00: 350.00 / 350.00, the mark gone", async () => {
      const s = await start("t12");
      await s.save(() => [GOODS]);
      expect([await s.owes(), await s.sales()]).toEqual([350, 350]);
      expect((await s.read(s.paidOut.id)).feeForPaymentId).toBeNull();
      expect(await s.all()).toHaveLength(2);
      await s.pure();
    });

    row("T13 voided, restored, sent: owes 300.00, then 500.00; sales stay 300.00", async () => {
      const s = await start("t13");
      await s.run(() => invoices.voidInvoice(s.paidOut.id, TILL_ADMIN as any));
      expect([await s.owes(), await s.sales()]).toEqual([300, 300]);
      await s.run(() => invoices.unvoidInvoice(s.paidOut.id, TILL_ADMIN as any));
      expect([await s.owes(), await s.sales()]).toEqual([300, 300]);
      await s.issue(s.paidOut.id);
      expect([await s.owes(), await s.sales()]).toEqual([500, 300]);
    });

    row("T14 a restored draft gets goods, both sent: 550.00 / 350.00", async () => {
      const s = await start("t14");
      await s.run(() => invoices.voidInvoice(s.paidOut.id, TILL_ADMIN as any));
      await s.run(() => invoices.unvoidInvoice(s.paidOut.id, TILL_ADMIN as any));
      const { goodsInvoice } = await s.save(add(GOODS));
      expect((await s.read(goodsInvoice.id)).status).toBe("DRAFT");
      await s.issue(s.paidOut.id);
      await s.issue(goodsInvoice.id);
      expect([await s.owes(), await s.sales()]).toEqual([550, 350]);
      await s.pure();
    });

    row("T15 a duplicate sent: 700.00 / 300.00", async () => {
      const s = await start("t15");
      const copy: any = await s.run(() => invoices.duplicate(s.paidOut.id, TILL_ADMIN as any));
      await s.issue(copy.id);
      expect([await s.owes(), await s.sales()]).toEqual([700, 300]);
    });

    row("T18 goods past the credit limit are refused, with nothing written", async () => {
      const s = await start("t18");
      await prisma.customer.update({ where: { id: s.customer.id }, data: { creditLimit: 540 } });
      const sent = await s.body(add(GOODS));
      const asOffice = () => runWithImpersonation(null, () => s.send(sent), null, "OPERATOR");
      await expect(asOffice()).rejects.toMatchObject({
        response: { code: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED, limit: 540 },
      });
      expect(await s.goods()).toEqual([]);
      expect(await s.owes()).toBe(500);
      await prisma.customer.update({ where: { id: s.customer.id }, data: { creditLimit: 550 } });
      await runWithImpersonation(null, () => s.send(sent), null, "OPERATOR");
      expect(await s.owes()).toBe(550);
    });
  });

  describe("two saves", () => {
    row("T19 two people add goods at once: one wins, the other is asked to reload", async () => {
      const s = await start("t19");
      const sent = await s.body(add(GOODS));
      const done = await Promise.allSettled([
        s.send(sent),
        s.send(sent, { ...TILL_ADMIN, sub: "spec-admin-2" }),
      ]);
      const lost = done.filter((d) => d.status === "rejected");
      expect(lost).toHaveLength(1);
      expect(lost[0].reason).toMatchObject({ response: { code: API_ERROR_CODES.INVOICE_STALE } });
      expect(await s.goods()).toHaveLength(1);
      expect([await s.owes(), await s.sales()]).toEqual([550, 350]);
    });

    row("the answer was lost and the same save is sent again: the same goods invoice", async () => {
      const s = await start("again");
      const sent = await s.body(add(GOODS));
      const one = await s.send(sent);
      const two = await s.send(sent);
      expect(two.goodsInvoice).toEqual(one.goodsInvoice);
      expect(await s.goods()).toHaveLength(1);
      expect([await s.owes(), await s.sales()]).toEqual([550, 350]);
    });

    row("the same save twice at once: both are answered with the one goods invoice", async () => {
      const s = await start("at-once");
      const sent = await s.body(add(GOODS));
      const [one, two] = await Promise.all([s.send(sent), s.send(sent)]);
      expect(two.goodsInvoice).toEqual(one.goodsInvoice);
      expect(await s.goods()).toHaveLength(1);
      expect([await s.owes(), await s.sales()]).toEqual([550, 350]);
    });
  });

  describe("a payment on it that hasn't cleared yet", () => {
    it.each([
      // paid, still to clear, due before, [due, credit] after the save, [due, credit] once clear
      [120, 80, [80], [[0, 80], 0], [[0, 80], 80]],
      [200, 50, [0], [[0, 80], 80], [[0, 80], 130]],
      [0, 200, [200], [[120, 80], 0], [[0, 80], 80]],
    ])(
      "%d.00 paid and %d.00 to clear: right before, after, saved again, and once clear",
      async (paid, waiting, before, saved, cleared) => {
        const s = await start(`wait-${paid}`, TWO);
        if (paid) await s.pay(s.paidOut.id, paid, { method: "CASH", checkStatus: null });
        const check = await s.pay(s.paidOut.id, waiting, { status: "DRAFT" });
        const says = async () => [await s.due(), await s.credit()];
        expect(await says()).toEqual([before, 0]);
        expect(await s.preview(swap)).toMatchObject({ wouldRefuse: null });
        expect(await s.save(swap)).toMatchObject({ goodsInvoice: { total: 80 } });
        expect(await says()).toEqual(saved);
        expect((await s.save(same)).goodsInvoice).toBeUndefined();
        expect(await says()).toEqual(saved);
        expect(await s.all()).toHaveLength(3);
        await s.run(() =>
          invoices.updatePayment(
            s.paidOut.id,
            check.id,
            { amount: waiting, method: "CHECK", status: "PAID" } as any,
            { user: TILL_ADMIN } as any,
          ),
        );
        expect(await says()).toEqual(cleared);
        expect(await s.sales()).toBe(380);
        await s.pure();
      },
      60_000,
    );
  });

  describe("paid with the customer's own credit, then made smaller", () => {
    let stub: unknown;
    beforeAll(() => {
      stub = (invoices as any).creditNotes;
      Object.assign(invoices as any, { creditNotes: realCreditNotes(prisma) });
    });
    afterAll(() => Object.assign(invoices as any, { creditNotes: stub }));

    type Start = Awaited<ReturnType<typeof start>>;
    /** `used` of a credit of `amount` is on the invoice. */
    const credited = async (s: Start, used: number, amount = used) => {
      const money = { customerId: s.customer.id, amount, balance: roundMoney(amount - used) };
      const row = await s.seedRow("advancePayment", { ...money, method: "CASH", receivedAt: DAY });
      const on = { method: "ADVANCE", checkStatus: null, advancePaymentId: row.id };
      await s.pay(s.paidOut.id, used, on);
      return row.id as string;
    };
    /** `used` of a credit memo of `amount` is on the invoice. */
    const memo = async (s: Start, used: number, amount = used) => {
      const row = await s.seedRow("creditNote", {
        customerId: s.customer.id,
        creditNoteNumber: `CN-W3415-${randomUUID().slice(0, 8)}`,
        amount,
        amountUsed: used,
        status: used < amount ? "ISSUED" : "APPLIED",
        appliedToInvoiceId: s.paidOut.id,
        appliedAt: DAY,
      });
      const on = { method: "CREDIT_NOTE", checkStatus: null, creditNoteId: row.id };
      await s.pay(s.paidOut.id, used, on);
      return row.id as string;
    };
    const cash = (s: Start, amount: number) =>
      s.pay(s.paidOut.id, amount, { method: "CASH", checkStatus: null });
    /** Credit and credit memos still free. */
    const free = async (s: Start) =>
      (await prisma.creditNote.findMany({ where: { tenantId: s.tenantId } })).reduce(
        (x, c) => roundMoney(x + n(c.amount) - n(c.amountUsed)),
        await s.credit(),
      );
    const DONE = [[0, 80], 80];

    it.each<[string, (s: Start) => Promise<unknown>, Row]>([
      ["credit", (s) => credited(s, 200), { creditReturned: 80 }],
      ["a credit memo", (s) => memo(s, 200), { creditReturned: 80 }],
      [
        "credit and a credit memo",
        async (s) => [await credited(s, 150), await memo(s, 50)],
        { creditReturned: 80 },
      ],
      [
        "credit 50.00 and cash 150.00",
        async (s) => [await credited(s, 50), await cash(s, 150)],
        { creditReturned: 50, creditCreated: 30 },
      ],
      [
        "a credit memo of 50.00 and cash 150.00",
        async (s) => [await memo(s, 50), await cash(s, 150)],
        { creditReturned: 50, creditCreated: 30 },
      ],
    ])(
      "%s: 80.00 owed and 80.00 free, as previewed; saved again, nothing moves",
      async (_name, put, moved) => {
        const s = await start("credit", TWO);
        await put(s);
        expect(await s.preview(swap)).toMatchObject({ ...moved, statusAfter: "PAID" });
        const res = await s.save(swap);
        expect(res).toMatchObject({ status: "PAID", invoicesRestated: [moved] });
        expect(await s.read(s.paidOut.id)).toMatchObject({ status: "PAID", paidAt: DAY });
        expect([await s.due(), await free(s)]).toEqual(DONE);
        await s.save(same);
        expect([await s.due(), await free(s)]).toEqual(DONE);
        await s.pure();
      },
      60_000,
    );

    row("credit 120.00 and a check of 80.00 that clears after the save", async () => {
      const s = await start("credit-check", TWO);
      await credited(s, 120);
      const check = await s.pay(s.paidOut.id, 80, { status: "DRAFT" });
      await s.save(swap);
      expect([await s.due(), await free(s)]).toEqual([[0, 80], 0]);
      const dto: any = { amount: 80, method: "CHECK", status: "PAID" };
      const by: any = { user: TILL_ADMIN };
      await s.run(() => invoices.updatePayment(s.paidOut.id, check.id, dto, by));
      expect([await s.due(), await free(s)]).toEqual(DONE);
    });

    row("cash, beside a credit memo made from it for the line that stays", async () => {
      const s = await start("own-memo", TWO);
      await cash(s, 200);
      const { items } = await prisma.invoice.findUniqueOrThrow({
        where: { id: s.paidOut.id },
        include: { items: { orderBy: { position: "asc" } } },
      });
      const note = await s.seedRow("creditNote", {
        customerId: s.customer.id,
        creditNoteNumber: `CN-W3415-${randomUUID().slice(0, 8)}`,
        amount: 20,
        invoiceId: s.paidOut.id,
      });
      const of = { creditNoteId: note.id, invoiceItemId: items[0].id, qty: 0.1, amount: 20 };
      await s.seedRow("creditNoteItem", of);
      await s.save(swap);
      expect([await s.due(), await free(s)]).toEqual([[0, 80], 100]);
    });

    row(
      "the switch for paid invoices off: a check of 200.00 still clears after the swap",
      async () => {
        const s = await start("switch-off", TWO);
        const off = { key: "invoices.correctIssued", value: "false" };
        await prisma.systemConfig.create({ data: { tenantId: s.tenantId, ...off } });
        const check = await s.pay(s.paidOut.id, 200, { status: "DRAFT" });
        await s.save(swap);
        const dto: any = { amount: 200, method: "CHECK", status: "PAID" };
        const by: any = { user: TILL_ADMIN };
        await s.run(() => invoices.updatePayment(s.paidOut.id, check.id, dto, by));
        expect([await s.due(), await free(s)]).toEqual(DONE);
      },
    );

    /** A memo of `amount`, all of it on the invoice, whose own invoice was deleted since. */
    const goneMemo = async (s: Start, amount: number) => {
      const id = await memo(s, amount);
      const source = await s.invoice(amount, { status: "VOID" });
      await prisma.creditNote.update({ where: { id }, data: { invoiceId: source.id } });
      await s.run(() =>
        prisma.tenantTransaction((tx: any) => unlinkSourcedCredits(tx, [source], s.tenantId)),
      );
      await prisma.invoice.delete({ where: { id: source.id } });
      return id;
    };
    const memoOf = async (id: string) => {
      const note = await prisma.creditNote.findUniqueOrThrow({ where: { id } });
      return [note.status, n(note.amountUsed)];
    };

    it.each<[string, number, number, number, Row]>([
      // the memo, the cash beside it, what of the memo pays the goods, what the save says
      ["alone: nothing is owed", 200, 0, 80, {}],
      ["with cash of 50.00 beside it", 150, 50, 30, { creditCreated: 50 }],
    ])(
      "a credit memo whose invoice was deleted pays the goods, never free credit: %s",
      async (_name, amount, beside, pays, moved) => {
        const s = await start("gone-memo", TWO);
        const id = await goneMemo(s, amount);
        if (beside) await cash(s, beside);
        const said: any = await s.preview(swap);
        expect(said).toMatchObject({ balanceAfter: 0, statusAfter: "PAID", ...moved });
        expect(said.goodsInvoice).toEqual({ total: 80, owed: 80 - pays });
        const res = await s.save(swap);
        expect(res).toMatchObject({ status: "PAID", invoicesRestated: [moved] });
        expect([said.creditReturned, res.invoicesRestated[0].creditReturned]).toEqual([
          undefined,
          undefined,
        ]);
        expect([await s.due(), await free(s)]).toEqual([[0, 80 - pays], 80 - pays]);
        expect(await memoOf(id)).toEqual(["APPLIED", amount]);
        await s.save(same);
        expect([await s.due(), await free(s)]).toEqual([[0, 80 - pays], 80 - pays]);
        await s.pure();
      },
      60_000,
    );

    describe("W-3353: the cash was typed wrong", () => {
      const typo = (pay: Row, from: number, to: number) => ({
        paidCut: { answer: "PAYMENT", paymentId: pay.id, from, to },
      });
      const amountOf = async (pay: Row) =>
        n((await prisma.invoicePayment.findUniqueOrThrow({ where: { id: pay.id } })).amount);

      it.each<[string, (s: Start) => Promise<unknown>, number, number, Row, number]>([
        // beside it, the cash, what it becomes, what the answers say, what is free afterwards
        ["alone", async () => undefined, 200, 120, {}, 0],
        // only what the credit doesn't cover comes off the cash: 30.00, not the whole 80.00
        ["beside credit", (s) => credited(s, 50), 150, 120, { creditReturned: 50 }, 50],
        ["beside a credit memo", (s) => memo(s, 50), 150, 120, { creditReturned: 50 }, 50],
        // the memo stays on the invoice, so it counts as paid beside the cash
        ["beside the memo of a deleted invoice", (s) => goneMemo(s, 100), 100, 20, {}, 0],
      ])(
        "%s: the cash goes down, no new credit, as previewed",
        async (_name, put, from, to, moved, left) => {
          const s = await start("typo", TWO);
          await put(s);
          const pay = await cash(s, from);
          // the page asks what the save would: the same two choices, before anything is sent
          const correctPayment = { invoiceId: s.paidOut.id, paymentId: pay.id, from, to };
          const choices = { credit: from - to, correctPayment };
          expect(await s.preview(swap)).toMatchObject({ ...moved, choices });
          const said: any = await s.preview(swap, typo(pay, from, to));
          expect(said).toMatchObject({ ...moved, wouldRefuse: null, statusAfter: "PAID" });
          const res = await s.save(swap, typo(pay, from, to));
          expect(res).toMatchObject({ status: "PAID", invoicesRestated: [moved] });
          for (const answer of [said, res.invoicesRestated[0]]) {
            expect(answer.creditCreated).toBeUndefined();
            expect(answer.creditReturned).toBe(moved.creditReturned);
          }
          expect([await amountOf(pay), await s.due(), await free(s)]).toEqual([to, [0, 80], left]);
          await s.pure();
        },
        60_000,
      );

      row("the figures moved: asked again with the new choice, and nothing is saved", async () => {
        const s = await start("typo-stale", TWO);
        await credited(s, 50);
        const pay = await cash(s, 150);
        const correctPayment = { invoiceId: s.paidOut.id, paymentId: pay.id, from: 150, to: 120 };
        await expect(s.save(swap, typo(pay, 150, 70))).rejects.toMatchObject({
          response: {
            code: API_ERROR_CODES.INVOICE_TOTAL_BELOW_PAID,
            message: PAYMENTS_CHANGED,
            choices: { credit: 30, correctPayment },
          },
        });
        expect(await s.preview(swap, typo(pay, 150, 70))).toMatchObject({
          wouldRefuse: API_ERROR_CODES.INVOICE_TOTAL_BELOW_PAID,
        });
        expect([await amountOf(pay), await s.due(), await free(s)]).toEqual([150, [0], 0]);
        expect(await s.goods()).toEqual([]);
      });

      row("only credit comes off: nothing is asked, and no payment changes", async () => {
        const s = await start("typo-credit", TWO);
        await credited(s, 150);
        const pay = await cash(s, 50);
        expect(await s.preview(swap)).not.toHaveProperty("choices");
        const res = await s.save(swap, typo(pay, 50, 10));
        expect(res.invoicesRestated).toMatchObject([{ creditReturned: 80 }]);
        expect([await amountOf(pay), await s.due(), await free(s)]).toEqual([50, [0, 80], 80]);
      });

      row("a check that clears after the save becomes credit, and nobody is asked", async () => {
        const s = await start("typo-clears", TWO);
        const check = await s.pay(s.paidOut.id, 200, { status: "DRAFT" });
        await s.save(swap, typo(check, 200, 120));
        const dto: any = { amount: 200, method: "CHECK", status: "PAID" };
        await s.run(() =>
          invoices.updatePayment(s.paidOut.id, check.id, dto, { user: TILL_ADMIN } as any),
        );
        expect([await amountOf(check), await s.due(), await free(s)]).toEqual([120, ...DONE]);
      });
    });

    row("two people swap the same line at once: that memo pays the goods once", async () => {
      const s = await start("gone-memo-two", TWO);
      const id = await goneMemo(s, 200);
      const sent = await s.body(swap);
      const other = { ...TILL_ADMIN, sub: "spec-admin-2" };
      const done = await Promise.allSettled([s.send(sent), s.send(sent, other)]);
      const lost = done.filter((d) => d.status === "rejected");
      expect(lost).toHaveLength(1);
      expect(lost[0].reason).toMatchObject({ response: { code: API_ERROR_CODES.INVOICE_STALE } });
      expect([await s.due(), await free(s), await memoOf(id)]).toEqual([
        [0, 0],
        0,
        ["APPLIED", 200],
      ]);
    });

    row("two people make it smaller at once: 80.00 is given back once", async () => {
      for (const put of [credited, memo]) {
        const s = await start("credit-two", TWO);
        await put(s, 200);
        const sent = await s.body(swap);
        const done = await Promise.allSettled([
          s.send(sent),
          s.send(sent, { ...TILL_ADMIN, sub: "spec-admin-2" }),
        ]);
        const lost = done.filter((d) => d.status === "rejected");
        expect(lost).toHaveLength(1);
        expect(lost[0].reason).toMatchObject({ response: { code: API_ERROR_CODES.INVOICE_STALE } });
        expect([await s.due(), await free(s)]).toEqual(DONE);
      }
    });

    row("made smaller while the same credit, or memo, pays 30.00 of another invoice", async () => {
      const { customers } = buildDbPaymentServices(prisma);
      const notes = realCreditNotes(prisma);
      const ways: Array<[typeof credited, (s: Start, id: string, to: string) => Promise<unknown>]> =
        [
          [
            credited,
            (s, id, invoiceId) =>
              customers.applyAdvancePaymentToInvoice(
                id,
                { invoiceId, amount: 30 },
                s.customer.id,
                TEST_RECORDER,
              ),
          ],
          [memo, (_s, id, invoiceId) => notes.applyToInvoice(id, invoiceId, TEST_RECORDER, 30)],
        ];
      for (const [put, use] of ways) {
        const s = await start("credit-used", TWO);
        const id = await put(s, 200, 230); // 30.00 of it is free
        const other = await s.invoice(30, { status: "SENT", paidAt: null });
        const sent = await s.body(swap);
        await Promise.all([s.send(sent), s.run(() => use(s, id, other.id))]);
        expect((await s.read(other.id)).status).toBe("PAID");
        const made = (await s.goods()).find((i) => i.id !== other.id)!;
        expect([(await s.read(s.paidOut.id)).status, n(made.total)]).toEqual(["PAID", 80]);
        // 300.00 and the goods of 80.00 are owed, 80.00 is free: 230.00 less the 120.00 and the 30.00 used
        expect([await s.owes(), await free(s)]).toEqual([380, 80]);
      }
    });
  });

  it("W-3638: goods in place of the pay-out, still below the payment to clear: refused, and it still clears", async () => {
    const s = await start("waits", [{ amount: 120 }]);
    const check = await s.pay(s.paidOut.id, 200, { status: "DRAFT" });
    const goods: Change = () => [{ ...GOODS, unitPrice: 150 }];
    expect(await s.preview(goods)).toMatchObject({
      wouldRefuse: "PENDING_PAYMENT",
      totalAfter: 150,
    });
    await expect(s.save(goods)).rejects.toMatchObject({ response: { reason: "PENDING_PAYMENT" } });
    expect(n((await s.read(s.paidOut.id)).total)).toBe(120);
    await s.run(() =>
      invoices.updatePayment(
        s.paidOut.id,
        check.id,
        { amount: 200, method: "CHECK", status: "PAID" } as any,
        { user: TILL_ADMIN } as any,
      ),
    );
    expect([(await s.read(s.paidOut.id)).status, await s.credit()]).toEqual(["PAID", 80]);
  });
});
