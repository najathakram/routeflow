/**
 * W-2620, real Postgres: an invoice-led business's DELIVERED sale is voided by Void sale (which asks what came back),
 * never by the plain void (which leaves the goods off the shelf). The switch is read from the database.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2620-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({ getOrGenerate: jest.fn() })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import { IdempotencyService } from "../common/idempotency.service";
import { lockReturnCustomer } from "../returns/return-customer-lock";
import { describeDb } from "../common/testing/db-spec";
import { assertVoidSaleAcceptable, InvoiceSaleVoider } from "./correction/void-sale";
import { buildInvoiceLedHarness } from "./correction/testing/invoice-led-db-harness";
import { INVOICE_EDIT_MOVES_STOCK_KEY } from "./invoice-led";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let seq = 0;

describeDb("W-2620: plain void of a delivered sale, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const tenants: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  }, 120_000);
  afterAll(async () => {
    for (const tenantId of tenants) {
      const w = { where: { tenantId } };
      const p = h.prisma;
      for (const model of [
        p.auditLog,
        p.return,
        p.regulatedSalesLedger,
        p.creditNote,
        p.systemConfig,
        p.deliveryMutation,
        p.invoicePayment,
        p.advancePayment,
        p.orderRevision,
        p.stockMovement,
        p.invoiceItem,
        p.invoice,
        p.orderItem,
        p.order,
        p.customer,
        p.product,
        p.tenantFeatureConfig,
        p.user,
      ])
        // eslint-disable-next-line no-await-in-loop
        await (model as any).deleteMany(w).catch(() => undefined);
      // eslint-disable-next-line no-await-in-loop
      await p.tenant.delete({ where: { id: tenantId } }).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /** A sale of 10 x $5 (shelf 100 -> 90) with one invoice. `mode` is the stored switch row (null = no row). */
  async function seed(
    o: {
      mode?: string | null;
      order?: "DELIVERED" | "CONFIRMED" | null;
      deliveredQty?: number;
      status?: "SENT" | "DRAFT" | "VOID" | "PAID";
      /** Paid in full from the customer's own balance. */
      paidBy?: "CREDIT_NOTE" | "ADVANCE";
      cash?: number;
      /** A credit memo made with products on this sale (an INLINE return whose note names no invoice). */
      memo?: boolean;
    } = {},
  ) {
    const { prisma } = h;
    seq += 1;
    const slug = assertTestTenant(`qa-w2620-${RUN}-${seq}`, "invoice-sale-void-guard.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2620 ${slug}` } })).id;
    tenants.push(tenantId);
    const mode = o.mode === undefined ? "on" : o.mode;
    if (mode)
      await prisma.tenantFeatureConfig.create({
        data: { tenantId, featureKey: INVOICE_EDIT_MOVES_STOCK_KEY, mode, reason: "seed" },
      });
    const user = async (tag: string, role: "CUSTOMER" | "TENANT_ADMIN") =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role,
            tenantId,
          },
        })
      ).id;
    const buyer = await user("c", "CUSTOMER");
    const admin = await user("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const product = await prisma.product.create({
      data: { name: `A ${slug}`, unit: "ea", pricePerUnit: 5, currentStock: 100, tenantId },
    });
    const status = o.order === undefined ? "DELIVERED" : o.order;
    let orderId: string | null = null;
    let lineId: string | null = null;
    if (status) {
      orderId = (
        await prisma.order.create({
          data: { customerId: customer.id, status, subtotal: 50, total: 50, tenantId },
        })
      ).id;
      lineId = (
        await prisma.orderItem.create({
          data: {
            tenantId,
            orderId,
            productId: product.id,
            status,
            qty: 10,
            deliveredQty: o.deliveredQty ?? (status === "DELIVERED" ? 10 : 0),
            invoicedQty: 10,
            unitPrice: 5,
            subtotal: 50,
          },
        })
      ).id;
      await h.bookSale(tenantId, orderId, [{ productId: product.id, qty: 10 }]);
    }
    const invoice = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: customer.id,
        orderId,
        invoiceNumber: `INV-W2620-${RUN}-${seq}`,
        status: o.status ?? "SENT",
        subtotal: 50,
        total: 50,
        items: {
          create: [
            {
              tenantId,
              orderItemId: lineId,
              productId: product.id,
              description: product.name,
              qty: 10,
              unitPrice: 5,
              subtotal: 50,
            },
          ],
        },
      },
    });
    let advanceId: string | null = null;
    if (o.paidBy) {
      const own = { customerId: customer.id, tenantId, amount: 50 };
      const source =
        o.paidBy === "ADVANCE"
          ? {
              advancePaymentId: (advanceId = (
                await prisma.advancePayment.create({
                  data: { ...own, balance: 0, method: "CASH" },
                })
              ).id),
            }
          : {
              creditNoteId: (
                await prisma.creditNote.create({
                  data: { ...own, amountUsed: 50, creditNoteNumber: `CN-W2620-${RUN}-${seq}` },
                })
              ).id,
            };
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: invoice.id, amount: 50, method: o.paidBy, ...source },
      });
    }
    if (o.cash)
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: invoice.id, amount: o.cash, method: "CASH" },
      });
    if (o.memo) {
      const own = { customerId: customer.id, tenantId };
      const note = await prisma.creditNote.create({
        data: { ...own, amount: 20, creditNoteNumber: `CM-W2620-${RUN}-${seq}` },
      });
      const items = [{ tenantId, productId: product.id, qty: 2, sourceOrderId: orderId! }];
      await prisma.return.create({
        data: {
          ...own,
          orderId: orderId!,
          reason: "DAMAGED",
          status: "PROCESSED",
          kind: "INLINE",
          creditNoteId: note.id,
          items: { create: items },
        } as any,
      });
    }
    const admins = { sub: admin, role: "TENANT_ADMIN", tenantId } as never;
    const inTenant = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    /** The invoice's status, the shelf, and every row a void writes. */
    const state = async () => ({
      status: (await prisma.invoice.findUnique({ where: { id: invoice.id } }))!.status,
      shelf: Number((await prisma.product.findUnique({ where: { id: product.id } }))!.currentStock),
      moves: await prisma.stockMovement.count({ where: { tenantId } }),
      audits: await prisma.auditLog.count({ where: { tenantId } }),
      invoicedQty: lineId
        ? Number((await prisma.orderItem.findUnique({ where: { id: lineId } }))!.invoicedQty)
        : null,
    });
    return {
      tenantId,
      customerId: customer.id,
      invoiceId: invoice.id,
      orderId,
      state,
      inTenant,
      advanceId: () => advanceId,
      /** The other door, with an answer for the one shipped line. */
      voidSale: (answer: "KEPT" | "CAME_BACK", extra: object = {}) =>
        inTenant(() =>
          new InvoiceSaleVoider(
            h.prisma,
            h.invoicesService,
            h.orders,
            { getEffectiveMode: async () => "on" } as never,
            { emitOrderStatusChanged: jest.fn() } as never,
            new IdempotencyService(),
          ).voidSale(
            invoice.id,
            { reason: "wrong sale", shippedLines: [{ orderItemId: lineId!, answer }], ...extra },
            admins,
          ),
        ),
      voidIt: () => inTenant(() => h.invoicesService.voidInvoice(invoice.id, admins)),
    };
  }

  const answer = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: any) => ({ status: e.getStatus?.(), ...(e.getResponse?.() as object) }),
    );
  const untouched = { status: "SENT", shelf: 90, moves: 1, audits: 0, invoicedQty: 10 };

  it("refuses a delivered sale, the same way twice, and writes nothing", async () => {
    const s = await seed();
    const expected = {
      status: 409,
      code: "INVOICE_VOID_DELIVERED_SALE",
      message: "This sale was delivered. Use Void sale, so RouteFlow can ask what came back.",
    };
    expect(await answer(s.voidIt())).toEqual(expected);
    expect(await answer(s.voidIt())).toEqual(expected);
    expect(await s.state()).toEqual(untouched);
  });

  // Ruling 08:01Z: the plain void is closed only where Void sale is open.
  it("on two invoices: Void sale does not take it, so the plain void answers as before", async () => {
    const s = await seed();
    await h.prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderId: s.orderId,
        invoiceNumber: `INV-W2620-${RUN}-${seq}-2`,
        status: "SENT",
        subtotal: 0,
        total: 0,
      },
    });
    expect(await answer(s.voidIt())).toBeNull();
    expect((await s.state()).status).toBe("VOID");
  });

  it("a cash refund on the order: the plain void answers as before (the cash refund refusal)", async () => {
    const s = await seed();
    await h.prisma.return.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        orderId: s.orderId!,
        returnNumber: `RET-W2620-${RUN}-${seq}`,
        kind: "STANDARD",
        status: "REFUNDED",
        refundMethod: "EXTERNAL_REFUND",
        refundedAt: new Date(),
        reason: "DAMAGED",
      },
    });
    expect(await answer(s.voidIt())).toMatchObject({ code: "INVOICE_HAS_CASH_REFUND" });
    expect((await s.state()).status).toBe("SENT");
  });

  // The goods on the refunded return were priced from another sale, so this invoice carries no trace of the money.
  for (const mode of ["on", "off"])
    it(`a cash refund recorded on this order, priced from another sale (switch ${mode})`, async () => {
      const s = await seed({ mode });
      const line = await h.prisma.orderItem.findFirstOrThrow({ where: { orderId: s.orderId! } });
      const older = await h.prisma.order.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          status: "DELIVERED",
          subtotal: 50,
          total: 50,
        },
      });
      await h.prisma.return.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.orderId!,
          returnNumber: `RET-W2620-${RUN}-${seq}`,
          reason: "DAMAGED",
          kind: "INLINE",
          status: "REFUNDED",
          refundMethod: "EXTERNAL_REFUND",
          refundedAt: new Date(),
          refundTender: "CASH",
          creditSubtotal: 10,
          items: {
            create: [
              { tenantId: s.tenantId, productId: line.productId, qty: 2, sourceOrderId: older.id },
            ],
          },
        } as any,
      });
      if (mode === "off") {
        expect(await answer(s.voidIt())).toBeNull();
        expect((await s.state()).status).toBe("VOID");
        return;
      }
      expect(await answer(s.voidIt())).toMatchObject({
        status: 409,
        code: "ORDER_HAS_CASH_REFUND",
        message:
          "Part of this order was refunded in cash. Issue a credit memo instead of cancelling.",
      });
      expect(await s.state()).toEqual(untouched);
    });

  it("an unreadable switch says try again, and writes nothing", async () => {
    const s = await seed({ mode: "broken" });
    expect(await answer(s.voidIt())).toEqual({
      status: 503,
      code: "INVOICE_SWITCH_UNREADABLE",
      message: "Nothing was saved. Please try again in a moment.",
    });
    expect(await s.state()).toEqual(untouched);
  });

  // A payment is answered first, in its own words; the take-back Void sale is the way on and takes it back.
  it("a part-paid delivered sale: plain void refused, nothing written; Void sale takes the money back", async () => {
    const s = await seed({ cash: 20 });
    expect(await answer(s.voidIt())).toMatchObject({
      status: 400,
      message: expect.stringContaining("Reverse or refund those payments first"),
    });
    expect(await s.state()).toMatchObject({ status: "SENT", shelf: 90 });
    const { updatedAt } = (await h.prisma.invoice.findUnique({ where: { id: s.invoiceId } }))!;
    const takeBack = { takeBack: true, expectedUpdatedAt: updatedAt.toISOString() };
    expect(await answer(s.voidSale("CAME_BACK", takeBack))).toBeNull();
    expect(await s.state()).toMatchObject({ status: "VOID", shelf: 100 });
    const credit = await h.prisma.advancePayment.findFirst({ where: { tenantId: s.tenantId } });
    expect(Number(credit!.balance)).toBe(20);
  });

  it("unpaid, with a products credit memo: refused; Void sale then says to Undo the memo", async () => {
    const s = await seed({ memo: true });
    expect(await answer(s.voidIt())).toMatchObject({ code: "INVOICE_VOID_DELIVERED_SALE" });
    expect(await answer(s.voidSale("CAME_BACK"))).toMatchObject({
      code: "INVOICE_VOID_SALE_TAKE_BACK_REFUSED",
      message: expect.stringContaining("choose Undo"),
    });
    expect(await s.state()).toMatchObject({ status: "SENT", shelf: 90 });
  });

  // A credit memo capture holds the customer's returns lock while it prices the sale: Void sale waits for it.
  it("Void sale waits for a return being captured for this customer", async () => {
    const s = await seed();
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const capture = h.prisma.$transaction(
      async (tx: any) => {
        await lockReturnCustomer(tx, { customerId: s.customerId, tenantId: s.tenantId });
        held();
        await new Promise<void>((r) => (release = r));
      },
      { timeout: 20_000 },
    );
    await holding;
    let done = false;
    const voiding = answer(s.voidSale("KEPT")).finally(() => (done = true));
    await new Promise((r) => setTimeout(r, 1500));
    const early = done;
    release();
    await capture;
    expect(await voiding).toBeNull();
    expect(early).toBe(false);
  }, 30_000);

  // W-2598: an old sale with no delivered count is asked too, counted from its invoice.
  it.each([
    ["KEPT", 90, "counted", {}],
    ["CAME_BACK", 100, "counted", {}],
    ["KEPT", 90, "old data: no delivered count", { deliveredQty: 0 }],
    ["CAME_BACK", 100, "old data: no delivered count", { deliveredQty: 0 }],
  ] as const)(
    "after the refusal, Void sale finishes (%s, shelf %i, %s)",
    async (reply, shelf, _n, opts) => {
      const s = await seed(opts);
      expect(await answer(s.voidIt())).toMatchObject({ code: "INVOICE_VOID_DELIVERED_SALE" });
      expect(await answer(s.voidSale(reply))).toBeNull();
      expect(await s.state()).toMatchObject({ status: "VOID", shelf });
    },
  );

  it.each(["CREDIT_NOTE", "ADVANCE"] as const)(
    "a sale paid only by %s: plain void is refused, Void sale finishes",
    async (paidBy) => {
      const s = await seed({ status: "PAID", paidBy });
      expect(await answer(s.voidIt())).toMatchObject({ code: "INVOICE_VOID_DELIVERED_SALE" });
      expect(await answer(s.voidSale("CAME_BACK"))).toBeNull();
      expect(await s.state()).toMatchObject({ status: "VOID", shelf: 100 });
      const id = s.advanceId();
      if (id) {
        const advance = await h.prisma.advancePayment.findUnique({ where: { id } });
        expect(Number(advance!.balance)).toBe(50);
      }
    },
  );

  it.each([
    ["sale not delivered yet", { order: "CONFIRMED" as const }],
    ["switch off (no row)", { mode: null }],
    ["switch off (stored)", { mode: "off" }],
    ["invoice with no order, unreadable switch", { order: null, mode: "broken" }],
    ["draft invoice", { status: "DRAFT" as const }],
  ])("voids as before: %s", async (_n, opts) => {
    const s = await seed(opts);
    const before = await s.state();
    expect(await answer(s.voidIt())).toBeNull();
    const after = await s.state();
    expect([after.status, after.shelf, after.moves]).toEqual(["VOID", before.shelf, before.moves]);
  });

  it("an already voided invoice keeps today's answer", async () => {
    const s = await seed({ status: "VOID" });
    const got = await answer(s.voidIt());
    expect(got).not.toBeNull();
    expect((got as any).code).not.toBe("INVOICE_VOID_DELIVERED_SALE");
  });

  describe("Void sale's own switch read", () => {
    // The harness's cached read answers "unset", which is what a failed cached read answers.
    const accept = async (s: Awaited<ReturnType<typeof seed>>) =>
      s.inTenant(async () =>
        assertVoidSaleAcceptable(
          (h.orders as any).featureConfig,
          s.tenantId,
          h.prisma.forTenant(),
          s.invoiceId,
          { orderId: s.orderId, status: "SENT" },
        ),
      );

    it("unreadable: try again, never 'use Void invoice'", async () => {
      const s = await seed({ mode: "broken" });
      expect(await answer(accept(s))).toMatchObject({
        status: 503,
        code: "INVOICE_SWITCH_UNREADABLE",
      });
    });

    it("stored on: the sale is judged (it asks what came back)", async () => {
      const s = await seed();
      expect(await answer(accept(s))).toMatchObject({ code: "INVOICE_VOID_SALE_ANSWER_MISSING" });
    });

    it("no row: today's answer", async () => {
      const s = await seed({ mode: null });
      expect(await answer(accept(s))).toMatchObject({ code: "INVOICE_VOID_SALE_NOT_A_SALE" });
    });
  });
});
