/**
 * W-2600, real Postgres: an issued invoice with NO order (imported or plain form) that was paid can be lowered below what
 * was paid. The paid rows come down, each part is kept as that payment's sourced customer credit, in the same save, and
 * the review says so first. Acme figures only: one line of 10 at 10.00 = 100.00; a cut lowers the unit price.
 *
 * SAFETY: throwaway `qa-w2600-<run>` tenants approved by `assertTestTenant` (the shared issued-edit harness).
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { describeDb } from "../common/testing/db-spec";
import { readLoweredAfterPayment } from "./lowered-after-payment";
import {
  issuedEditDbHarness,
  type IssuedEditSeed as S,
  type LineSeed,
} from "./testing/issued-edit-db-harness";

describeDb("W-2600: a paid invoice with no order can be lowered below what was paid", () => {
  const h = issuedEditDbHarness("w2600", "orderless-cut.db.spec.ts", {
    extraCleanup: async (p, tenantId) => {
      await p.invoicePayment.updateMany({
        where: { tenantId },
        data: { advancePaymentId: null },
      });
      await p.customerRefund.deleteMany({ where: { tenantId } });
      await p.advancePayment.deleteMany({ where: { tenantId } });
    },
  });
  const { seed, run, token, screen, save, refusedUntouched } = h;

  const TEN: LineSeed = { qty: 10, unitPrice: 10, subtotal: 100 };
  const BELOW = { code: "INVOICE_TOTAL_BELOW_PAID" };

  const pay = (
    s: S,
    amount: number,
    o: { method?: string; status?: string; paidAt?: string } = {},
  ) =>
    h.ctx.prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.inv.id,
        amount,
        method: (o.method ?? "CASH") as any,
        status: (o.status ?? "PAID") as any,
        paidAt: new Date(o.paidAt ?? "2031-03-04T12:00:00Z"),
      },
    });
  /** A SENT-born invoice moved to `status` with these cash payments. */
  const paid = async (
    label: string,
    amounts: number[],
    o: { status?: string; withOrder?: boolean } = {},
  ) => {
    const sum = amounts.reduce((a, b) => a + b, 0);
    const s = await seed(label, {
      status: o.status ?? (sum >= 100 ? "PAID" : "PARTIAL"),
      lines: [TEN],
      withOrder: o.withOrder,
    });
    for (const [i, a] of amounts.entries()) await pay(s, a, { paidAt: `2031-03-0${i + 1}T12:00Z` });
    return s;
  };
  /** The screen's payload with the unit price lowered so the total is `total`. */
  const to = (s: S, total: number) => ({ items: screen(s, { unitPrice: total / 10 }) });
  const state = async (s: S) => {
    const inv = await h.ctx.prisma.invoice.findUniqueOrThrow({
      where: { id: s.inv.id },
      include: { payments: { orderBy: { paidAt: "asc" } } },
    });
    const advances = await h.ctx.prisma.advancePayment.findMany({
      where: { tenantId: s.tenantId },
      orderBy: { receivedAt: "asc" },
    });
    return {
      total: Number(inv.total),
      status: inv.status,
      paidAt: inv.paidAt,
      payments: inv.payments.map((p) => Number(p.amount)),
      credit: advances.map((a) => Number(a.balance)),
      advances,
      rows: inv.payments,
    };
  };
  const preview = (s: S, dto: object) =>
    run(s.tenantId, async () =>
      h.ctx.invoicesService.previewEdit(
        s.inv.id,
        { expectedUpdatedAt: await token(s.inv.id), ...dto } as never,
        s.actor("TENANT_ADMIN"),
      ),
    );
  /** Refused as today: the invoice and lines unchanged, no payment row changed, no credit made. */
  const refusedNoMoney = async (s: S, dto: object, expected: object) => {
    const before = await state(s);
    await refusedUntouched(s, dto as Record<string, unknown>, expected);
    const after = await state(s);
    expect(after.payments).toEqual(before.payments);
    expect(after.credit).toEqual(before.credit);
  };

  it("the preview says the payment comes down and the rest becomes credit", async () => {
    const s = await paid("prev", [100]);
    expect(await preview(s, to(s, 70))).toMatchObject({
      route: "in_place",
      excess: 0,
      balanceAfter: 0,
      totalAfter: 70,
      creditCreated: 30,
      wouldRefuse: null,
    });
  });

  it("cash 100 cut to 70: payment 70, credit 30, PAID", async () => {
    const s = await paid("one", [100]);
    const res: any = await save(s, to(s, 70));
    const a = await state(s);
    expect(a).toMatchObject({ total: 70, status: "PAID", payments: [70], credit: [30] });
    expect(a.paidAt).not.toBeNull();
    expect(a.advances[0].sourcePaymentId).toBe(a.rows[0].id);
    expect(res.status).toBe("PAID");
    expect(res.updatedAt.toISOString()).toBe(await token(s.inv.id));
    expect(res.payments.map((p: any) => Number(p.amount))).toEqual([70]);
    expect(res.invoicesRestated).toEqual([
      expect.objectContaining({ invoiceId: s.inv.id, totalAfter: 70, creditCreated: 30 }),
    ]);
    // the credit names the payment and the invoice, never an order
    const made = await h.ctx.prisma.auditLog.findFirstOrThrow({
      where: { tenantId: s.tenantId, action: "customer-credit.created" },
    });
    expect((made.meta as any).refs.map((r: any) => r.type)).toEqual(["InvoicePayment", "Invoice"]);
  });

  describe("the paid date and the audited status (R-4386)", () => {
    const paidOn = new Date("2026-11-01T00:00:00.000Z");
    const stamp = (s: S) =>
      h.ctx.prisma.invoice.update({ where: { id: s.inv.id }, data: { paidAt: paidOn } });
    const revised = async (s: S) =>
      (
        await h.ctx.prisma.auditLog.findFirstOrThrow({
          where: { tenantId: s.tenantId, action: "invoice.revised" },
        })
      ).meta as { fromStatus: string; toStatus: string };

    it("a paid invoice cut to 80 keeps its paid date and is audited PAID to PAID", async () => {
      const s = await paid("kept-date", [100]);
      await stamp(s);
      const res: any = await save(s, to(s, 80));
      expect(await state(s)).toMatchObject({ status: "PAID", paidAt: paidOn, credit: [20] });
      expect(res.paidAt).toEqual(paidOn);
      expect(await revised(s)).toMatchObject({ fromStatus: "PAID", toStatus: "PAID" });
    });

    it("a part-paid invoice cut below what was paid is paid now, audited PARTIAL to PAID", async () => {
      const s = await paid("part-date", [60]);
      const start = Date.now();
      await save(s, to(s, 50));
      const a = await state(s);
      expect(a).toMatchObject({ status: "PAID", credit: [10] });
      expect(a.paidAt!.getTime()).toBeGreaterThanOrEqual(start);
      expect(await revised(s)).toMatchObject({ fromStatus: "PARTIAL", toStatus: "PAID" });
    });

    it("control: a raise moves no money, leaves PAID and clears the paid date", async () => {
      const s = await paid("raise-date", [100]);
      await stamp(s);
      await save(s, to(s, 130));
      expect(await state(s)).toMatchObject({ status: "PARTIAL", paidAt: null, credit: [] });
      expect(await revised(s)).toMatchObject({ fromStatus: "PAID", toStatus: "PARTIAL" });
    });

    it("control: a due date moved into the past makes it overdue", async () => {
      const s = await seed("overdue", { status: "SENT", lines: [TEN] });
      // the invoice date of a sent invoice is fixed, so it is set on the row before the edit
      await h.ctx.prisma.invoice.update({
        where: { id: s.inv.id },
        data: { issueDate: new Date("2020-01-01T00:00:00.000Z") },
      });
      await save(s, { dueDate: "2020-02-01" });
      expect(await state(s)).toMatchObject({ status: "OVERDUE", paidAt: null });
      expect(await revised(s)).toMatchObject({ fromStatus: "SENT", toStatus: "OVERDUE" });
    });
  });

  it("a discount (no line change) that cuts below paid moves the money too", async () => {
    const s = await paid("disc", [100]);
    await save(s, { discount: 30 });
    expect(await state(s)).toMatchObject({ total: 70, payments: [70], credit: [30] });
  });

  it("50 + 50 cut to 40: the newest goes first, credit 60", async () => {
    const s = await paid("two", [50, 50]);
    await save(s, to(s, 40));
    const a = await state(s);
    expect(a).toMatchObject({ status: "PAID", payments: [40, 0] });
    expect(a.credit).toEqual([10, 50]);
  });

  it("40 of 100 paid, cut to 70: balance 30, no credit", async () => {
    const s = await paid("part", [40]);
    await save(s, to(s, 70));
    expect(await state(s)).toMatchObject({
      total: 70,
      status: "PARTIAL",
      payments: [40],
      credit: [],
    });
  });

  it("already overpaid by 5, cut by 10: credit 15", async () => {
    const s = await paid("over", [105]);
    await save(s, to(s, 90));
    expect(await state(s)).toMatchObject({ total: 90, payments: [90], credit: [15] });
  });

  it("overpaid and only a note changes: no money moves", async () => {
    const s = await paid("note", [105]);
    await save(s, { items: screen(s), notes: "call first" });
    expect(await state(s)).toMatchObject({ total: 100, payments: [105], credit: [] });
  });

  it.each(["CARD", "CASH"])("an open %s request no longer blocks the cut", async (kind) => {
    const s = await paid(`req-${kind.toLowerCase()}`, [100]);
    const open = await h.ctx.prisma.buyerPaymentRequest.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        kind: kind as any,
        status: "PENDING",
        amount: 50,
      },
    });
    await save(s, to(s, 70));
    expect(await state(s)).toMatchObject({ total: 70, payments: [70], credit: [30] });
    expect(await h.ctx.prisma.buyerPaymentRequest.findUnique({ where: { id: open.id } })).toEqual(
      open,
    );
  });

  it("the lowered-after-payment list knows this credit: paid back shows, also after a raise", async () => {
    const s = await paid("list", [100]);
    await save(s, to(s, 70));
    const [advance] = (await state(s)).advances;
    await h.ctx.prisma.customerRefund.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        sourceKind: "ADVANCE",
        advancePaymentId: advance.id,
        amount: "30.00",
        tender: "CASH",
        status: "PAID",
        reason: "acme",
        requestedById: s.actor("TENANT_ADMIN").sub,
        requestedAt: new Date(),
        refundedAt: new Date(),
      } as any,
    });
    const list = () => run(s.tenantId, async () => readLoweredAfterPayment(h.ctx.prisma));
    expect((await list()).invoices).toMatchObject([
      { invoiceId: s.inv.id, lowered: 30, paidBack: 30 },
    ]);
    await save(s, to(s, 100));
    expect((await list()).invoices).toMatchObject([
      { invoiceId: s.inv.id, lowered: 0, paidBack: 30 },
    ]);
  });

  describe("kept as today: refused, nothing written", () => {
    it.each([
      ["PAID", { reason: "PAID" }],
      ["SENT", BELOW],
    ])("invoices.correctIssued off, a %s invoice", async (status, expected) => {
      const s = await paid(`off-${status.toLowerCase()}`, [100], { status });
      await h.ctx.prisma.systemConfig.create({
        data: { tenantId: s.tenantId, key: "invoices.correctIssued", value: "false" },
      });
      await refusedNoMoney(s, to(s, 70), expected);
    });
    it.each(["ADVANCE", "CREDIT_NOTE"])("an applied %s row", async (method) => {
      const s = await paid(`applied-${method.toLowerCase()}`, [80]);
      await pay(s, 20, { method });
      await refusedNoMoney(s, to(s, 70), BELOW);
    });
    it("an uncleared check beside the cash", async () => {
      const s = await paid("check", [100]);
      await pay(s, 20, { method: "CHECK", status: "PENDING" });
      await refusedNoMoney(s, to(s, 70), BELOW);
    });
    it("a walk-in customer", async () => {
      const s = await paid("walkin", [100]);
      await h.ctx.prisma.customer.update({
        where: { id: s.customerId },
        data: { isWalkIn: true },
      });
      await refusedNoMoney(s, to(s, 70), BELOW);
      expect(await preview(s, to(s, 70))).toMatchObject({ route: "credit_note", excess: 30 });
    });
    it("a credit memo naming this invoice", async () => {
      const s = await paid("memo", [100]);
      await h.ctx.prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId: s.inv.id,
          creditNoteNumber: `CN-W2600-${s.inv.id.slice(0, 8)}`,
          amount: 5,
        },
      });
      await refusedNoMoney(s, to(s, 70), BELOW);
    });
    it("a draft", async () => {
      const s = await paid("draft", [100], { status: "DRAFT" });
      await refusedNoMoney(s, to(s, 70), BELOW);
    });
    it("an invoice with an order", async () => {
      const s = await paid("order", [100], { withOrder: true });
      await refusedNoMoney(s, to(s, 70), { reason: "ORDER_LINKED" });
    });
    it("a person without the right", async () => {
      const s = await paid("noright", [100]);
      const before = await state(s);
      await expect(save(s, to(s, 70), "OPERATOR")).rejects.toMatchObject({
        response: { code: "INVOICE_EDIT_REFUSED", reason: "NOT_ADMIN" },
      });
      expect(await state(s)).toEqual(before);
    });
  });

  it("a memo made with products (no invoice on it) does not count here", async () => {
    const s = await paid("prodmemo", [100]);
    await h.ctx.prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        creditNoteNumber: `CN-W2600-P-${s.inv.id.slice(0, 8)}`,
        amount: 5,
      },
    });
    await save(s, to(s, 70));
    expect(await state(s)).toMatchObject({ total: 70, credit: [30] });
  });

  it("two people at once: the second gets INVOICE_STALE and one credit is made", async () => {
    const s = await paid("race", [100]);
    const expectedUpdatedAt = await token(s.inv.id);
    const results = await Promise.allSettled(
      [70, 60].map((t) => save(s, { expectedUpdatedAt, ...to(s, t) }, "TENANT_ADMIN", false)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ response: { code: "INVOICE_STALE" } });
    expect((await state(s)).credit).toHaveLength(1);
  });

  it("refused, not moved: cash 100 cut to 70 is unchanged when the outside money cannot cover it", async () => {
    // 100 paid by an applied advance alone: no outside money to lower.
    const s = await seed("noout", { status: "PAID", lines: [TEN] });
    await pay(s, 100, { method: "ADVANCE" });
    await refusedNoMoney(s, to(s, 70), BELOW);
  });

  describe("W-3353: the payment was typed wrong", () => {
    const correct = (s: S, a: Awaited<ReturnType<typeof state>>, change = {}) => ({
      ...to(s, 70),
      paidCut: { answer: "PAYMENT", paymentId: a.rows[0].id, from: 100, to: 70, ...change },
    });

    it("the payment goes down to the new total and no credit is made", async () => {
      const s = await paid("typo", [100]);
      const shown: any = await preview(s, correct(s, await state(s)));
      expect(shown).toMatchObject({
        route: "in_place",
        excess: 0,
        totalAfter: 70,
        statusAfter: "PAID",
      });
      expect([shown.creditCreated, shown.wouldRefuse]).toEqual([undefined, null]);
      const res: any = await save(s, correct(s, await state(s)));
      expect(await state(s)).toMatchObject({
        ...{ total: 70, status: "PAID", payments: [70], credit: [] },
      });
      expect(res.invoicesRestated[0]).toMatchObject({ totalAfter: 70, toStatus: "PAID" });
      expect(res.invoicesRestated[0]).not.toHaveProperty("creditCreated");
    });

    it("figures that no longer hold: asked again, nothing written", async () => {
      const s = await paid("stale", [100]);
      const a = await state(s);
      const shown = { invoiceId: s.inv.id, paymentId: a.rows[0].id, from: 100, to: 70 };
      await refusedNoMoney(s, correct(s, a, { from: 90 }), {
        ...{ ...BELOW, paid: 100, newTotal: 70, excess: 30 },
        choices: { credit: 30, correctPayment: shown },
      });
      expect(await preview(s, correct(s, a, { from: 90 }))).toMatchObject({
        wouldRefuse: "INVOICE_TOTAL_BELOW_PAID",
        refusal: { reason: "INVOICE_TOTAL_BELOW_PAID" },
      });
    });

    it("two payments: only credit; nothing over at all: saved, the payment stays", async () => {
      const two = await paid("two", [50, 50]);
      await refusedNoMoney(two, correct(two, await state(two)), {
        ...BELOW,
        choices: { credit: 30, whyNot: expect.stringContaining("more than one payment") },
      });
      const less = await paid("less", [40]);
      await save(less, correct(less, await state(less)));
      expect(await state(less)).toMatchObject({ total: 70, payments: [40], credit: [] });
    });
  });
});
