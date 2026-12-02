jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { describeDb } from "../common/testing/db-spec";
import {
  issuedEditDbHarness,
  type IssuedEditDbContext,
  type IssuedEditSeed as S,
  type LineSeed,
} from "./testing/issued-edit-db-harness";
import { previewInvoiceEdit } from "./invoice-edit-preview";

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

  it("preview of PAID 100.00 cut to 80.00: 200 with route credit note and excess 20.00, never a 409", async () => {
    const s = await paidInvoice("cut");
    const p = await preview(s, { items: screen(s, { qty: 8 }) });
    expect(p).toMatchObject({ route: "credit_note", totalAfter: 80, paid: 100, excess: 20 });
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
    const cat = await prisma.trackedCategory.create({
      data: { tenantId: s.tenantId, name: `tracked if2p ${RUN_SUFFIX}` },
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
});
