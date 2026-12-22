jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { describeDb } from "../common/testing/db-spec";
import { API_ERROR_CODES } from "../common/api-error-codes";
import {
  issuedEditDbHarness,
  type IssuedEditDbContext,
  type IssuedEditSeed as S,
  type LineSeed,
} from "./testing/issued-edit-db-harness";
import { previewInvoiceEdit } from "./invoice-edit-preview";
import { runWithImpersonation } from "../tenant/impersonation-context";

/**
 * IF-2p (invoice-first PR 18): the read-only "What changes" preview. World: IF-2a's (order-less, untaxed, one line of 10
 * at 10.00 = 100.00, the switch on, a tenant admin sending the token). The preview writes nothing and its figures are the
 * save's own.
 */
describeDb("IF-2p: the What changes preview of an issued edit - real Postgres (PR 18)", () => {
  const h = issuedEditDbHarness("if2p", "invoice-edit-preview.db.spec.ts");
  const { seed, run, token, screen, save, snapshot } = h;
  const RUN_SUFFIX = h.runSuffix;
  let prisma: IssuedEditDbContext["prisma"];
  beforeAll(() => {
    ({ prisma } = h.ctx);
  });

  const TEN: LineSeed = { qty: 10, unitPrice: 10, subtotal: 100 };
  const SWITCH = "invoices.correctIssued";
  const entitlements = { hasFlag: async () => false } as never;

  const pay = (s: S, amount: number) =>
    prisma.invoicePayment.create({
      data: { invoiceId: s.inv.id, amount, method: "CASH", status: "PAID", tenantId: s.tenantId },
    });
  const paidInvoice = async (
    label: string,
    o: { status?: "PAID" | "PARTIAL"; paid?: number; withOrder?: boolean } = {},
  ) => {
    const s = await seed(label, {
      status: o.status ?? "PAID",
      lines: [TEN],
      withOrder: o.withOrder,
    });
    await pay(s, o.paid ?? 100);
    await prisma.systemConfig.create({
      data: { tenantId: s.tenantId, key: SWITCH, value: "true" },
    });
    return s;
  };
  const preview = (s: S, dto: Record<string, unknown>) =>
    run(s.tenantId, async () =>
      previewInvoiceEdit(
        { prisma, entitlements },
        s.inv.id,
        { expectedUpdatedAt: await token(s.inv.id), ...dto } as never,
        s.actor("TENANT_ADMIN"),
      ),
    ) as Promise<any>;
  const counts = async (s: S) => ({
    audit: await prisma.auditLog.count({ where: { tenantId: s.tenantId } }),
    ledger: await prisma.regulatedSalesLedger.count({ where: { tenantId: s.tenantId } }),
    accruals: await prisma.commissionAccrual.count({ where: { tenantId: s.tenantId } }),
    adjustments: await prisma.commissionAdjustment.count({ where: { tenantId: s.tenantId } }),
  });
  const balance = (inv: any) =>
    Math.round(
      (Number(inv.total) -
        inv.payments
          .filter((p: any) => p.status === "PAID")
          .reduce((a: number, p: any) => a + Number(p.amount), 0)) *
        100,
    ) / 100;
  const read = (s: S) =>
    prisma.invoice.findUnique({ where: { id: s.inv.id }, include: { payments: true } });
  /** The seeded line's sale sits in a filed (LOCKED) month, 2031-02. */
  const fileMonth = async (s: S) => {
    const cat = await prisma.trackedCategory.create({
      data: { tenantId: s.tenantId, name: `tracked if2p ${s.tenantId} ${RUN_SUFFIX}` },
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
        qty: 10,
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
        status: "LOCKED",
        rows: [],
        lockedAt: new Date("2031-03-02T00:00:00Z"),
      },
    });
  };
  /** A call's answer as a client sees it: the refusal's status, code and words, or ok. */
  const answerOf = (p: Promise<unknown>) =>
    p.then(
      () => ({ ok: true }),
      (e: any) => ({
        status: e?.getStatus?.() ?? e?.status,
        code: e?.getResponse?.()?.code ?? null,
        message: e?.getResponse?.()?.message ?? e?.message,
      }),
    );
  /** The preview is a dry run of the save: the same body gets the save's own refusal, and the preview writes nothing. */
  const refusedLikeTheSave = async (s: S, dto: Record<string, unknown>) => {
    const before = { row: await snapshot(s.inv.id), ...(await counts(s)) };
    const previewed = await answerOf(preview(s, dto));
    expect({ row: await snapshot(s.inv.id), ...(await counts(s)) }).toEqual(before);
    const saved = await answerOf(save(s, dto));
    expect(saved).not.toEqual({ ok: true }); // control: the save refuses this body
    expect(previewed).toEqual(saved);
    return saved;
  };

  it("preview of V4: 100.00 to 130.00, paid 100.00, balance 30.00, PARTIAL, in place, nothing written", async () => {
    const s = await paidInvoice("v4");
    const before = { row: await snapshot(s.inv.id), ...(await counts(s)) };
    const p = await preview(s, { items: screen(s, { qty: 13 }) });
    expect(p).toMatchObject({
      route: "in_place",
      orderId: null,
      stockOwner: "none",
      statusBefore: "PAID",
      statusAfter: "PARTIAL",
      totalBefore: 100,
      totalAfter: 130,
      paid: 100,
      balanceAfter: 30,
      taxDifference: 0,
      excess: 0,
    });
    expect(p.stockEffect).toEqual([
      {
        productId: s.product.id,
        description: "widget 0",
        qtyBefore: 10,
        qtyAfter: 13,
        change: 3,
        applied: false,
      },
    ]);
    // updatedAt, the line rows, audit, ledger and commission rows: all unchanged
    expect({ row: await snapshot(s.inv.id), ...(await counts(s)) }).toEqual(before);
  });

  it("preview equals save: every figure of the same body matches the save to the cent", async () => {
    const s = await paidInvoice("equal", { status: "PARTIAL", paid: 60 });
    const body = {
      items: screen(s, { qty: 13, unitPrice: 10.37 }),
      discount: 4.5,
      shippingFee: 7.25,
    };
    const p = await preview(s, body);
    await save(s, body);
    const after = (await read(s))!;
    expect({
      subtotal: p.subtotalAfter,
      tax: p.taxAfter,
      total: p.totalAfter,
      status: p.statusAfter,
      balance: p.balanceAfter,
    }).toEqual({
      subtotal: Number(after.subtotal),
      tax: Number(after.taxAmount),
      total: Number(after.total),
      status: after.status,
      balance: balance(after),
    });
  });

  it("preview of PAID 100.00 cut to 80.00: 200, in place, 20.00 becomes credit, no lines listed, never a 409", async () => {
    const s = await paidInvoice("cut");
    const p = await preview(s, { items: screen(s, { qty: 8 }) });
    expect(p).toMatchObject({
      route: "in_place",
      excess: 0,
      creditCreated: 20,
      totalAfter: 80,
      paid: 100,
    });
    expect(p.reductionLines).toBeUndefined(); // a moved cut leaves nothing to memo
  });

  it.each([
    ["a paid invoice cut to 80.00", "PAID", 100, 8],
    ["a part-paid invoice (60.00) cut to 50.00", "PARTIAL", 60, 5],
  ] as const)(
    "W-2707: %s previews Paid, as the save writes it",
    async (_name, status, paid, qty) => {
      const s = await paidInvoice(`w2707-${paid}`, { status, paid });
      const body = { items: screen(s, { qty }) };
      const p = await preview(s, body);
      await save(s, body);
      expect((await read(s))!.status).toBe("PAID"); // control: what the save writes
      expect(p).toMatchObject({ statusAfter: "PAID", balanceAfter: 0 });
    },
  );

  it("W-2707: a part-paid invoice cut to what is still above the paid amount stays part paid", async () => {
    const s = await paidInvoice("w2707-part", { status: "PARTIAL", paid: 60 });
    const p = await preview(s, { items: screen(s, { qty: 8 }) });
    expect(p).toMatchObject({ statusAfter: "PARTIAL", balanceAfter: 20 });
    expect(p.creditCreated).toBeUndefined();
  });

  describe("W-1884: the excess nets the memos already made from this invoice", () => {
    let cnSeq = 0;
    const memo = (s: S, amount: number, o: { status?: "ISSUED" | "APPLIED" | "VOID" } = {}) =>
      prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId: s.inv.id,
          creditNoteNumber: `CN-W1884-${RUN_SUFFIX}-${++cnSeq}`,
          amount,
          status: o.status ?? "ISSUED",
        },
      });

    it("W-1884: a second cut after an unapplied memo offers only the remainder", async () => {
      const s = await paidInvoice("w1884-remainder");
      await memo(s, 20);
      const p = await preview(s, { items: screen(s, { qty: 7 }) });
      expect(p).toMatchObject({
        route: "credit_note",
        totalAfter: 70,
        paid: 100,
        excess: 10,
        creditedBefore: 20,
      });
    });

    it("W-1884: a memo applied to its own invoice nets out", async () => {
      const s = await paidInvoice("w1884-self-applied", { status: "PARTIAL", paid: 60 });
      const cn = await memo(s, 10, { status: "APPLIED" });
      await prisma.invoicePayment.create({
        data: {
          invoiceId: s.inv.id,
          amount: 10,
          method: "CREDIT_NOTE",
          status: "PAID",
          creditNoteId: cn.id,
          tenantId: s.tenantId,
        },
      });
      const p = await preview(s, { items: screen(s, { qty: 5 }) });
      expect(p).toMatchObject({ totalAfter: 50, excess: 0, creditedBefore: 10 });
    });

    it("W-1884: a void memo does not net, nor stop the excess becoming credit", async () => {
      const s = await paidInvoice("w1884-void");
      await memo(s, 20, { status: "VOID" });
      const p = await preview(s, { items: screen(s, { qty: 8 }) });
      expect(p).toMatchObject({
        route: "in_place",
        excess: 0,
        creditCreated: 20,
        creditedBefore: 0,
      });
    });
  });

  // A walk-in customer's money is never moved to credit, so such a cut is still a memo's.
  const walkInPaid = async (label: string) => {
    const s = await paidInvoice(label);
    await prisma.customer.update({ where: { id: s.customerId }, data: { isWalkIn: true } });
    return s;
  };

  it("W-1722: a cut below the paid amount lists the line cut: its own line id and the quantity removed", async () => {
    const s = await walkInPaid("redlines");
    const p = await preview(s, { items: screen(s, { qty: 8 }) });
    expect(p.route).toBe("credit_note");
    expect(p.excess).toBe(20);
    expect(p.reductionLines).toEqual([
      {
        sourceLineId: s.rows[0].id,
        productId: s.product.id,
        description: "widget 0",
        qty: 2,
        boxes: null,
        pieces: null,
        unitsPerBox: null,
      },
    ]);
  });

  it("W-1722: an invoice discount (LEGACY mode today) does not change the quantities listed", async () => {
    const s = await walkInPaid("redlines-disc");
    const disc = await preview(s, { items: screen(s, { qty: 8 }), discount: 5 });
    expect(disc.route).toBe("credit_note");
    expect(disc.reductionLines).toEqual([expect.objectContaining({ qty: 2 })]);
  });

  it("W-1722: a price-only cut below paid keeps the excess as credit and lists no rows", async () => {
    const s = await paidInvoice("redlines-price");
    const p = await preview(s, { items: screen(s, { unitPrice: 8 }) });
    expect(p).toMatchObject({ route: "in_place", excess: 0, creditCreated: 20 });
    expect(p.reductionLines).toBeUndefined();
  });

  it("W-1722: a line-discount cut below paid keeps the excess as credit and lists no rows", async () => {
    const s = await paidInvoice("redlines-linedisc");
    const p = await preview(s, { items: screen(s, { discount: 25 }) });
    expect(p).toMatchObject({ route: "in_place", excess: 0, creditCreated: 25 });
    expect(p.reductionLines).toBeUndefined();
  });

  it("W-1722: no reductionLines on an in-place edit", async () => {
    const s = await paidInvoice("redlines-none");
    const p = await preview(s, { items: screen(s, { qty: 13 }) });
    expect(p.route).toBe("in_place");
    expect(p.reductionLines).toBeUndefined();
  });

  it("a payment of 30.00 lands between preview and save: the save recomputes, PAID with balance 0.00", async () => {
    const s = await paidInvoice("race");
    const body = { items: screen(s, { qty: 13 }) };
    const p = await preview(s, body);
    expect(p).toMatchObject({ statusAfter: "PARTIAL", balanceAfter: 30 });
    await pay(s, 30);
    await save(s, body);
    const after = (await read(s))!;
    expect(after.status).toBe("PAID");
    expect(balance(after)).toBe(0);
  });

  it("filed month: route dated note with the period", async () => {
    const s = await paidInvoice("filed");
    await fileMonth(s);
    const before = { row: await snapshot(s.inv.id), ...(await counts(s)) };
    const p = await preview(s, { items: screen(s, { qty: 13 }) });
    expect(p).toMatchObject({ route: "dated_note", periodKey: "2031-02" });
    expect({ row: await snapshot(s.inv.id), ...(await counts(s)) }).toEqual(before);
  });

  it("order-linked invoice: route through the order, with the order id and stock owner order", async () => {
    const s = await paidInvoice("order", { status: "PARTIAL", paid: 40, withOrder: true });
    const p = await preview(s, { items: screen(s, { qty: 13 }) });
    expect(p).toMatchObject({
      route: "through_order",
      orderId: s.orderId,
      stockOwner: "order",
      totalAfter: null,
    });
  });

  describe("a DRAFT is never figure-free: the save takes that shortcut only for an issued invoice", () => {
    it("a DRAFT whose stored tax its lines do not explain, sent back unchanged: the save's recomputed figures, never 'no change'", async () => {
      const s = await seed("dstale", {
        status: "DRAFT",
        lines: [TEN],
        header: { taxAmount: 7, total: 107 },
      });
      const p = await preview(s, { items: screen(s) });
      const u: any = await save(s, { items: screen(s) });
      expect({ total: p.totalAfter, tax: p.taxAfter }).toEqual({
        total: Number(u.total),
        tax: Number(u.taxAmount),
      });
    });

    it("a DRAFT whose line sits in a filed month, sent back unchanged: the save's refusal, never 'no change'", async () => {
      const s = await seed("dfiled", { status: "DRAFT", lines: [TEN] });
      await fileMonth(s);
      const refused = await refusedLikeTheSave(s, { items: screen(s) });
      expect(refused).toMatchObject({ status: 409, code: "FILED_PERIOD_LOCKED" });
    });
  });

  describe("the save's refusals answer the preview too, from the save's own checks", () => {
    const sent = (label: string) => seed(label, { status: "SENT", lines: [TEN] });

    it("a line id sent twice: the save's 400", async () => {
      const s = await sent("dup");
      const [line] = screen(s);
      const refused = await refusedLikeTheSave(s, { items: [line, { ...line, qty: 2 }] });
      expect(refused).toMatchObject({ status: 400 });
    });

    it("a unit line on a sent invoice: the save's 400", async () => {
      const s = await sent("unit");
      const refused = await refusedLikeTheSave(s, { items: screen(s, { unitLabel: "each" }) });
      expect(refused).toMatchObject({ status: 400 });
    });

    it("a line discount above the line: the save's negative-subtotal 400", async () => {
      const s = await sent("neg");
      const refused = await refusedLikeTheSave(s, { items: screen(s, { discount: 150 }) });
      expect(refused).toMatchObject({ status: 400 });
    });

    it("a quantity that is not a number: the save's 400", async () => {
      const s = await sent("nan");
      const refused = await refusedLikeTheSave(s, { items: screen(s, { qty: Number.NaN }) });
      expect(refused).toMatchObject({ status: 400 });
    });
  });

  describe("who may preview: the save's own who-may-edit answer (IF-2c), asked once before any line read", () => {
    const setPolicy = (s: S, value: "admins" | "admins-and-finance") =>
      prisma.policyValue.create({
        data: {
          tenantId: s.tenantId,
          key: "invoicing.issuedEditBy",
          scopeType: "TENANT",
          value,
          reason: "IF-2p spec",
        },
      });
    /** An OPERATOR of the seeded tenant holding every group (Finance included); its JWT shape. */
    const operator = async (s: S) => {
      const u = await prisma.user.create({
        data: {
          email: `${s.tenantId}-if2p-op@example.invalid`,
          username: `${s.tenantId}-if2p-op`,
          role: "OPERATOR" as any,
          tenantId: s.tenantId,
        },
      });
      return { sub: u.id, role: "OPERATOR", tenantId: s.tenantId } as any;
    };
    /** The tenant client the preview reads through, recording every model it touches. */
    const recording = (touched: string[]) =>
      new Proxy(prisma as any, {
        get(target, key) {
          if (key === "forTenant")
            return () =>
              new Proxy(target.forTenant(), {
                get(db, model) {
                  if (typeof model === "string") touched.push(model);
                  return db[model];
                },
              });
          const v = target[key];
          return typeof v === "function" ? v.bind(target) : v;
        },
      });
    const previewAs = async (s: S, actor: unknown, touched: string[] = []) => {
      const dto = { expectedUpdatedAt: await token(s.inv.id), items: screen(s, { qty: 12 }) };
      return run(s.tenantId, () =>
        previewInvoiceEdit(
          { prisma: recording(touched), entitlements },
          s.inv.id,
          dto as never,
          actor as never,
        ),
      ) as Promise<any>;
    };

    it("a Finance operator the setting refuses gets the save's refusal on a SENT invoice, and nothing past the invoice row is read", async () => {
      const s = await seed("deny", { status: "SENT", lines: [TEN] });
      await setPolicy(s, "admins");
      const touched: string[] = [];
      await expect(previewAs(s, await operator(s), touched)).rejects.toMatchObject({
        status: 409,
        response: { code: "INVOICE_EDIT_REFUSED", reason: "NOT_ADMIN" },
      });
      expect(touched).toContain("invoice");
      for (const model of ["invoiceItem", "invoicePayment", "customer", "product", "category"])
        expect(touched).not.toContain(model);
    });

    it("the same operator previews a DRAFT: 200 (a draft never asks)", async () => {
      const s = await seed("draft", { status: "DRAFT", lines: [TEN] });
      await setPolicy(s, "admins");
      const p = await previewAs(s, await operator(s));
      expect(p).toMatchObject({ route: "in_place", totalBefore: 100, totalAfter: 120 });
    });

    it("with admins-and-finance, that operator previews the SENT invoice: 200", async () => {
      const s = await seed("allow", { status: "SENT", lines: [TEN] });
      await setPolicy(s, "admins-and-finance");
      const p = await previewAs(s, await operator(s));
      expect(p).toMatchObject({ route: "in_place", totalBefore: 100, totalAfter: 120 });
    });
  });

  // W-1850 F4: the PATCH body's `customerId` is never written, so a dry run of it must refuse it as the save does.
  it("edit-preview with a different customerId is refused (W-1850 F4)", async () => {
    const s = await seed("custmove", { status: "DRAFT", lines: [TEN] });
    const u = await prisma.user.create({
      data: {
        email: `other-${s.tenantId}@example.invalid`,
        username: `other-${s.tenantId}`,
        role: "CUSTOMER",
        tenantId: s.tenantId,
      },
    });
    const other = await prisma.customer.create({
      data: {
        userId: u.id,
        businessName: "acme other",
        contactName: "other",
        tenantId: s.tenantId,
      },
    });
    await expect(preview(s, { items: screen(s), customerId: other.id })).rejects.toMatchObject({
      status: 400,
      response: { code: "INVOICE_CUSTOMER_CHANGE_NOT_IN_EDIT" },
    });
    // the echo of the stored customer is a no-op, not a refusal
    await expect(preview(s, { items: screen(s), customerId: s.customerId })).resolves.toMatchObject(
      {
        route: "in_place",
      },
    );
  });

  // W-1757: the preview's `wouldRefuse` is the save's own refusal, from the same judge (`issuedEditVerdict`).
  describe("W-1757: wouldRefuse equals the PATCH 409 reason on the same body", () => {
    /** The save's refusal as the page reads it: its reason, or its code when it carries none. */
    const saveReason = async (s: S, dto: Record<string, unknown>) => {
      const e: any = await save(s, dto).then(
        () => null,
        (x: any) => x,
      );
      expect(e).not.toBeNull(); // control: the save refuses this body
      const r = e.getResponse();
      return { reason: r.reason ?? r.code, body: r };
    };
    const money = (s: S) => ({ items: screen(s, { qty: 13 }) });

    it("a real date change: ISSUE_DATE on both", async () => {
      const s = await seed("pw-date", { lines: [TEN] });
      const dto = { issueDate: "2031-01-02", items: screen(s) };
      const p = await preview(s, dto);
      const saved = await saveReason(s, dto);
      expect({ wouldRefuse: p.wouldRefuse, refusal: p.refusal }).toEqual({
        wouldRefuse: saved.reason,
        refusal: { reason: "ISSUE_DATE" },
      });
    });

    it("a deposit change: DEPOSIT on both", async () => {
      const s = await seed("pw-deposit", { lines: [TEN] });
      const dto = { depositPercent: 50, items: screen(s) };
      const p = await preview(s, dto);
      expect(p.wouldRefuse).toBe((await saveReason(s, dto)).reason);
      expect(p.wouldRefuse).toBe("DEPOSIT");
    });

    it("a total of zero: ZERO_TOTAL on both", async () => {
      const s = await seed("pw-zero", { lines: [TEN] });
      const dto = { items: screen(s, { unitPrice: 0 }) };
      const p = await preview(s, dto);
      expect(p.wouldRefuse).toBe((await saveReason(s, dto)).reason);
      expect(p.wouldRefuse).toBe("ZERO_TOTAL");
    });

    const seedMemo = async (name: string) => {
      const s = await seed(name, { lines: [TEN] });
      await prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId: s.inv.id,
          creditNoteNumber: `CN-${name}-${RUN_SUFFIX}`,
          amount: 5,
        },
      });
      return s;
    };

    it("a lowered line beside a credit memo that names no line: CREDIT on both", async () => {
      const s = await seedMemo("pw-credit");
      const dto = { items: screen(s, { qty: 9 }) };
      const p = await preview(s, dto);
      expect(p.wouldRefuse).toBe((await saveReason(s, dto)).reason);
      expect(p.wouldRefuse).toBe("CREDIT");
    });

    it("a raised line beside a credit memo that names no line: refused by neither", async () => {
      const s = await seedMemo("pw-credit-raise");
      const dto = money(s);
      expect((await preview(s, dto)).wouldRefuse).toBeNull();
      await expect(save(s, dto)).resolves.toBeDefined();
    });

    /** Runs `fn` as a request carrying this token role (the figures in a credit refusal follow the request's role); null = no role. */
    const asRequestRole = <T>(role: string | null, fn: () => Promise<T>): Promise<T> =>
      role ? runWithImpersonation(null, fn, null, role) : fn();

    it("a raise past the credit limit, office staff: the save's credit code, with its limit and exposure", async () => {
      const s = await seed("pw-limit", { lines: [TEN] });
      await prisma.customer.update({ where: { id: s.customerId }, data: { creditLimit: 110 } });
      const dto = money(s);
      const p = await asRequestRole("OPERATOR", () => preview(s, dto));
      const saved = await asRequestRole("OPERATOR", () => saveReason(s, dto));
      expect(saved.reason).toBe(API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED);
      expect(saved.body.limit).toEqual(expect.any(Number));
      expect(saved.body.exposure).toEqual(expect.any(Number));
      expect(p.wouldRefuse).toBe(API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED);
      expect(p.refusal).toEqual({
        reason: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
        limit: saved.body.limit,
        exposure: saved.body.exposure,
      });
    });

    it("a raise past the credit limit, no request role: the save and the preview both carry no figures", async () => {
      const s = await seed("pw-limit-nofig", { lines: [TEN] });
      await prisma.customer.update({ where: { id: s.customerId }, data: { creditLimit: 110 } });
      const dto = money(s);
      const p = await asRequestRole(null, () => preview(s, dto));
      const saved = await asRequestRole(null, () => saveReason(s, dto));
      expect(saved.reason).toBe(API_ERROR_CODES.CREDIT_LIMIT_REFUSED);
      expect(saved.body.limit).toBeUndefined();
      expect(saved.body.exposure).toBeUndefined();
      expect(p.wouldRefuse).toBe(API_ERROR_CODES.CREDIT_LIMIT_REFUSED);
      expect(p.refusal).toEqual({ reason: API_ERROR_CODES.CREDIT_LIMIT_REFUSED });
      expect(p.refusal).not.toHaveProperty("limit");
      expect(p.refusal).not.toHaveProperty("exposure");
    });

    it("F1: a total-not-from-lines answer is a consent ask, wouldRefuse null, while the PATCH 409 carries storedTotal", async () => {
      const s = await seed("pw-consent", { lines: [TEN], header: { taxAmount: 0, total: 108.25 } });
      const dto = money(s);
      const p = await preview(s, dto);
      expect(p.wouldRefuse).toBeNull();
      expect(p.refusal).toBeNull();
      const saved = await saveReason(s, dto);
      expect(saved.reason).toBe("TOTAL_NOT_FROM_LINES");
      expect(saved.body.storedTotal).toBe(108.25);
    });

    it("filed month: the route is the dated note and wouldRefuse is null; the save's own guard is FILED_PERIOD_LOCKED", async () => {
      const s = await paidInvoice("pw-filed");
      await fileMonth(s);
      const dto = money(s);
      const p = await preview(s, dto);
      expect(p).toMatchObject({ route: "dated_note", wouldRefuse: null });
      expect((await saveReason(s, dto)).reason).toBe("FILED_PERIOD_LOCKED");
    });

    it("a legacy non-stamp issue date with the same day sent: null on both", async () => {
      const s = await seed("pw-legacy", { lines: [TEN] });
      await prisma.invoice.update({
        where: { id: s.inv.id },
        data: { issueDate: new Date("2026-12-06T14:32:10.000Z") },
      });
      const dto = { issueDate: "2026-12-06", items: screen(s, { taxRate: 0.035 }) };
      const p = await preview(s, dto);
      expect(p.wouldRefuse).toBeNull();
      await expect(save(s, dto)).resolves.toBeDefined();
    });

    it("a plain passing edit: wouldRefuse null and refusal null", async () => {
      const s = await seed("pw-pass", { lines: [TEN] });
      const p = await preview(s, money(s));
      expect({ w: p.wouldRefuse, r: p.refusal }).toEqual({ w: null, r: null });
    });
  });

  describe("W-2582: creditedBefore of an order-linked invoice (a products memo names no invoice)", () => {
    let seq = 0;
    type Item = { sourceInvoiceItemId: string | null; sourceOrderId: string | null };
    /** A memo as the products path writes it: the note (invoiceId null) hung on an INLINE return of the sale. */
    const productsMemo = async (
      s: S,
      o: {
        noteStatus?: "ISSUED" | "VOID";
        returnStatus?: "PENDING" | "CANCELLED";
        namesInvoice?: boolean;
        item?: Item;
      } = {},
    ) => {
      const note = await prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId: o.namesInvoice ? s.inv.id : null,
          creditNoteNumber: `CN-W2582-${RUN_SUFFIX}-${++seq}`,
          amount: 20,
          status: o.noteStatus ?? "ISSUED",
        },
      });
      await prisma.return.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.orderId!,
          kind: "INLINE",
          reason: "DAMAGED",
          status: o.returnStatus ?? "PENDING",
          creditNoteId: note.id,
          items: {
            create: [
              {
                tenantId: s.tenantId,
                productId: s.product.id,
                qty: 2,
                ...(o.item ?? { sourceInvoiceItemId: s.rows[0].id, sourceOrderId: s.orderId }),
              },
            ],
          },
        },
      });
    };
    const credited = async (s: S) =>
      (await preview(s, { items: screen(s, { qty: 8 }) })).creditedBefore;

    it.each([
      ["a live products memo", {}, 20],
      ["a voided memo", { noteStatus: "VOID" as const }, 0],
      ["a cancelled return", { returnStatus: "CANCELLED" as const }, 0],
      ["a memo both naming the invoice and hung on the return", { namesInvoice: true }, 20],
    ])("%s: %j", async (label, o, expected) => {
      const s = await paidInvoice(`cb-${seq}-${label.length}`, { withOrder: true });
      await productsMemo(s, o);
      expect(await credited(s)).toBe(expected);
    });

    it("counts a line-less item of this order, not another invoice's line", async () => {
      const s = await paidInvoice("cb-order", { withOrder: true });
      await productsMemo(s, { item: { sourceInvoiceItemId: null, sourceOrderId: s.orderId! } });
      await productsMemo(s, {
        item: { sourceInvoiceItemId: "a-sibling-line", sourceOrderId: s.orderId! },
      });
      expect(await credited(s)).toBe(20);
    });
  });
});
