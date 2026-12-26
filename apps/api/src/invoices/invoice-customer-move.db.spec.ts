jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { ConflictException } from "@nestjs/common";
import { randomUUID } from "crypto";
import { NSF_FEE_DESCRIPTION_PREFIX } from "@routeflow/pricing";
import { TEST_RECORDER } from "../common/testing/test-recorder";
import { describeDb, waitForBlockedSession } from "../common/testing/db-spec";
import { buildDbPaymentServices } from "../common/testing/payment-db-harness";
import { warmLockPool } from "../common/testing/warm-lock-pool";
import { buildOperatorStatement } from "../customers/customer-statement";
import { openBalancesByCustomer } from "../customers/open-balances";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { InvoiceCustomerMove } from "./invoice-customer-move";
import {
  issuedEditDbHarness,
  type IssuedEditSeed as S,
  type LineSeed,
} from "./testing/issued-edit-db-harness";

/**
 * W-1850 PR-1 (T8-T12), real Postgres: POST /invoices/:id/change-customer moves a DRAFT, order-less invoice to another
 * customer and writes nothing money-bearing; every refusal code has its own case, writes nothing and names its step.
 * Throwaway `qa-w1850-*` tenants, acme-style dummy data.
 */
describeDb("W-1850: move a draft invoice to another customer - real Postgres", () => {
  const h = issuedEditDbHarness("w1850", "invoice-customer-move.db.spec.ts", {
    extraCleanup: async (p, tenantId) => {
      await p.collectionEntry.deleteMany({ where: { tenantId } });
      await p.creditNoteApplyBlock.deleteMany({ where: { tenantId } });
      await p.estimate.deleteMany({ where: { tenantId } });
      await p.customerPrice.deleteMany({ where: { tenantId } });
      await p.advancePayment.deleteMany({ where: { tenantId } });
      await p.recurringInvoice.deleteMany({ where: { tenantId } });
      await p.tobaccoReport.deleteMany({ where: { tenantId } });
      await p.changeRequest.deleteMany({ where: { tenantId } });
      await p.orderReviewFlag.deleteMany({ where: { tenantId } });
      await p.orderCreditNote.deleteMany({ where: { tenantId } });
      await p.transaction.deleteMany({ where: { tenantId } });
      await p.order.updateMany({ where: { tenantId }, data: { templateId: null } });
      await p.orderTemplate.deleteMany({ where: { tenantId } });
      await p.invoice.updateMany({ where: { tenantId }, data: { deliveryBatchId: null } });
      await p.deliveryBatch.deleteMany({ where: { tenantId } });
    },
  });
  const { seed, run, token } = h;
  let prisma: (typeof h)["ctx"]["prisma"];
  let mover: InvoiceCustomerMove;
  let realCommission: CommissionEngineService;
  let moverReal: InvoiceCustomerMove;
  const restrictions = { assertLinesSellable: jest.fn() };
  let msrpOn = false;
  const authority = { can: async () => msrpOn };

  beforeAll(async () => {
    ({ prisma } = h.ctx);
    restrictions.assertLinesSellable.mockResolvedValue(undefined);
    mover = new InvoiceCustomerMove(
      prisma,
      h.ctx.commission as never,
      restrictions as never,
      authority as never,
    );
    realCommission = new CommissionEngineService(
      prisma,
      { hasFlag: async () => true } as never,
      {} as never,
    );
    moverReal = new InvoiceCustomerMove(
      prisma,
      realCommission,
      restrictions as never,
      authority as never,
    );
    await warmLockPool("order-merge", 2);
  });

  const TAXED: LineSeed = { qty: 10, unitPrice: 10, subtotal: 100, taxRate: 0.1 };
  const PLAIN: LineSeed = { qty: 2, unitPrice: 50, subtotal: 100 };
  const draft = (label: string, o: Parameters<typeof seed>[1] = {}) =>
    seed(label, { status: "DRAFT", lines: [PLAIN], ...o });

  let n = 0;
  /** A second customer of the same business. */
  const customerOf = async (
    s: S,
    data: Record<string, unknown> = {},
    tenantId: string = s.tenantId,
  ) => {
    n += 1;
    const user = await prisma.user.create({
      data: {
        email: `w1850-${n}-${tenantId}@example.invalid`,
        username: `w1850-${n}-${tenantId}`,
        role: "CUSTOMER",
        tenantId,
      },
    });
    return prisma.customer.create({
      data: { userId: user.id, businessName: `acme ${n}`, contactName: `c${n}`, tenantId, ...data },
    });
  };
  const move = async (s: S, target: string, over: Record<string, unknown> = {}, m = mover) =>
    run(s.tenantId, async () =>
      m.move(
        s.inv.id,
        { customerId: target, expectedUpdatedAt: await token(s.inv.id), ...over } as never,
        s.actor("TENANT_ADMIN"),
      ),
    );
  const customerIdOf = async (s: S) =>
    (await prisma.invoice.findUnique({ where: { id: s.inv.id } }))!.customerId;
  const auditRows = (s: S) =>
    prisma.auditLog.count({
      where: { tenantId: s.tenantId, action: "invoice.customer-changed", entityId: s.inv.id },
    });

  /** The move is refused with `reason` (and the step), and nothing was written. */
  const refuses = async (
    s: S,
    target: string,
    reason: string,
    extra: Record<string, unknown> = {},
    over: Record<string, unknown> = {},
  ) => {
    const before = JSON.stringify(await prisma.invoice.findUnique({ where: { id: s.inv.id } }));
    const auditBefore = await auditRows(s);
    await expect(move(s, target, over)).rejects.toMatchObject({
      response: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason, ...extra },
    });
    expect(JSON.stringify(await prisma.invoice.findUnique({ where: { id: s.inv.id } }))).toBe(
      before,
    );
    expect(await auditRows(s)).toBe(auditBefore);
  };

  it("moves a DRAFT order-less invoice; every billed column is unchanged", async () => {
    const s = await seed("move", {
      status: "DRAFT",
      lines: [TAXED],
      header: { taxAmount: 10, total: 110 },
    });
    const b = await customerOf(s);
    await prisma.invoice.update({
      where: { id: s.inv.id },
      data: { pdfUrl: "https://example.com/old.pdf", viewedAt: new Date() },
    });
    const bill = async () => {
      const inv = await prisma.invoice.findUnique({
        where: { id: s.inv.id },
        include: { items: { orderBy: { id: "asc" } } },
      });
      return {
        figures: [inv!.subtotal, inv!.taxAmount, inv!.discount, inv!.shippingFee, inv!.total].map(
          String,
        ),
        lines: inv!.items.map((i) =>
          [i.unitPrice, i.taxRate, i.subtotal, i.categoryTaxAmount, i.qty].map(String),
        ),
        terms: [inv!.terms, inv!.notes, inv!.paymentTermsLabel],
      };
    };
    const before = await bill();
    const out: any = await move(s, b.id, { reason: "wrong account" });
    expect(out.customerId).toBe(b.id);
    expect(await customerIdOf(s)).toBe(b.id);
    expect(await bill()).toEqual(before);
    const after = await prisma.invoice.findUnique({ where: { id: s.inv.id } });
    expect(after!.pdfUrl).toBeNull();
    expect(after!.viewedAt).toBeNull();
    const rows = await prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, action: "invoice.customer-changed" },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].meta).toMatchObject({
      before: { customerId: s.customerId },
      after: { customerId: b.id },
      reason: "wrong account",
    });
  });

  it("re-stamps each line's MSRP from the new customer, and never touches a billed column", async () => {
    const s = await draft("msrp");
    const b = await customerOf(s);
    await prisma.product.update({ where: { id: s.product.id }, data: { msrp: 9 } });
    await prisma.customerPrice.create({
      data: { tenantId: s.tenantId, customerId: b.id, productId: s.product.id, msrp: 7 },
    });
    await prisma.invoiceItem.update({ where: { id: s.rows[0].id }, data: { msrp: 12 } });
    msrpOn = true;
    try {
      await move(s, b.id);
    } finally {
      msrpOn = false;
    }
    const line = await prisma.invoiceItem.findUnique({ where: { id: s.rows[0].id } });
    expect(Number(line!.msrp)).toBe(7);
    expect(Number(line!.unitPrice)).toBe(50);
  });

  describe("refusals: each has its own case, writes nothing", () => {
    it("NOT_DRAFT: a PAID invoice offers void", async () => {
      const p = await seed("paid", { status: "PAID", lines: [PLAIN] });
      await refuses(p, (await customerOf(p)).id, "NOT_DRAFT", { nextStep: "VOID_INVOICE" });
    });

    it("ORDER_LINKED: an order that is not a delivered single-invoice office sale (W-1854 lifts the rest)", async () => {
      const s = await draft("order", { withOrder: true });
      await prisma.order.update({ where: { id: s.orderId! }, data: { status: "PENDING" } });
      await refuses(s, (await customerOf(s)).id, "ORDER_LINKED", { nextStep: "OPEN_ORDER" });
    });

    it("DELIVERY_BATCH", async () => {
      const s = await draft("batch");
      const batch = await prisma.deliveryBatch.create({
        data: { tenantId: s.tenantId, customerId: s.customerId },
      });
      await prisma.invoice.update({ where: { id: s.inv.id }, data: { deliveryBatchId: batch.id } });
      await refuses(s, (await customerOf(s)).id, "DELIVERY_BATCH");
    });

    it("PAYMENT_RECORDED: a DRAFT payment row, a PAID one and a credit-note application refuse; a VOID one does not", async () => {
      const s = await draft("pay");
      const b = await customerOf(s);
      const mk = (status: string, method = "CASH", creditNoteId?: string) =>
        prisma.invoicePayment.create({
          data: {
            invoiceId: s.inv.id,
            amount: 10,
            method,
            status,
            tenantId: s.tenantId,
            creditNoteId,
          } as never,
        });
      const voided = await mk("VOID");
      const draftRow = await mk("DRAFT");
      await refuses(s, b.id, "PAYMENT_RECORDED");
      await prisma.invoicePayment.update({ where: { id: draftRow.id }, data: { status: "VOID" } });
      const note = await prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          creditNoteNumber: `CN-${n}-${s.tenantId}`,
          amount: 10,
        },
      });
      await mk("PAID", "CREDIT_NOTE", note.id);
      await refuses(s, b.id, "PAYMENT_RECORDED");
      expect(voided.id).toBeTruthy();
    });

    const PAID_REOPEN_ORDER =
      "A payment is recorded on this paid invoice. To move it, reopen the invoice and use Void payment on the payment, then choose Change again. If this invoice's order doesn't allow the move, you'll be told what to do next.";
    const PAID_REOPEN =
      "A payment is recorded on this paid invoice. To move it, reopen the invoice, use Void payment on the payment, then change the customer.";
    it("W-1909 PR-2 round 4: a PAID invoice with cash follows the named steps (reopen, Void payment, change the customer) to a move", async () => {
      const p = await seed("paid-steps", { status: "PAID", lines: [PLAIN] });
      const b = await customerOf(p);
      const pmt = await prisma.invoicePayment.create({
        data: {
          invoiceId: p.inv.id,
          amount: 10,
          method: "CASH",
          status: "PAID",
          tenantId: p.tenantId,
        } as never,
      });
      await refuses(p, b.id, "NOT_DRAFT", {
        message: PAID_REOPEN,
        nextStep: null,
        externalPayment: true,
      });
      await run(p.tenantId, () =>
        h.ctx.invoicesService.reopenInvoice(p.inv.id, p.actor("TENANT_ADMIN")),
      );
      expect((await prisma.invoice.findUniqueOrThrow({ where: { id: p.inv.id } })).status).toBe(
        "DRAFT",
      );
      await run(p.tenantId, () =>
        h.ctx.invoicesService.deletePayment(p.inv.id, pmt.id, p.actor("TENANT_ADMIN") as never),
      );
      await move(p, b.id);
      expect(await customerIdOf(p)).toBe(b.id);
    });

    it("W-1909 PR-2 round 5: a PAID walk-in counter sale is told plainly it can't change customer yet, and the reopen it would have named is refused", async () => {
      const w = await seed("walk-in", { status: "PAID", lines: [PLAIN], withOrder: true });
      await prisma.customer.update({ where: { id: w.customerId }, data: { isWalkIn: true } });
      await prisma.invoicePayment.create({
        data: {
          invoiceId: w.inv.id,
          amount: 10,
          method: "CASH",
          status: "PAID",
          tenantId: w.tenantId,
        } as never,
      });
      await refuses(w, (await customerOf(w)).id, "NOT_DRAFT", {
        message: "This is a paid counter sale, so it can't change customer yet.",
        nextStep: null,
        externalPayment: true,
        walkInSale: true,
        orderLinked: true,
      });
      // The reopen guard is untouched: it refuses this sale, which is why no Reopen is offered.
      await expect(
        run(w.tenantId, () =>
          h.ctx.invoicesService.reopenInvoice(w.inv.id, w.actor("TENANT_ADMIN")),
        ),
      ).rejects.toMatchObject({ response: { code: "WALK_IN_SALE_PAID" } });
    });

    it("W-1909 PR-2 round 5: a PAID order-linked invoice with cash says the order still decides the move", async () => {
      const o = await seed("paid-order", { status: "PAID", lines: [PLAIN], withOrder: true });
      await prisma.invoicePayment.create({
        data: {
          invoiceId: o.inv.id,
          amount: 10,
          method: "CASH",
          status: "PAID",
          tenantId: o.tenantId,
        } as never,
      });
      await refuses(o, (await customerOf(o)).id, "NOT_DRAFT", {
        message: PAID_REOPEN_ORDER,
        nextStep: null,
        externalPayment: true,
        orderLinked: true,
      });
    });

    it("W-1909 PR-2 dead end (W-1913 panel User advocate): money received never sends the user to a void that voidInvoice refuses", async () => {
      const ext =
        "A payment is recorded on this invoice. To move it, first use Void payment on it, then void the invoice and create a new one for the right customer.";
      const pay = (s: S, method: string, status = "PAID", creditNoteId?: string) =>
        prisma.invoicePayment.create({
          data: {
            invoiceId: s.inv.id,
            amount: 10,
            method,
            status,
            tenantId: s.tenantId,
            creditNoteId,
          } as never,
        });
      // A draft with cash on it: the payment sentence, no Void step.
      const d = await draft("ext-draft");
      await pay(d, "CASH");
      await refuses(d, (await customerOf(d)).id, "PAYMENT_RECORDED", {
        message: ext,
        nextStep: null,
        externalPayment: true,
      });
      // A paid invoice with a card payment: the same sentence, not "Return it to draft first" and not a void.
      const p = await seed("ext-paid", { status: "PAID", lines: [PLAIN] });
      await pay(p, "CHECK");
      await refuses(p, (await customerOf(p)).id, "NOT_DRAFT", {
        message: PAID_REOPEN,
        nextStep: null,
        externalPayment: true,
      });
      // A SENT invoice with a cleared cash payment, or a check that has not cleared: no Revert (the server refuses it), no void.
      const sc = await seed("ext-sent", { status: "SENT", lines: [PLAIN] });
      await pay(sc, "CASH");
      await refuses(sc, (await customerOf(sc)).id, "NOT_DRAFT", {
        message:
          "A payment is recorded on this invoice. To move it, first use Void payment on it, then try again.",
        nextStep: null,
        externalPayment: true,
      });
      const sk = await seed("ext-sent-check", { status: "SENT", lines: [PLAIN] });
      await pay(sk, "CHECK", "DRAFT");
      await refuses(sk, (await customerOf(sk)).id, "NOT_DRAFT", {
        message:
          "A payment on this invoice hasn't cleared yet. Use Void payment on it first, then try again.",
        nextStep: null,
        paymentUncleared: true,
      });
      // A paid invoice that holds a credit only keeps the void path (voidInvoice allows it) and says so without "draft".
      const c = await seed("cred-paid", { status: "PAID", lines: [PLAIN] });
      const note = await prisma.creditNote.create({
        data: {
          tenantId: c.tenantId,
          customerId: c.customerId,
          creditNoteNumber: `CN-${n}-${c.tenantId}-x`,
          amount: 10,
        },
      });
      await pay(c, "CREDIT_NOTE", "PAID", note.id);
      await refuses(c, (await customerOf(c)).id, "NOT_DRAFT", {
        message:
          "Only a draft invoice can change customer. Void it and create a new one for the right customer.",
        nextStep: "VOID_INVOICE",
      });
    });

    it("CREDIT_MEMO_LINKED: by invoiceId, by appliedToInvoiceId and by an apply block; a VOID memo does not", async () => {
      const s = await draft("memo");
      const b = await customerOf(s);
      const note = (data: Record<string, unknown>) =>
        prisma.creditNote.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            creditNoteNumber: `CN-${++n}-${s.tenantId}`,
            amount: 5,
            ...data,
          } as never,
        });
      const voidNote = await note({ invoiceId: s.inv.id, status: "VOID" });
      await expect(move(s, b.id)).resolves.toBeTruthy(); // control: a VOID memo never blocks
      await move(s, s.customerId, {}); // back, so the next cases start from the same invoice
      await prisma.creditNote.delete({ where: { id: voidNote.id } });
      const byInvoice = await note({ invoiceId: s.inv.id });
      await refuses(s, b.id, "CREDIT_MEMO_LINKED");
      await prisma.creditNote.delete({ where: { id: byInvoice.id } });
      const applied = await note({ appliedToInvoiceId: s.inv.id, status: "APPLIED" });
      await refuses(s, b.id, "CREDIT_MEMO_LINKED");
      await prisma.creditNote.delete({ where: { id: applied.id } });
      const blocked = await note({});
      await prisma.creditNoteApplyBlock.create({
        data: {
          tenantId: s.tenantId,
          creditNoteId: blocked.id,
          invoiceId: s.inv.id,
          reason: "UNAPPLIED",
        },
      });
      await refuses(s, b.id, "CREDIT_MEMO_LINKED");
    });

    it("OPEN_PAY_REQUEST: the OLD customer's PENDING request with invoiceId null refuses; an APPROVED one does not", async () => {
      const s = await draft("req");
      const b = await customerOf(s);
      const req = await prisma.buyerPaymentRequest.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          kind: "CARD",
          status: "APPROVED",
          amount: 10,
        },
      });
      await expect(move(s, b.id)).resolves.toBeTruthy();
      await move(s, s.customerId);
      await prisma.buyerPaymentRequest.update({
        where: { id: req.id },
        data: { status: "PENDING" },
      });
      await refuses(s, b.id, "OPEN_PAY_REQUEST");
      await prisma.buyerPaymentRequest.update({
        where: { id: req.id },
        data: { status: "SETTLING" },
      });
      await refuses(s, b.id, "OPEN_PAY_REQUEST");
    });

    it.each([
      ["invoiceGroupId", async () => ({ invoiceGroupId: "grp-1" })],
      ["feeForPaymentId", async () => ({ feeForPaymentId: "pay-1" })],
      ["legacyDocumentId", async () => ({ legacyDocumentId: "src:1" })],
    ])("LINKED_DOCUMENT: %s", async (label, data) => {
      const s = await draft(`link-${label.slice(0, 6)}`);
      await prisma.invoice.update({ where: { id: s.inv.id }, data: await data() });
      await refuses(s, (await customerOf(s)).id, "LINKED_DOCUMENT");
    });

    it("LINKED_DOCUMENT: a recurring template and an estimate", async () => {
      const s = await draft("linkrec");
      const rec = await prisma.recurringInvoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          frequency: "MONTHLY",
          nextRunAt: new Date(),
        },
      });
      await prisma.invoice.update({
        where: { id: s.inv.id },
        data: { recurringInvoiceId: rec.id },
      });
      await refuses(s, (await customerOf(s)).id, "LINKED_DOCUMENT");
      const e = await draft("linkest");
      await prisma.estimate.create({
        data: {
          tenantId: e.tenantId,
          customerId: e.customerId,
          estimateNumber: `EST-${e.tenantId}`,
          subtotal: 100,
          total: 100,
          status: "CONVERTED",
          invoiceId: e.inv.id,
        },
      });
      await refuses(e, (await customerOf(e)).id, "LINKED_DOCUMENT");
    });

    it("COMMISSION_CLAIMED", async () => {
      const s = await draft("comm");
      const agent = await prisma.salesAgent.create({
        data: { tenantId: s.tenantId, name: "acme agent" },
      });
      await prisma.commissionAccrual.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.inv.id,
          agentId: agent.id,
          customerId: s.customerId,
          basisDate: new Date(),
          baseAmount: 100,
          ratePct: 5,
          rateSource: "AGENT_DEFAULT",
          accruedAmount: 5,
          payableAmount: 5,
          claimedAmount: 5,
        },
      });
      await refuses(s, (await customerOf(s)).id, "COMMISSION_CLAIMED");
    });

    it("TARGET_INVALID: same customer, deleted, supplier-only, walk-in; another business's customer is a 404", async () => {
      const s = await draft("target");
      await refuses(s, s.customerId, "TARGET_INVALID");
      await refuses(s, (await customerOf(s, { deletedAt: new Date() })).id, "TARGET_INVALID");
      await refuses(s, (await customerOf(s, { supplierOnly: true })).id, "TARGET_INVALID");
      await refuses(s, (await customerOf(s, { isWalkIn: true })).id, "TARGET_INVALID");
      const other = await seed("foreign", { status: "DRAFT" });
      await expect(move(s, other.customerId)).rejects.toMatchObject({ status: 404 });
      expect(await customerIdOf(s)).toBe(s.customerId);
    });

    it("TOTALS_WOULD_CHANGE: exemption differs; currency differs; an exempt target with stored category tax", async () => {
      const s = await draft("tot-ex", { lines: [TAXED], header: { taxAmount: 10, total: 110 } });
      await refuses(s, (await customerOf(s, { isTaxExempt: true })).id, "TOTALS_WOULD_CHANGE");
      await refuses(s, (await customerOf(s, { currency: "CAD" })).id, "TOTALS_WOULD_CHANGE");
      const c = await draft("tot-cat", { header: { taxAmount: 5, total: 105 } });
      await prisma.customer.update({ where: { id: c.customerId }, data: { isTaxExempt: true } });
      await prisma.invoiceItem.update({
        where: { id: c.rows[0].id },
        data: { categoryTaxAmount: 5 },
      });
      await refuses(c, (await customerOf(c, { isTaxExempt: true })).id, "TOTALS_WOULD_CHANGE");
    });

    it("FILED_PERIOD: a GENERATED filing, a LOCKED one, and a tobacco report each refuse", async () => {
      for (const [label, status] of [
        ["gen", "GENERATED"],
        ["lock", "LOCKED"],
      ] as const) {
        const s = await draft(`filed-${label}`);
        const cat = await prisma.trackedCategory.create({
          data: { tenantId: s.tenantId, name: `tracked w1850 ${s.tenantId}` },
        });
        await prisma.invoiceItem.update({
          where: { id: s.rows[0].id },
          data: { trackedCategoryId: cat.id },
        });
        await prisma.regulatedSalesLedger.create({
          data: {
            tenantId: s.tenantId,
            trackedCategoryId: cat.id,
            entryType: "SALE",
            invoiceId: s.inv.id,
            invoiceItemId: s.rows[0].id,
            qty: 2,
            netSales: 100,
            soldAt: new Date("2031-02-10T12:00:00Z"),
            periodBucket: "2031-02",
          },
        });
        await prisma.regulatedFiling.create({
          data: {
            tenantId: s.tenantId,
            trackedCategoryId: cat.id,
            reportTemplate: "GENERIC",
            periodKey: "2031-02",
            periodStart: new Date("2031-02-01T00:00:00Z"),
            periodEnd: new Date("2031-03-01T00:00:00Z"),
            status,
            rows: [],
            ...(status === "LOCKED" ? { lockedAt: new Date("2031-03-02T00:00:00Z") } : {}),
          },
        });
        await refuses(s, (await customerOf(s)).id, "FILED_PERIOD");
      }
      const t = await draft("filed-tob");
      const cat = await prisma.trackedCategory.create({
        data: { tenantId: t.tenantId, name: `tobacco w1850 ${t.tenantId}` },
      });
      await prisma.regulatedSalesLedger.create({
        data: {
          tenantId: t.tenantId,
          trackedCategoryId: cat.id,
          entryType: "SALE",
          invoiceId: t.inv.id,
          invoiceItemId: t.rows[0].id,
          qty: 2,
          netSales: 100,
          soldAt: new Date("2031-04-10T12:00:00Z"),
          periodBucket: "2031-04",
        },
      });
      await prisma.tobaccoReport.create({
        data: {
          tenantId: t.tenantId,
          periodYear: 2031,
          periodMonth: 4,
          periodStart: new Date("2031-04-01T00:00:00Z"),
          periodEnd: new Date("2031-05-01T00:00:00Z"),
          status: "GENERATED",
          rows: [],
        },
      });
      await refuses(t, (await customerOf(t)).id, "FILED_PERIOD");
    });

    it("selling restriction for the new customer: its own refusal, nothing written", async () => {
      const s = await draft("restrict");
      const b = await customerOf(s);
      restrictions.assertLinesSellable.mockRejectedValueOnce(
        new ConflictException({ code: "RESTRICTION_WARNING" }),
      );
      await expect(move(s, b.id)).rejects.toMatchObject({
        response: { code: "RESTRICTION_WARNING" },
      });
      expect(await customerIdOf(s)).toBe(s.customerId);
      expect(await auditRows(s)).toBe(0);
      const call = restrictions.assertLinesSellable.mock.calls.at(-1)![0];
      expect(call).toMatchObject({ customerId: b.id, document: "INVOICE", channel: "STAFF" });
    });
  });

  it("an acknowledged move stamps the override once, in the move's own transaction, after the customer write", async () => {
    const s = await draft("stamp");
    const b = await customerOf(s);
    const stamp = jest.fn(async (_tx: unknown, invoiceId: string) => {
      // the stamp runs inside the move's tx, so it already sees the new customer
      const row = await prisma.invoice.findUnique({ where: { id: invoiceId } });
      expect(row!.customerId).toBe(s.customerId); // other connections still see the old one until commit
    });
    restrictions.assertLinesSellable.mockResolvedValueOnce({ stamp, recheck: jest.fn() });
    await move(s, b.id);
    expect(stamp).toHaveBeenCalledTimes(1);
    expect(stamp.mock.calls[0][1]).toBe(s.inv.id);
    expect(await customerIdOf(s)).toBe(b.id);
  });

  it("a refused restriction (no ack) never stamps and writes nothing", async () => {
    const s = await draft("nostamp");
    const b = await customerOf(s);
    const stamp = jest.fn();
    restrictions.assertLinesSellable.mockRejectedValueOnce(
      new ConflictException({ code: "RESTRICTION_WARNING" }),
    );
    await expect(move(s, b.id)).rejects.toMatchObject({
      response: { code: "RESTRICTION_WARNING" },
    });
    expect(stamp).not.toHaveBeenCalled();
    expect(await customerIdOf(s)).toBe(s.customerId);
  });

  it("a send or edit that commits after the editor loaded makes the move 409 STALE", async () => {
    const s = await draft("stale");
    const b = await customerOf(s);
    const old = await token(s.inv.id);
    await new Promise((r) => setTimeout(r, 15));
    await prisma.invoice.update({ where: { id: s.inv.id }, data: { notes: "edited elsewhere" } });
    await refuses(s, b.id, "STALE", {}, { expectedUpdatedAt: old });
  });

  it("a payment writer after the move cannot reach the invoice by the old customer", async () => {
    const s = await draft("race");
    const b = await customerOf(s);
    await move(s, b.id);
    await expect(
      run(s.tenantId, () =>
        h.ctx.invoicesService.recordStandalonePayment(
          {
            customerId: s.customerId,
            totalAmount: 10,
            method: "CASH",
            allocations: [{ invoiceId: s.inv.id, amount: 10 }],
          } as never,
          { by: TEST_RECORDER } as never,
        ),
      ),
    ).rejects.toMatchObject({ status: 404 });
    // an advance of the old customer cannot be applied to the moved invoice (B808)
    const ap = await prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        amount: 10,
        balance: 10,
        method: "CASH",
      },
    });
    const { customers } = buildDbPaymentServices(prisma);
    await expect(
      run(s.tenantId, () =>
        customers.applyAdvancePaymentToInvoice(
          ap.id,
          { invoiceId: s.inv.id },
          s.customerId,
          TEST_RECORDER,
        ),
      ),
    ).rejects.toMatchObject({ response: { code: "ADVANCE_CUSTOMER_MISMATCH" } });
    expect(await customerIdOf(s)).toBe(b.id);
  });

  it("a payment that commits after the pre-read, before the lock, is refused on the LOCKED row (mutation probe c2)", async () => {
    const s = await draft("lockedre");
    const b = await customerOf(s);
    let held!: () => void;
    const inTx = new Promise<void>((r) => (held = r));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // A second session holds the invoice row; the move passes its pre-read, then waits on the lock.
    const holder = (prisma as any).$transaction(async (tx: any) => {
      await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${s.inv.id} FOR UPDATE`;
      held();
      await gate;
      await tx.invoicePayment.create({
        data: {
          invoiceId: s.inv.id,
          amount: 10,
          method: "CASH",
          status: "PAID",
          tenantId: s.tenantId,
        },
      });
    });
    await inTx;
    const racing = move(s, b.id).catch((e: unknown) => e);
    await waitForBlockedSession(prisma as never); // the move really waits on the row lock
    release();
    await holder;
    expect(await racing).toMatchObject({
      response: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "PAYMENT_RECORDED" },
    });
    expect(await customerIdOf(s)).toBe(s.customerId);
    expect(await auditRows(s)).toBe(0);
  }, 60_000);

  it("the commission sync runs after the customer write: no accrual stamped with the old customer survives", async () => {
    const s = await draft("accr");
    const b = await customerOf(s);
    const agent = await prisma.salesAgent.create({
      data: { tenantId: s.tenantId, name: "acme agent" },
    });
    await prisma.commissionAccrual.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.inv.id,
        agentId: agent.id,
        customerId: s.customerId,
        basisDate: new Date(),
        baseAmount: 0,
        ratePct: 0,
        rateSource: "NONE",
        accruedAmount: 0,
        payableAmount: 0,
        claimedAmount: 0,
        status: "VOID",
      },
    });
    // The sync of a draft deletes the old customer's unclaimed row whether it runs before or after the write, so the rows
    // cannot show the order: record the customer the invoice carries IN THE TRANSACTION at the moment the sync runs.
    const seen: string[] = [];
    const real = realCommission.syncInvoiceCommissionSafe.bind(realCommission);
    const spy = jest
      .spyOn(realCommission, "syncInvoiceCommissionSafe")
      .mockImplementation(async (id: string, db?: any) => {
        seen.push(
          (await db.invoice.findUnique({ where: { id }, select: { customerId: true } })).customerId,
        );
        return real(id, db);
      });
    try {
      await move(s, b.id, {}, moverReal);
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([b.id]);
    const stamps = await prisma.commissionAccrual.findMany({ where: { invoiceId: s.inv.id } });
    expect(stamps.map((a) => a.customerId)).toEqual(stamps.map(() => b.id));
    expect(stamps.some((a) => a.customerId === s.customerId)).toBe(false);
  });

  describe("W-1854 (PR-2): a DRAFT invoice of a delivered single-invoice office sale moves with its order", () => {
    const sale = (label: string, o: Parameters<typeof seed>[1] = {}) =>
      draft(label, { withOrder: true, ...o });
    const orderOf = (s: S) => prisma.order.findUniqueOrThrow({ where: { id: s.orderId! } });
    const orderRefuses = (s: S, target: string) =>
      refuses(s, target, "ORDER_LINKED", { nextStep: "OPEN_ORDER" });

    it("T19: Order, Invoice and DeliveryBatch all carry the new customer; order totals, taxRate and commissionRatePct stay", async () => {
      const s = await sale("t19");
      const b = await customerOf(s);
      await prisma.order.update({
        where: { id: s.orderId! },
        data: { commissionRatePct: 7.5, taxRate: 0.1, taxRateSource: "TENANT_DEFAULT" },
      });
      const batch = await prisma.deliveryBatch.create({
        data: { tenantId: s.tenantId, customerId: s.customerId },
      });
      await prisma.invoice.update({ where: { id: s.inv.id }, data: { deliveryBatchId: batch.id } });
      const before = await orderOf(s);
      await move(s, b.id);
      const after = await orderOf(s);
      expect(after.customerId).toBe(b.id);
      expect(await customerIdOf(s)).toBe(b.id);
      expect(
        (await prisma.deliveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).customerId,
      ).toBe(b.id);
      expect({
        subtotal: String(after.subtotal),
        total: String(after.total),
        tax: String(after.tax),
        taxRate: String(after.taxRate),
        commissionRatePct: String(after.commissionRatePct),
        status: after.status,
      }).toEqual({
        subtotal: String(before.subtotal),
        total: String(before.total),
        tax: String(before.tax),
        taxRate: String(before.taxRate),
        commissionRatePct: "7.5",
        status: "DELIVERED",
      });
      expect(await auditRows(s)).toBe(1);
    });

    it("W-1909 PR-2: an ORDER_LINKED refusal names the first failing rule as `detail`, on the pre-read", async () => {
      const s = await sale("detail");
      await prisma.order.update({ where: { id: s.orderId! }, data: { counterSale: true } });
      await refuses(s, (await customerOf(s)).id, "ORDER_LINKED", {
        nextStep: "OPEN_ORDER",
        detail: "COUNTER_SALE",
      });
    });

    it("T20: each order condition refuses ORDER_LINKED and writes nothing", async () => {
      const cases: Array<[string, (s: S) => Promise<unknown>]> = [
        [
          "confirmed",
          (s) => prisma.order.update({ where: { id: s.orderId! }, data: { status: "CONFIRMED" } }),
        ],
        [
          "partial",
          (s) =>
            prisma.order.update({
              where: { id: s.orderId! },
              data: { status: "PARTIALLY_DELIVERED" },
            }),
        ],
        [
          "counter",
          (s) => prisma.order.update({ where: { id: s.orderId! }, data: { counterSale: true } }),
        ],
        [
          "portal",
          (s) =>
            prisma.order.update({
              where: { id: s.orderId! },
              data: { source: "APP", sourceRecorded: true },
            }),
        ],
        [
          "exempt-src",
          (s) =>
            prisma.order.update({
              where: { id: s.orderId! },
              data: { taxRateSource: "CUSTOMER_EXEMPT" },
            }),
        ],
        [
          "second-invoice",
          (s) =>
            prisma.invoice.create({
              data: {
                tenantId: s.tenantId,
                customerId: s.customerId,
                orderId: s.orderId,
                invoiceNumber: `INV-2ND-${s.tenantId}`,
                status: "SENT",
                subtotal: 1,
                total: 1,
              },
            }),
        ],
        [
          "shared-batch",
          async (s) => {
            const batch = await prisma.deliveryBatch.create({
              data: { tenantId: s.tenantId, customerId: s.customerId },
            });
            await prisma.invoice.update({
              where: { id: s.inv.id },
              data: { deliveryBatchId: batch.id },
            });
            await prisma.invoice.create({
              data: {
                tenantId: s.tenantId,
                customerId: s.customerId,
                invoiceNumber: `INV-B-${s.tenantId}`,
                status: "VOID",
                subtotal: 1,
                total: 1,
                deliveryBatchId: batch.id,
              },
            });
          },
        ],
        [
          "return-rejected",
          (s) =>
            prisma.return.create({
              data: {
                tenantId: s.tenantId,
                orderId: s.orderId!,
                customerId: s.customerId,
                reason: "EXCESS_ORDER",
                status: "REJECTED",
              },
            }),
        ],
        [
          "return-source",
          async (s) => {
            const other = await prisma.order.create({
              data: {
                tenantId: s.tenantId,
                customerId: s.customerId,
                orderNumber: `ORD-OTHER-${s.tenantId}`,
                status: "DELIVERED",
              },
            });
            const r = await prisma.return.create({
              data: {
                tenantId: s.tenantId,
                orderId: other.id,
                customerId: s.customerId,
                reason: "EXCESS_ORDER",
                status: "PENDING",
              },
            });
            await prisma.returnItem.create({
              data: {
                tenantId: s.tenantId,
                returnId: r.id,
                productId: s.product.id,
                qty: 1,
                sourceOrderId: s.orderId,
              },
            });
          },
        ],
        [
          "credit-note",
          async (s) => {
            const cn = await prisma.creditNote.create({
              data: {
                tenantId: s.tenantId,
                creditNoteNumber: `CN-${s.tenantId}`,
                customerId: s.customerId,
                amount: 5,
                status: "VOID",
              },
            });
            await prisma.orderCreditNote.create({
              data: { tenantId: s.tenantId, orderId: s.orderId!, creditNoteId: cn.id },
            });
          },
        ],
        [
          "transaction",
          (s) =>
            prisma.transaction.create({
              data: {
                tenantId: s.tenantId,
                customerId: s.customerId,
                orderId: s.orderId,
                totalOwed: 100,
              },
            }),
        ],
        [
          "change-request",
          (s) =>
            prisma.changeRequest.create({
              data: { tenantId: s.tenantId, orderId: s.orderId!, type: "NOTE", payload: {} },
            }),
        ],
        [
          "review-flag",
          (s) =>
            prisma.orderReviewFlag.create({
              data: { tenantId: s.tenantId, orderId: s.orderId!, kind: "RESTRICTED", detail: {} },
            }),
        ],
        [
          "template",
          async (s) => {
            const t = await prisma.orderTemplate.create({
              data: {
                tenantId: s.tenantId,
                customerId: s.customerId,
                name: "acme weekly",
                daysOfWeek: [1],
              },
            });
            await prisma.order.update({ where: { id: s.orderId! }, data: { templateId: t.id } });
          },
        ],
      ];
      for (const [label, arrange] of cases) {
        const s = await sale(`t20-${label}`);
        const b = await customerOf(s);
        await arrange(s);
        // eslint-disable-next-line no-await-in-loop
        await orderRefuses(s, b.id).catch((e) => {
          throw new Error(`case ${label}: ${e.message}`);
        });
        expect((await orderOf(s)).customerId).toBe(s.customerId);
      }
    });

    it("a VOID second invoice, a resolved review flag and a legacy APP row do not refuse", async () => {
      const s = await sale("t20-ok");
      const b = await customerOf(s);
      await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.orderId,
          invoiceNumber: `INV-V-${s.tenantId}`,
          status: "VOID",
          subtotal: 1,
          total: 1,
        },
      });
      await prisma.orderReviewFlag.create({
        data: {
          tenantId: s.tenantId,
          orderId: s.orderId!,
          kind: "RESTRICTED",
          detail: {},
          resolvedAt: new Date(),
          resolution: "checked by staff",
        },
      });
      await move(s, b.id); // source APP with sourceRecorded false (the column default) is a legacy row, not the portal
      expect((await orderOf(s)).customerId).toBe(b.id);
    });

    it("a return that committed first makes the move refuse; one waiting on the Order lock is refused afterwards (ORDER_CUSTOMER_CHANGED)", async () => {
      const s = await sale("t20-race");
      const b = await customerOf(s);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const inTx = new Promise<void>((r) => (locked = r));
      const holder = prisma.$transaction(async (tx: any) => {
        await tx.$executeRaw`SELECT id FROM "Order" WHERE id = ${s.orderId} FOR UPDATE`;
        locked();
        await gate;
        await tx.return.create({
          data: {
            tenantId: s.tenantId,
            orderId: s.orderId,
            customerId: s.customerId,
            reason: "EXCESS_ORDER",
            status: "PENDING",
          },
        });
      });
      await inTx;
      const racing = move(s, b.id).catch((e: unknown) => e);
      await waitForBlockedSession(prisma as never); // the move really waits on the Order row lock
      release();
      await holder;
      expect(await racing).toMatchObject({
        response: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "ORDER_LINKED" },
      });
      expect((await orderOf(s)).customerId).toBe(s.customerId);
      expect(await auditRows(s)).toBe(0);
    }, 60_000);
  });

  describe("W-1909: a VOID invoice moves to an active customer and stays VOID", () => {
    const voided = (label: string, o: Parameters<typeof seed>[1] = {}) =>
      seed(label, { status: "VOID", lines: [PLAIN], ...o });
    const userOf = async (customerId: string) =>
      (await prisma.customer.findUniqueOrThrow({ where: { id: customerId } })).userId;
    const setUserStatus = async (customerId: string, status: "ACTIVE" | "INACTIVE" | "SUSPENDED") =>
      prisma.user.update({ where: { id: await userOf(customerId) }, data: { status } });
    const invoiceOf = (s: S) => prisma.invoice.findUniqueOrThrow({ where: { id: s.inv.id } });
    const billed = async (s: S) => {
      const inv = await prisma.invoice.findUniqueOrThrow({
        where: { id: s.inv.id },
        include: { items: { orderBy: { id: "asc" } } },
      });
      return {
        figures: [inv.subtotal, inv.taxAmount, inv.discount, inv.shippingFee, inv.total].map(
          String,
        ),
        lines: inv.items.map((i) =>
          [i.unitPrice, i.taxRate, i.subtotal, i.categoryTaxAmount, i.qty].map(String),
        ),
        terms: [inv.terms, inv.notes, inv.paymentTermsLabel, inv.voidedAt, inv.issueDate],
      };
    };
    const ledger = (s: S) =>
      prisma.regulatedSalesLedger.findMany({
        where: { invoiceId: s.inv.id },
        orderBy: { id: "asc" },
      });
    /** A regulated SALE row of the invoice in `bucket`, and (optionally) its REVERSAL in `reversalBucket`. */
    const regulate = async (s: S, bucket: string, reversalBucket?: string) => {
      const cat = await prisma.trackedCategory.create({
        data: { tenantId: s.tenantId, name: `tobacco w1909 ${s.tenantId}` },
      });
      const row = (entryType: "SALE" | "REVERSAL", periodBucket: string) =>
        prisma.regulatedSalesLedger.create({
          data: {
            tenantId: s.tenantId,
            trackedCategoryId: cat.id,
            entryType,
            invoiceId: s.inv.id,
            invoiceItemId: s.rows[0].id,
            qty: entryType === "SALE" ? 2 : -2,
            netSales: entryType === "SALE" ? 100 : -100,
            soldAt: new Date(`${periodBucket}-10T12:00:00Z`),
            periodBucket,
          },
        });
      await row("SALE", bucket);
      if (reversalBucket) await row("REVERSAL", reversalBucket);
      return cat;
    };

    it("T1: moves a VOID order-less invoice; it stays VOID, every billed column unchanged, one audit row", async () => {
      const s = await voided("t1", {
        lines: [TAXED],
        header: { taxAmount: 10, total: 110 },
      });
      const b = await customerOf(s);
      await prisma.invoice.update({
        where: { id: s.inv.id },
        data: {
          pdfUrl: "https://example.com/old.pdf",
          viewedAt: new Date(),
          billTo: { name: "acme old" },
          shipTo: { name: "acme old dock" },
        },
      });
      const before = await billed(s);
      const out: any = await move(s, b.id, { reason: "wrong account" });
      expect(out.customerId).toBe(b.id);
      const after = await invoiceOf(s);
      expect(after.customerId).toBe(b.id);
      expect(after.status).toBe("VOID");
      expect(await billed(s)).toEqual(before);
      expect([after.pdfUrl, after.viewedAt, after.billTo, after.shipTo]).toEqual([
        null,
        null,
        null,
        null,
      ]);
      expect(await auditRows(s)).toBe(1);
    });

    it("T2: a VOID invoice of an admitted delivered office order moves with its order and batch; all stay on B, invoice VOID", async () => {
      const s = await voided("t2", { withOrder: true });
      const b = await customerOf(s);
      const batch = await prisma.deliveryBatch.create({
        data: { tenantId: s.tenantId, customerId: s.customerId },
      });
      await prisma.invoice.update({ where: { id: s.inv.id }, data: { deliveryBatchId: batch.id } });
      await move(s, b.id);
      expect((await invoiceOf(s)).customerId).toBe(b.id);
      expect((await invoiceOf(s)).status).toBe("VOID");
      expect((await prisma.order.findUniqueOrThrow({ where: { id: s.orderId! } })).customerId).toBe(
        b.id,
      );
      expect(
        (await prisma.deliveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).customerId,
      ).toBe(b.id);
    });

    it("T3: a VOID invoice whose order has a live re-issued invoice refuses ORDER_LINKED; nothing written", async () => {
      const s = await voided("t3", { withOrder: true });
      await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.orderId,
          invoiceNumber: `INV-RE-${s.tenantId}`,
          status: "SENT",
          subtotal: 100,
          total: 100,
        },
      });
      await refuses(s, (await customerOf(s)).id, "ORDER_LINKED", { nextStep: "OPEN_ORDER" });
      expect((await prisma.order.findUniqueOrThrow({ where: { id: s.orderId! } })).customerId).toBe(
        s.customerId,
      );
    });

    it("T4a: a VOID invoice with regulated ledger rows and no filing moves; the rows' ids and count are unchanged", async () => {
      const s = await voided("t4a");
      await regulate(s, "2031-07", "2031-08");
      const b = await customerOf(s);
      const before = (await ledger(s)).map((r) => r.id);
      expect(before).toHaveLength(2);
      await move(s, b.id);
      const after = await invoiceOf(s);
      expect([after.customerId, after.status]).toEqual([b.id, "VOID"]);
      expect((await ledger(s)).map((r) => r.id)).toEqual(before);
    });

    it("T4b: a VOID invoice whose SALE month has a filing is refused FILED_PERIOD with the void sentence and no step; customer still A", async () => {
      const s = await voided("t4b");
      const cat = await regulate(s, "2031-02");
      await prisma.regulatedFiling.create({
        data: {
          tenantId: s.tenantId,
          trackedCategoryId: cat.id,
          reportTemplate: "GENERIC",
          periodKey: "2031-02",
          periodStart: new Date("2031-02-01T00:00:00Z"),
          periodEnd: new Date("2031-03-01T00:00:00Z"),
          status: "GENERATED",
          rows: [],
        },
      });
      await refuses(s, (await customerOf(s)).id, "FILED_PERIOD", {
        nextStep: null,
        message:
          "This invoice's tax month is already filed, so its customer can't change. Create a new invoice for the right customer.",
      });
      expect(await customerIdOf(s)).toBe(s.customerId);
    });

    it("T4c: a VOID invoice whose REVERSAL month has a tobacco report is refused FILED_PERIOD; customer still A", async () => {
      const s = await voided("t4c");
      await regulate(s, "2031-05", "2031-06"); // the sale month is clean; the void's reversal month has a report
      await prisma.tobaccoReport.create({
        data: {
          tenantId: s.tenantId,
          periodYear: 2031,
          periodMonth: 6,
          periodStart: new Date("2031-06-01T00:00:00Z"),
          periodEnd: new Date("2031-07-01T00:00:00Z"),
          status: "GENERATED",
          rows: [],
        },
      });
      await refuses(s, (await customerOf(s)).id, "FILED_PERIOD");
      expect(await customerIdOf(s)).toBe(s.customerId);
    });

    it("a VOID invoice still refuses every other cause it refused as a draft (PAYMENT_RECORDED here)", async () => {
      const s = await voided("t4p");
      await prisma.invoicePayment.create({
        data: {
          invoiceId: s.inv.id,
          amount: 10,
          method: "CASH",
          status: "PAID",
          tenantId: s.tenantId,
        } as never,
      });
      await refuses(s, (await customerOf(s)).id, "PAYMENT_RECORDED");
    });

    it("T6: an INACTIVE and a SUSPENDED target are refused TARGET_INACTIVE, on a draft and on a void invoice; customer still A", async () => {
      for (const [label, make] of [
        ["draft", draft],
        ["void", voided],
      ] as const) {
        const s = await make(`t6-${label}`);
        for (const status of ["INACTIVE", "SUSPENDED"] as const) {
          const b = await customerOf(s);
          await setUserStatus(b.id, status);
          await refuses(s, b.id, "TARGET_INACTIVE", {
            nextStep: null,
            message: `${b.businessName} is inactive. Pick an active customer.`,
          });
        }
        expect(await customerIdOf(s)).toBe(s.customerId);
      }
    });

    it("T7: a move back to the previous customer is not refused TARGET_INACTIVE, even when that customer is now inactive; another inactive one still is", async () => {
      const s = await voided("t7");
      const b = await customerOf(s);
      const c = await customerOf(s);
      await move(s, b.id);
      await setUserStatus(s.customerId, "INACTIVE");
      await setUserStatus(c.id, "INACTIVE");
      await refuses(s, c.id, "TARGET_INACTIVE");
      const out: any = await move(s, s.customerId); // the Undo: A is the `before` of the latest move
      expect(out.customerId).toBe(s.customerId);
      await refuses(s, c.id, "TARGET_INACTIVE"); // the exemption is that one customer, not every inactive one
    });

    it("T10: a move clears every line's old restriction stamp (only the mover's survives); unvoid then holds no stale coverage", async () => {
      const s = await voided("t10", { withOrder: true });
      const b = await customerOf(s);
      await prisma.invoiceItem.update({
        where: { id: s.rows[0].id },
        data: {
          restrictionOverrideReason: "approved for A",
          restrictionOverrideBy: "u1",
          restrictionOverrideAt: new Date(),
          restrictionOverrideRuleIds: ["r1:CA"],
        },
      });
      const stamp = jest.fn(async (tx: any, invoiceId: string) => {
        await tx.invoiceItem.updateMany({
          where: { invoiceId },
          data: { restrictionOverrideReason: "mover ack", restrictionOverrideRuleIds: ["r2:NV"] },
        });
      });
      restrictions.assertLinesSellable.mockResolvedValueOnce({ stamp, recheck: jest.fn() });
      await move(s, b.id);
      const line = await prisma.invoiceItem.findUniqueOrThrow({ where: { id: s.rows[0].id } });
      expect([line.restrictionOverrideReason, line.restrictionOverrideRuleIds]).toEqual([
        "mover ack",
        ["r2:NV"],
      ]);
      // the mover's stamp writes no actor, so the old customer's approver must be gone too
      expect(line.restrictionOverrideBy).toBeNull();
      // without a mover acknowledgement nothing is left at all, and unvoid judges the line with no held stamp
      const s2 = await voided("t10b", { withOrder: true });
      const b2 = await customerOf(s2);
      await prisma.invoiceItem.update({
        where: { id: s2.rows[0].id },
        data: {
          restrictionOverrideReason: "approved for A",
          restrictionOverrideBy: "u1",
          restrictionOverrideAt: new Date(),
          restrictionOverrideRuleIds: ["r1:CA"],
        },
      });
      await move(s2, b2.id);
      const cleared = await prisma.invoiceItem.findUniqueOrThrow({ where: { id: s2.rows[0].id } });
      expect([
        cleared.restrictionOverrideReason,
        cleared.restrictionOverrideBy,
        cleared.restrictionOverrideAt,
        cleared.restrictionOverrideRuleIds,
      ]).toEqual([null, null, null, []]);
      const gate = (h.ctx.invoicesService as any).sellingRestrictions
        .assertLinesSellable as jest.Mock;
      gate.mockClear();
      await run(s2.tenantId, () =>
        h.ctx.invoicesService.unvoidInvoice(s2.inv.id, s2.actor("TENANT_ADMIN")),
      );
      const call = gate.mock.calls[0][0];
      expect(call.customerId).toBe(b2.id);
      expect(
        call.held.map(
          (x: { restrictionOverrideRuleIds: string[] }) => x.restrictionOverrideRuleIds,
        ),
      ).toEqual([[]]);
    });

    it("T11: unvoid after a move judges the new customer at the order's kind (the move did too) and re-claims invoicedQty", async () => {
      const s = await voided("t11", { withOrder: true });
      const b = await customerOf(s);
      await prisma.order.update({ where: { id: s.orderId! }, data: { fulfillPath: "PICKUP" } });
      const item = await prisma.orderItem.create({
        data: {
          orderId: s.orderId!,
          productId: s.product.id,
          qty: 2,
          unitPrice: 50,
          subtotal: 100,
          invoicedQty: 0,
          tenantId: s.tenantId,
        } as never,
      });
      await prisma.invoiceItem.update({
        where: { id: s.rows[0].id },
        data: { orderItemId: item.id },
      });
      restrictions.assertLinesSellable.mockClear();
      await move(s, b.id);
      const moveCall = restrictions.assertLinesSellable.mock.calls.at(-1)![0];
      const gate = (h.ctx.invoicesService as any).sellingRestrictions
        .assertLinesSellable as jest.Mock;
      gate.mockClear();
      const out: any = await run(s.tenantId, () =>
        h.ctx.invoicesService.unvoidInvoice(s.inv.id, s.actor("TENANT_ADMIN")),
      );
      const unvoidCall = gate.mock.calls[0][0];
      expect(moveCall).toMatchObject({ customerId: b.id, fulfilmentKind: "PICKUP" });
      expect(unvoidCall).toMatchObject({ customerId: b.id, fulfilmentKind: "PICKUP" });
      expect(out).toMatchObject({ status: "DRAFT", customerId: b.id });
      expect(
        Number((await prisma.orderItem.findUniqueOrThrow({ where: { id: item.id } })).invoicedQty),
      ).toBe(2);
    });

    it("T12: a move clears billTo and shipTo, on a draft and on a void invoice", async () => {
      for (const [label, make] of [
        ["draft", draft],
        ["void", voided],
      ] as const) {
        const s = await make(`t12-${label}`);
        await prisma.invoice.update({
          where: { id: s.inv.id },
          data: { billTo: { name: "acme old" }, shipTo: { name: "acme old dock" } },
        });
        await move(s, (await customerOf(s)).id);
        const after = await invoiceOf(s);
        expect([after.billTo, after.shipTo]).toEqual([null, null]);
      }
    });

    it("a VOID move writes no commission accrual money (the real sync zero-targets a void invoice)", async () => {
      const s = await voided("t1c");
      const b = await customerOf(s);
      // Seeded so the check can fail: A's agent holds an unclaimed accrual with money on this invoice, and customer B has
      // an agent with a rate above 0 who would earn on an issued invoice.
      const effectiveFrom = new Date("2020-01-01T00:00:00Z");
      const agentA = await prisma.salesAgent.create({
        data: { tenantId: s.tenantId, name: "acme agent a" },
      });
      const agentB = await prisma.salesAgent.create({
        data: { tenantId: s.tenantId, name: "acme agent b" },
      });
      await prisma.salesAgentRate.create({
        data: { tenantId: s.tenantId, agentId: agentB.id, ratePct: 5, effectiveFrom },
      });
      await prisma.agentAssignment.create({
        data: { tenantId: s.tenantId, customerId: b.id, agentId: agentB.id, effectiveFrom },
      });
      await prisma.commissionAccrual.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.inv.id,
          agentId: agentA.id,
          customerId: s.customerId,
          basisDate: new Date(),
          baseAmount: 100,
          ratePct: 5,
          rateSource: "AGENT_DEFAULT",
          accruedAmount: 5,
          payableAmount: 5,
          claimedAmount: 0,
        },
      });
      const before = await prisma.commissionAccrual.findMany({ where: { invoiceId: s.inv.id } });
      expect(before.map((r) => Number(r.accruedAmount))).toEqual([5]);
      await move(s, b.id, {}, moverReal);
      const rows = await prisma.commissionAccrual.findMany({ where: { invoiceId: s.inv.id } });
      // The real sync zero-targets a void invoice: A's unclaimed row (nothing claimed, no adjustments) is deleted, and B's
      // agent earns no new row, so no money is left; any row that does remain carries customer B and zeros.
      expect(
        rows.filter((r) => Number(r.accruedAmount) !== 0 || Number(r.payableAmount) !== 0),
      ).toEqual([]);
      expect(rows.every((r) => r.customerId === b.id)).toBe(true);
      expect(rows.some((r) => r.agentId === agentB.id)).toBe(false);
    });
  });

  describe("W-1909: unvoid after a move judges the customer it restores", () => {
    const unvoid = (s: S, invoiceId: string) =>
      run(s.tenantId, () =>
        h.ctx.invoicesService.unvoidInvoice(invoiceId, s.actor("TENANT_ADMIN")),
      );
    const voidSibling = async (s: S, label: string) => {
      const sib = await prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.orderId,
          invoiceNumber: `INV-SIB-${label}-${s.tenantId}`,
          status: "VOID",
          subtotal: 100,
          total: 100,
        },
      });
      await prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: sib.id,
          productId: s.product.id,
          description: "widget sib",
          position: 0,
          qty: 2,
          unitPrice: 50,
          subtotal: 100,
        },
      });
      return sib;
    };

    it("T9: a VOID sibling left with the old customer is refused ORDER_CUSTOMER_CHANGED at unvoid; nothing written", async () => {
      const s = await draft("t9", { withOrder: true });
      const b = await customerOf(s);
      const sib = await voidSibling(s, "t9");
      await move(s, b.id); // the order, and this invoice, now belong to B
      await expect(unvoid(s, sib.id)).rejects.toMatchObject({
        status: 409,
        response: {
          code: "ORDER_CUSTOMER_CHANGED",
          message: expect.stringContaining("Open the order"),
        },
      });
      const after = await prisma.invoice.findUniqueOrThrow({ where: { id: sib.id } });
      expect(after.status).toBe("VOID");
      expect(after.customerId).toBe(s.customerId);
    });
  });
  describe("W-1915: a move never splits a payment group across two customers", () => {
    const TILL_ADMIN = { sub: "w1915-till", role: "TENANT_ADMIN" };
    /** One $150 check (group G) over X ($100) and Y ($50), both of customer A. X's leg is voided first. */
    const split = async (label: string) => {
      const x = await seed(label, { status: "PAID", lines: [PLAIN] });
      const y = await prisma.invoice.create({
        data: {
          tenantId: x.tenantId,
          customerId: x.customerId,
          invoiceNumber: `INV-Y-${label}-${x.tenantId}`,
          status: "PAID",
          subtotal: 50,
          total: 50,
        },
      });
      const groupId = randomUUID();
      const leg = (invoiceId: string, amount: number) =>
        prisma.invoicePayment.create({
          data: {
            tenantId: x.tenantId,
            invoiceId,
            amount,
            method: "CHECK",
            reference: "CHK 1915",
            paidAt: new Date("2026-12-01T15:00:00Z"),
            status: "PAID",
            paymentGroupId: groupId,
          } as never,
        });
      const px = await leg(x.inv.id, 100);
      const py = await leg(y.id, 50);
      return { x, y, px, py, groupId };
    };
    const asStaff = <T>(s: S, fn: () => Promise<T>) => run(s.tenantId, fn);
    const voidLeg = (s: S, invoiceId: string, paymentId: string) =>
      asStaff(s, () =>
        h.ctx.invoicesService.voidPayment(invoiceId, paymentId, TILL_ADMIN as never),
      );
    const bounce = (s: S, invoiceId: string, paymentId: string) =>
      asStaff(s, () =>
        h.ctx.invoicesService.setCheckStatus(
          invoiceId,
          paymentId,
          { status: "BOUNCED", nsfFeeAmount: 25 } as never,
          TILL_ADMIN as never,
        ),
      );

    it("W-1915 T1: a VOID invoice whose voided check leg shares a receipt with a PAID invoice of A is refused PAYMENT_GROUP; customer still A", async () => {
      const { x, px } = await split("w15t1");
      await prisma.invoicePayment.update({ where: { id: px.id }, data: { status: "VOID" } });
      await prisma.invoice.update({ where: { id: x.inv.id }, data: { status: "VOID" } });
      const b = await customerOf(x);
      await refuses(x, b.id, "PAYMENT_GROUP", { nextStep: null });
      expect(await customerIdOf(x)).toBe(x.customerId);
    });

    it("W-1915 T2 (real DB): one $150 check over X $100 and Y $50; void X's leg, void X, move refused; bouncing Y's leg with a $25 fee lands", async () => {
      const { x, y, py, px } = await split("w15t2");
      await voidLeg(x, x.inv.id, px.id);
      await asStaff(x, () => h.ctx.invoicesService.voidInvoice(x.inv.id, TILL_ADMIN as never));
      const b = await customerOf(x);
      await refuses(x, b.id, "PAYMENT_GROUP");
      await bounce(x, y.id, py.id);
      expect((await prisma.invoicePayment.findUniqueOrThrow({ where: { id: py.id } })).status).toBe(
        "VOID",
      );
      const yAfter = await prisma.invoice.findUniqueOrThrow({
        where: { id: y.id },
        include: { items: true, payments: true },
      });
      expect(["SENT", "OVERDUE"]).toContain(yAfter.status);
      const paid = yAfter.payments
        .filter((p) => p.status === "PAID")
        .reduce((a, p) => a + Number(p.amount), 0);
      expect(Math.round((Number(yAfter.total) - paid) * 100) / 100).toBe(75);
      const open = await prisma.invoice.findMany({
        where: {
          tenantId: x.tenantId,
          customerId: x.customerId,
          status: { in: ["SENT", "OVERDUE"] },
        },
      });
      expect(open.map((i) => i.id)).toContain(y.id);
      expect(await prisma.invoice.count({ where: { customerId: b.id } })).toBe(0);
    }, 60_000);

    it("W-1915 T3: the DRAFT route (void X's leg, revert X to draft) is refused PAYMENT_GROUP", async () => {
      const { x, px } = await split("w15t3");
      await voidLeg(x, x.inv.id, px.id);
      await prisma.invoice.update({ where: { id: x.inv.id }, data: { status: "SENT" } });
      await asStaff(x, () =>
        h.ctx.invoicesService.revertInvoiceToDraft(x.inv.id, x.actor("TENANT_ADMIN")),
      );
      expect((await prisma.invoice.findUniqueOrThrow({ where: { id: x.inv.id } })).status).toBe(
        "DRAFT",
      );
      const b = await customerOf(x);
      await refuses(x, b.id, "PAYMENT_GROUP");
      expect(await customerIdOf(x)).toBe(x.customerId);
    }, 60_000);

    it("W-1915 T4 (guard): a group already split (X seeded on B) moves back to A; Y's bounce then lands", async () => {
      const { x, y, px, py } = await split("w15t4");
      await prisma.invoicePayment.update({ where: { id: px.id }, data: { status: "VOID" } });
      const b = await customerOf(x);
      await prisma.invoice.update({
        where: { id: x.inv.id },
        data: { status: "VOID", customerId: b.id },
      });
      const back = await run(x.tenantId, async () =>
        mover.move(
          x.inv.id,
          { customerId: x.customerId, expectedUpdatedAt: await token(x.inv.id) } as never,
          x.actor("TENANT_ADMIN"),
        ),
      );
      expect((back as { customerId: string }).customerId).toBe(x.customerId);
      await bounce(x, y.id, py.id);
      expect((await prisma.invoicePayment.findUniqueOrThrow({ where: { id: py.id } })).status).toBe(
        "VOID",
      );
    }, 60_000);

    it("W-1915 T5 (guard): a voided leg whose group has no other invoice does not refuse", async () => {
      const s = await seed("w15t5", { status: "VOID", lines: [PLAIN] });
      await prisma.invoicePayment.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.inv.id,
          amount: 100,
          method: "CHECK",
          status: "VOID",
          paymentGroupId: randomUUID(),
        } as never,
      });
      const b = await customerOf(s);
      const out: any = await move(s, b.id);
      expect(out.customerId).toBe(b.id);
    });
  });

  describe("W-1909 PR-3: one-step move of an unpaid sent invoice (admins)", () => {
    const sentOf = (label: string, status = "SENT", o: Parameters<typeof seed>[1] = {}) =>
      seed(label, { status, lines: [PLAIN], ...o });
    const asOperator = (s: S, target: string, expectedUpdatedAt?: string) =>
      run(s.tenantId, async () =>
        mover.move(
          s.inv.id,
          {
            customerId: target,
            expectedUpdatedAt: expectedUpdatedAt ?? (await token(s.inv.id)),
          } as never,
          s.actor("OPERATOR"),
        ),
      );
    const statusOf = async (s: S) =>
      (await prisma.invoice.findUniqueOrThrow({ where: { id: s.inv.id } })).status;
    const rowsOf = (s: S, action: string) =>
      prisma.auditLog.findMany({
        where: { tenantId: s.tenantId, action, entityId: s.inv.id },
      });
    const NOT_DRAFT_REVERT = { nextStep: "REVERT_TO_DRAFT" };

    it.each(["SENT", "VIEWED", "OVERDUE"])(
      "P1: an admin one-step moves an unpaid %s invoice to a draft on the new customer",
      async (status) => {
        const s = await sentOf(`p1-${status}`, status);
        await prisma.invoice.update({
          where: { id: s.inv.id },
          data: { sentAt: new Date(), pdfUrl: "https://example.com/old.pdf" },
        });
        const b = await customerOf(s);
        const bill = async () => {
          const inv = await prisma.invoice.findUniqueOrThrow({
            where: { id: s.inv.id },
            include: { items: { orderBy: { id: "asc" } } },
          });
          return [
            [inv.subtotal, inv.taxAmount, inv.discount, inv.shippingFee, inv.total].map(String),
            inv.items.map((i) => [i.qty, i.unitPrice, i.subtotal].map(String)),
          ];
        };
        const before = await bill();
        const out: any = await move(s, b.id, { reason: "wrong account" });
        expect(out.customerId).toBe(b.id);
        const after = await prisma.invoice.findUniqueOrThrow({ where: { id: s.inv.id } });
        expect([after.status, after.sentAt, after.pdfUrl, after.customerId]).toEqual([
          "DRAFT",
          null,
          null,
          b.id,
        ]);
        expect(await bill()).toEqual(before);
        expect(await rowsOf(s, "invoice.reverted-to-draft")).toHaveLength(1);
        const moved = await rowsOf(s, "invoice.customer-changed");
        expect(moved).toHaveLength(1);
        expect(moved[0].meta).toMatchObject({ reason: "wrong account" });
      },
    );

    it("P2: a SENT invoice of an admitted delivered order moves with its order and batch", async () => {
      const s = await sentOf("p2", "SENT", { withOrder: true });
      const batch = await prisma.deliveryBatch.create({
        data: { tenantId: s.tenantId, customerId: s.customerId },
      });
      await prisma.invoice.update({ where: { id: s.inv.id }, data: { deliveryBatchId: batch.id } });
      const b = await customerOf(s);
      await move(s, b.id, { reason: "wrong account" });
      expect((await prisma.order.findUniqueOrThrow({ where: { id: s.orderId! } })).customerId).toBe(
        b.id,
      );
      expect(
        (await prisma.deliveryBatch.findUniqueOrThrow({ where: { id: batch.id } })).customerId,
      ).toBe(b.id);
      expect(await customerIdOf(s)).toBe(b.id);
      expect(await statusOf(s)).toBe("DRAFT");
    });

    it("P3: a refused one-step (TOTALS_WOULD_CHANGE, exempt target) leaves the invoice SENT, untouched", async () => {
      const s = await seed("p3", {
        status: "SENT",
        lines: [TAXED],
        header: { taxAmount: 10, total: 110 },
      });
      const exempt = await customerOf(s, { isTaxExempt: true });
      await refuses(s, exempt.id, "TOTALS_WOULD_CHANGE", {}, { reason: "wrong account" });
      expect(await rowsOf(s, "invoice.reverted-to-draft")).toHaveLength(0);
    });

    it("P5: any payment row, in any status, or an NSF fee line keeps today's NOT_DRAFT answer; the invoice stays SENT", async () => {
      for (const st of ["DRAFT", "VOID", "PAID"]) {
        const s = await sentOf(`p5-${st}`);
        await prisma.invoicePayment.create({
          data: {
            invoiceId: s.inv.id,
            amount: 10,
            method: "CASH",
            status: st,
            tenantId: s.tenantId,
          } as never,
        });
        await refuses(s, (await customerOf(s)).id, "NOT_DRAFT", {}, { reason: "wrong account" });
        expect(await statusOf(s)).toBe("SENT");
      }
      const n1 = await sentOf("p5-nsf");
      await prisma.invoiceItem.create({
        data: {
          invoiceId: n1.inv.id,
          tenantId: n1.tenantId,
          description: "Returned payment fee",
          qty: 1,
          unitPrice: 25,
          subtotal: 25,
          systemKind: "NSF_FEE",
        } as never,
      });
      await refuses(n1, (await customerOf(n1)).id, "NOT_DRAFT", {}, { reason: "wrong account" });
      expect(await statusOf(n1)).toBe("SENT");
    });

    it("fix 1: a pre-backfill NSF line (systemKind null, fee description prefix) on a clean SENT invoice keeps today's NOT_DRAFT", async () => {
      const s = await sentOf("nsf-prefix");
      await prisma.invoiceItem.create({
        data: {
          invoiceId: s.inv.id,
          tenantId: s.tenantId,
          description: `${NSF_FEE_DESCRIPTION_PREFIX} #1`,
          qty: 1,
          unitPrice: 25,
          subtotal: 25,
          systemKind: null,
        } as never,
      });
      await refuses(s, (await customerOf(s)).id, "NOT_DRAFT", {}, { reason: "wrong account" });
      expect(await statusOf(s)).toBe("SENT");
    });

    it("P4 (B1536): a SENT invoice with an unapplied store-credit memo refuses CREDIT_MEMO_LINKED and stays SENT", async () => {
      const s = await sentOf("p4");
      await prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          creditNoteNumber: `CN-${++n}-${s.tenantId}`,
          amount: 5,
          invoiceId: s.inv.id,
        } as never,
      });
      await refuses(
        s,
        (await customerOf(s)).id,
        "CREDIT_MEMO_LINKED",
        {},
        { reason: "wrong account" },
      );
      expect(await statusOf(s)).toBe("SENT");
      expect(await rowsOf(s, "invoice.reverted-to-draft")).toHaveLength(0);
    });

    it("fix 3: the reason is re-checked on the LOCKED row: a DRAFT sent between the pre-read and the lock needs one, nothing written", async () => {
      const s = await draft("reason-locked");
      const b = await customerOf(s);
      let held!: () => void;
      const inTx = new Promise<void>((r) => (held = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const holder = (prisma as any).$transaction(async (tx: any) => {
        await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${s.inv.id} FOR UPDATE`;
        held();
        await gate;
        // Raw, so updatedAt (the editor's token) stays as the pre-read saw it: the locked judgement reaches the reason check.
        await tx.$executeRaw`UPDATE "Invoice" SET status = 'SENT'::"InvoiceStatus" WHERE id = ${s.inv.id}`;
      });
      await inTx;
      const tok = await token(s.inv.id);
      // The pre-read sees a DRAFT (no reason needed); the locked row is SENT, so the one-step reason applies.
      const racing = run(s.tenantId, () =>
        mover.move(
          s.inv.id,
          { customerId: b.id, expectedUpdatedAt: tok } as never,
          s.actor("TENANT_ADMIN"),
        ),
      ).catch((e: unknown) => e);
      await waitForBlockedSession(prisma as never);
      release();
      await holder;
      const out: any = await racing;
      expect(out).toMatchObject({ response: { code: "AUDIT_REASON_REQUIRED" } });
      expect(await statusOf(s)).toBe("SENT");
      expect(await customerIdOf(s)).toBe(s.customerId);
      expect(await rowsOf(s, "invoice.reverted-to-draft")).toHaveLength(0);
    }, 60_000);

    it("P6: a payment committed after the pre-read, before the lock, is refused on the LOCKED row; still SENT, customer A, no audit rows", async () => {
      const s = await sentOf("p6");
      const b = await customerOf(s);
      let held!: () => void;
      const inTx = new Promise<void>((r) => (held = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const holder = (prisma as any).$transaction(async (tx: any) => {
        await tx.$executeRaw`SELECT id FROM "Invoice" WHERE id = ${s.inv.id} FOR UPDATE`;
        held();
        await gate;
        await tx.invoicePayment.create({
          data: {
            invoiceId: s.inv.id,
            amount: 10,
            method: "CASH",
            status: "PAID",
            tenantId: s.tenantId,
          },
        });
      });
      await inTx;
      const racing = move(s, b.id, { reason: "wrong account" }).catch((e: unknown) => e);
      await waitForBlockedSession(prisma as never);
      release();
      await holder;
      expect(await racing).toMatchObject({
        response: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "NOT_DRAFT" },
      });
      expect(await statusOf(s)).toBe("SENT");
      expect(await customerIdOf(s)).toBe(s.customerId);
      expect(await auditRows(s)).toBe(0);
      expect(await rowsOf(s, "invoice.reverted-to-draft")).toHaveLength(0);
    }, 60_000);

    it("P7: move first: a staff payment waiting on the row gets 400 INVOICE_NOT_PAYABLE (DRAFT) and lands no row; the move holds", async () => {
      const s = await sentOf("p7");
      const b = await customerOf(s);
      let inSync!: () => void;
      const reached = new Promise<void>((r) => (inSync = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const gated = new InvoiceCustomerMove(
        prisma,
        {
          syncInvoiceCommissionSafe: async () => {
            inSync();
            await gate;
          },
        } as never,
        restrictions as never,
        authority as never,
      );
      const moving = move(s, b.id, { reason: "wrong account" }, gated);
      await reached; // the move holds the row inside its transaction
      const paying = run(s.tenantId, () =>
        h.ctx.invoicesService.recordPayment(s.inv.id, { amount: 10, method: "CASH" } as never, {
          by: TEST_RECORDER,
        }),
      ).catch((e: unknown) => e);
      await waitForBlockedSession(prisma as never);
      release();
      await moving;
      expect(await paying).toMatchObject({
        response: { code: "INVOICE_NOT_PAYABLE", reason: "DRAFT" },
      });
      expect(await prisma.invoicePayment.count({ where: { invoiceId: s.inv.id } })).toBe(0);
      expect(await statusOf(s)).toBe("DRAFT");
      expect(await customerIdOf(s)).toBe(b.id);
    }, 60_000);

    it("P8: a non-admin (OPERATOR) and a SUPER_ADMIN token get today's NOT_DRAFT with Revert to draft; nothing written", async () => {
      const s = await sentOf("p8");
      const b = await customerOf(s);
      await prisma.policyValue.create({
        data: {
          tenantId: s.tenantId,
          key: "invoicing.issuedEditBy",
          scopeType: "TENANT",
          value: "admins",
          reason: "W-2915 spec",
        },
      });
      for (const role of ["OPERATOR", "SUPER_ADMIN"]) {
        const before = JSON.stringify(await prisma.invoice.findUnique({ where: { id: s.inv.id } }));
        await expect(
          run(s.tenantId, async () =>
            mover.move(
              s.inv.id,
              {
                customerId: b.id,
                expectedUpdatedAt: await token(s.inv.id),
                reason: "wrong account",
              } as never,
              s.actor(role),
            ),
          ),
        ).rejects.toMatchObject({
          response: {
            code: "INVOICE_CUSTOMER_MOVE_REFUSED",
            reason: "NOT_DRAFT",
            ...NOT_DRAFT_REVERT,
          },
        });
        expect(JSON.stringify(await prisma.invoice.findUnique({ where: { id: s.inv.id } }))).toBe(
          before,
        );
      }
      expect(await auditRows(s)).toBe(0);
    });

    // W-2915 (owner 12-26 "Staff too"): staff who may edit sent invoices move one as an admin does.
    const setDenied = (s: S, denied: string[]) =>
      prisma.user.update({
        where: { id: s.actor("OPERATOR").sub },
        data: { deniedPermissionGroups: denied as never },
      });
    const staffMove = async (s: S, target: string) =>
      run(s.tenantId, async () =>
        mover.move(
          s.inv.id,
          {
            customerId: target,
            expectedUpdatedAt: await token(s.inv.id),
            reason: "wrong account",
          } as never,
          s.actor("OPERATOR"),
        ),
      );

    it.each([
      ["Orders and Invoices", []],
      ["Orders only", ["FINANCE"]],
      ["Invoices only", ["ORDERS"]],
    ])("W-2915: staff (%s) move an unpaid sent invoice as an admin does", async (name, denied) => {
      const s = await sentOf(`w2915-${name.replace(/ /g, "-").toLowerCase()}`);
      const b = await customerOf(s);
      await setDenied(s, denied);
      await staffMove(s, b.id);
      expect(await statusOf(s)).toBe("DRAFT");
      expect(await customerIdOf(s)).toBe(b.id);
      expect(await auditRows(s)).toBe(1);
    });

    it("W-2915: staff get the admin's answer on a part-paid invoice", async () => {
      const s = await sentOf("w2915-part", "PARTIAL");
      const b = await customerOf(s);
      await prisma.invoicePayment.create({
        data: {
          invoiceId: s.inv.id,
          amount: 10,
          method: "CASH",
          status: "PAID",
          tenantId: s.tenantId,
        },
      });
      const answer = (p: Promise<unknown>) => p.then(() => "moved").catch((e) => e.response);
      const admin = await answer(move(s, b.id, { reason: "wrong account" }));
      expect(await answer(staffMove(s, b.id))).toEqual(admin);
      expect(await customerIdOf(s)).toBe(s.customerId);
    });

    it.each([
      ["switched off", ["ISSUED_EDIT"]],
      ["with neither Orders nor Invoices", ["ORDERS", "FINANCE"]],
    ])("W-2915: staff %s are refused, nothing written", async (name, denied) => {
      const s = await sentOf(`w2915-no-${denied.length}`);
      const b = await customerOf(s);
      await setDenied(s, denied);
      await expect(staffMove(s, b.id)).rejects.toMatchObject({
        response: { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "NOT_DRAFT" },
      });
      expect(await customerIdOf(s)).toBe(s.customerId);
      expect(await auditRows(s)).toBe(0);
    });

    it("P9 (guard): a tenant-2 admin gets 404 on tenant 1's SENT invoice, and a tenant-2 target is 404", async () => {
      const s = await sentOf("p9");
      const t2 = await sentOf("p9-t2");
      const other = await customerOf(t2);
      await expect(
        run(t2.tenantId, async () =>
          mover.move(
            s.inv.id,
            {
              customerId: other.id,
              expectedUpdatedAt: await token(s.inv.id),
              reason: "x",
            } as never,
            t2.actor("TENANT_ADMIN"),
          ),
        ),
      ).rejects.toMatchObject({ status: 404 });
      const own = await customerOf(s);
      await expect(move(s, other.id, { reason: "wrong account" })).rejects.toMatchObject({
        status: 404,
      });
      expect(await statusOf(s)).toBe("SENT");
      expect(own.id).toBeTruthy();
    });

    it("P10/P11: a SENT invoice whose SALE month has a filing refuses FILED_PERIOD; with regulated rows and no filing it moves and the rows are untouched", async () => {
      const mk = async (label: string, filed: boolean) => {
        const s = await sentOf(label);
        const cat = await prisma.trackedCategory.create({
          data: { tenantId: s.tenantId, name: `tracked w1909 ${s.tenantId}` },
        });
        await prisma.invoiceItem.update({
          where: { id: s.rows[0].id },
          data: { trackedCategoryId: cat.id },
        });
        await prisma.regulatedSalesLedger.create({
          data: {
            tenantId: s.tenantId,
            trackedCategoryId: cat.id,
            entryType: "SALE",
            invoiceId: s.inv.id,
            invoiceItemId: s.rows[0].id,
            qty: 2,
            netSales: 100,
            soldAt: new Date("2031-02-10T12:00:00Z"),
            periodBucket: "2031-02",
          },
        });
        if (filed)
          await prisma.regulatedFiling.create({
            data: {
              tenantId: s.tenantId,
              trackedCategoryId: cat.id,
              reportTemplate: "GENERIC",
              periodKey: "2031-02",
              periodStart: new Date("2031-02-01T00:00:00Z"),
              periodEnd: new Date("2031-03-01T00:00:00Z"),
              status: "GENERATED",
              rows: [],
            },
          });
        return s;
      };
      const f = await mk("p10", true);
      await refuses(f, (await customerOf(f)).id, "FILED_PERIOD", {}, { reason: "wrong account" });
      expect(await statusOf(f)).toBe("SENT");
      const u = await mk("p11", false);
      const ledgerBefore = await prisma.regulatedSalesLedger.findMany({
        where: { invoiceId: u.inv.id },
        orderBy: { id: "asc" },
      });
      await move(u, (await customerOf(u)).id, { reason: "wrong account" });
      const ledgerAfter = await prisma.regulatedSalesLedger.findMany({
        where: { invoiceId: u.inv.id },
        orderBy: { id: "asc" },
      });
      expect(ledgerAfter).toEqual(ledgerBefore);
    });

    it("P12: no reason, or a blank one, is 400 AUDIT_REASON_REQUIRED; nothing written (a DRAFT move still needs none)", async () => {
      const s = await sentOf("p12");
      const b = await customerOf(s);
      for (const over of [{}, { reason: "   " }]) {
        const before = JSON.stringify(await prisma.invoice.findUnique({ where: { id: s.inv.id } }));
        await expect(move(s, b.id, over)).rejects.toMatchObject({
          response: { code: "AUDIT_REASON_REQUIRED", message: "Add a reason for this change." },
        });
        expect(JSON.stringify(await prisma.invoice.findUnique({ where: { id: s.inv.id } }))).toBe(
          before,
        );
      }
      expect(await auditRows(s)).toBe(0);
      expect(await rowsOf(s, "invoice.reverted-to-draft")).toHaveLength(0);
      const d = await draft("p12-draft");
      await move(d, (await customerOf(d)).id); // no reason: the DRAFT path is unchanged
    });

    it("P13: A's open balance and statement fall, B's follow the order rule (order-less: B unchanged; delivered order: B open balance rises)", async () => {
      const figures = (tenantId: string, id: string) =>
        run(tenantId, async () => {
          const open = (await openBalancesByCustomer(prisma, [id], new Date())).get(id) ?? 0;
          const st: any = await buildOperatorStatement(prisma, id);
          return [open, Number(st.outstandingAmount), Number(st.lifetimeInvoiced)];
        });
      for (const withOrder of [false, true]) {
        const s = await sentOf(`p13-${withOrder}`, "SENT", { withOrder });
        const b = await customerOf(s);
        const a0 = await figures(s.tenantId, s.customerId);
        const b0 = await figures(s.tenantId, b.id);
        expect(a0.slice(0, 2)).toEqual([100, 100]);
        await move(s, b.id, { reason: "wrong account" });
        expect(await figures(s.tenantId, s.customerId)).toEqual([0, 0, 0]);
        const b1 = await figures(s.tenantId, b.id);
        expect(b1).toEqual(withOrder ? [100, 100, b0[2]] : b0);
      }
    });

    it("P14: Undo after a one-step moves it back to A as a DRAFT, by an OPERATOR with no reason, even when A is now inactive", async () => {
      const s = await sentOf("p14");
      const b = await customerOf(s);
      const moved: any = await move(s, b.id, { reason: "wrong account" });
      const a = await prisma.customer.findUniqueOrThrow({ where: { id: s.customerId } });
      await prisma.user.update({ where: { id: a.userId! }, data: { status: "INACTIVE" } });
      // The token the move returned is what the dialog sends for Undo.
      await asOperator(s, s.customerId, moved.updatedAt.toISOString());
      expect(await customerIdOf(s)).toBe(s.customerId);
      expect(await statusOf(s)).toBe("DRAFT");
    });

    it("P15: one commission sync per one-step move, after the customer write", async () => {
      const s = await sentOf("p15");
      const b = await customerOf(s);
      const seen: string[] = [];
      const real = realCommission.syncInvoiceCommissionSafe.bind(realCommission);
      const spy = jest
        .spyOn(realCommission, "syncInvoiceCommissionSafe")
        .mockImplementation(async (id: string, db?: any) => {
          seen.push(
            (await db.invoice.findUnique({ where: { id }, select: { customerId: true } }))
              .customerId,
          );
          return real(id, db);
        });
      try {
        await move(s, b.id, { reason: "wrong account" }, moverReal);
      } finally {
        spy.mockRestore();
      }
      expect(seen).toEqual([b.id]);
    });

    it("(d) CollectionEntry rows stay with the old customer after a one-step move (B1536 stays open)", async () => {
      const s = await sentOf("p-collect");
      const entry = await prisma.collectionEntry.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId: s.inv.id,
          kind: "CONTACT",
          note: "call back",
        } as never,
      });
      await move(s, (await customerOf(s)).id, { reason: "wrong account" });
      expect(
        (await prisma.collectionEntry.findUniqueOrThrow({ where: { id: entry.id } })).customerId,
      ).toBe(s.customerId);
    });
  });
});
