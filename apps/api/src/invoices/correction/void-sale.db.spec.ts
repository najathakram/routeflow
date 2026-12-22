/**
 * IF-1S.5 PR 5a (decision 2026-12-01, "Failing tests: PR 5 - void sale"), real Postgres: POST /invoices/:id/void-sale
 * cancels the sale's order and voids its one live invoice in ONE transaction (`cancelOrderInTx`), keeps shipped units
 * booked unless the line "came back", takes its reason through the invoice void's own audit row, and keeps the cancel's
 * refund guard for a paid sale. Master's values: the plain void leaves the order DELIVERED with `invoicedQty` released.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-if1s5-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created, in FK order.
 */
jest.mock("../invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { describeDb } from "../../common/testing/db-spec";
import { OFFICE_MARKED_NOTE } from "../../orders/office-evidence-completion";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";
import { IdempotencyService } from "../../common/idempotency.service";
import { InvoiceSaleVoider } from "./void-sale";
import { moveInvoiceExcessToCreditInTx } from "../excess-to-credit";
import { lowerPaymentAmountInTx, recorderOf } from "../payment-row-writer";
import { paymentAuditActor } from "../payment-audit";
import { createAdvanceInTx } from "../../customers/advance-balance-write";
import {
  cancelBlockers,
  lockOrderForCancel,
  readInvoicesWithPaymentsInTx,
} from "../../orders/order-cancel-impact";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("IF-1S.5 PR 5a: void sale, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  let voider: InvoiceSaleVoider;
  const emitted = jest.fn(); // the gateway's emitOrderStatusChanged
  const createdTenantIds: string[] = [];
  beforeEach(() => emitted.mockClear());

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.creditNoteItem.deleteMany(w);
    await h.prisma.creditNote.deleteMany(w);
    await h.prisma.systemConfig.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.orderRevision.deleteMany(w);
    await h.prisma.orderItem.deleteMany(w);
    await h.prisma.order.deleteMany(w);
    await h.prisma.customer.deleteMany(w);
    await h.prisma.product.deleteMany(w);
    await h.prisma.user.deleteMany(w);
    await h.prisma.tenant.delete({ where: { id: tenantId } });
  }

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    voider = new InvoiceSaleVoider(
      h.prisma,
      h.invoicesService,
      h.orders,
      (h.orders as any).featureConfig,
      { emitOrderStatusChanged: emitted } as any,
      new IdempotencyService(),
    );
  }, 120_000);

  afterAll(async () => {
    for (const tenantId of createdTenantIds) await cleanupTenant(tenantId).catch(() => undefined);
    await h?.prisma.$disconnect();
  }, 120_000);

  /**
   * An office sale of 10 x A at $5 (and, with `withB`, 5 x B at $4), its create settle's SALE rows and ONE SENT invoice
   * billing every line. `shipped` (default true): DELIVERED with every delivered figure; false = CONFIRMED, nothing
   * delivered. `paid`: a CASH payment. `siblings`: A and B are billed on two invoices of the sale. `on`: the switch.
   */
  async function seed(
    opts: {
      cutTo?: number; // A's qty after an earlier cut (delivered stays 10)
      legacy?: boolean; // DELIVERED, no recorded quantity at all
      colZero?: boolean; // delivery rows but the column reads 0 (SA-1089)
      on?: boolean;
      shipped?: boolean;
      withB?: boolean;
      paid?: number;
      siblings?: boolean;
      writtenOff?: boolean;
    } = {},
  ) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-if1s5-${RUN}-${tenantSeq}`, "void-sale.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `if1s5 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    if (opts.on !== false) h.switchOn.add(tenantId);
    const user = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as any,
            tenantId,
          },
        })
      ).id;
    const buyer = await user("c", "CUSTOMER");
    const admin = await user("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const product = (tag: string, price: number) =>
      prisma.product.create({
        data: {
          name: `${tag} ${slug}`,
          unit: "ea",
          pricePerUnit: price,
          currentStock: 100,
          tenantId,
        },
      });
    const pA = await product("A", 5);
    const pB = await product("B", 4);
    const shipped = opts.shipped !== false;
    const lines = [
      { product: pA, qty: 10, price: 5 },
      ...(opts.withB || opts.siblings ? [{ product: pB, qty: 5, price: 4 }] : []),
    ];
    const total = lines.reduce((s, l) => s + l.qty * l.price, 0);
    const order = await prisma.order.create({
      data: {
        customerId: customer.id,
        status: shipped ? "DELIVERED" : "CONFIRMED",
        subtotal: total,
        total,
        tenantId,
      },
    });
    const items: { id: string }[] = [];
    for (const l of lines) {
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: l.product.id,
          status: shipped ? "DELIVERED" : "CONFIRMED",
          qty: l.product.id === pA.id && opts.cutTo != null ? opts.cutTo : l.qty,
          deliveredQty: shipped && !opts.legacy && !opts.colZero ? l.qty : 0,
          invoicedQty: l.qty,
          unitPrice: l.price,
          subtotal: l.qty * l.price,
        },
      });
      items.push(li);
      if (shipped && !opts.legacy)
        await prisma.deliveryMutation.create({
          data: {
            tenantId,
            orderId: order.id,
            orderItemId: li.id,
            productId: l.product.id,
            routeRunStopId: null,
            driverId: null,
            type: "DELIVERED",
            quantityDelivered: l.qty,
            note: OFFICE_MARKED_NOTE,
          },
        });
    }
    await h.bookSale(
      tenantId,
      order.id,
      lines.map((l) => ({ productId: l.product.id, qty: l.qty })),
    );
    const invoiceOf = async (n: number, billed: typeof lines, lineIds: string[]) => {
      const sum = billed.reduce((s, l) => s + l.qty * l.price, 0);
      return prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-IF1S5-${RUN}-${tenantSeq}-${n}`,
          status: opts.writtenOff ? "WRITTEN_OFF" : opts.paid ? "PARTIAL" : "SENT",
          subtotal: sum,
          total: sum,
          items: {
            create: billed.map((l, k) => ({
              tenantId,
              orderItemId: lineIds[k],
              productId: l.product.id,
              description: l.product.name,
              qty: l.qty,
              unitPrice: l.price,
              subtotal: l.qty * l.price,
            })),
          } as any,
        },
      });
    };
    const invoice = opts.siblings
      ? await invoiceOf(1, [lines[0]], [items[0].id])
      : await invoiceOf(
          1,
          lines,
          items.map((i) => i.id),
        );
    if (opts.siblings) await invoiceOf(2, [lines[1]], [items[1].id]);
    if (opts.paid)
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: opts.paid.toFixed(2),
          method: "CASH",
          status: "PAID",
        } as any,
      });
    const principal = {
      sub: admin,
      username: `a-${slug}`,
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const baseline = await prisma.stockMovement.count({ where: { tenantId } });
    return {
      tenantId,
      order,
      lineA: items[0],
      lineB: items[1],
      invoice,
      pA,
      pB,
      principal,
      baseline,
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  const run = (s: Seeded, dto: Record<string, unknown> = {}, key?: string) =>
    h.tenantCtx.run(s.tenantId, () => voider.voidSale(s.invoice.id, dto as any, s.principal, key));
  const newRows = async (s: Seeded) =>
    (
      await h.prisma.stockMovement.findMany({
        where: { tenantId: s.tenantId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    )
      .slice(s.baseline)
      .map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) }));
  const onHand = async (productId: string) =>
    Number((await h.prisma.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);
  const stateOf = async (s: Seeded) => ({
    invoice: (await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } })).status,
    order: (await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } })).status,
  });
  const voidedRows = (s: Seeded) =>
    h.prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, entityId: s.invoice.id, action: "invoice.voided" },
    });
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e: any) {
      return { status: e.getStatus?.(), code: e.getResponse?.()?.code };
    }
    return "NO_REFUSAL";
  };

  it("void of a shipped single-invoice sale, kept: invoice VOID, order CANCELLED, 0 stock rows, units still booked, reason on the row", async () => {
    const s = await seed();
    await run(s, {
      reason: "customer cancelled the deal",
      shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }],
    });
    // wrong value on master: { invoice: "VOID", order: "DELIVERED" }
    expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
    expect(await newRows(s)).toEqual([]);
    expect(await onHand(s.pA.id)).toBe(90);
    const rows = await voidedRows(s);
    expect(emitted).toHaveBeenCalledTimes(1); // once, after commit
    expect(emitted.mock.calls[0][1]).toMatchObject({
      orderId: s.order.id,
      status: "CANCELLED",
      previousStatus: "DELIVERED",
    });
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0].meta)).toContain("customer cancelled the deal");
  }, 90_000);

  it("void, came back: one SALE row of +10, on-hand 100, then cancelled", async () => {
    const s = await seed();
    await run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "CAME_BACK" }] });
    expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
    expect(await newRows(s)).toEqual([{ p: s.pA.id, type: "SALE", q: 10 }]); // wrong value on master: []
    expect(await onHand(s.pA.id)).toBe(100);
  }, 90_000);

  it("void of a not-yet-delivered sale: on-hand back to 100, order CANCELLED, no answer needed", async () => {
    const s = await seed({ shipped: false });
    await run(s, {});
    expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
    expect(await onHand(s.pA.id)).toBe(100); // wrong value on master: 90
  }, 90_000);

  it("void with a cash payment on it: refused by the cancel's refund guard, nothing written", async () => {
    const s = await seed({ paid: 20 });
    const out = await refusal(
      run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] }),
    );
    expect(out).not.toBe("NO_REFUSAL");
    expect(emitted).not.toHaveBeenCalled(); // the cancel threw inside the transaction: no event
    expect(await stateOf(s)).toEqual({ invoice: "PARTIAL", order: "DELIVERED" });
    expect(await newRows(s)).toEqual([]);
    expect(await onHand(s.pA.id)).toBe(90);
  }, 90_000);

  it("FIX7 a paid sale with a CAME_BACK answer is refused by the payment guard BEFORE any write (400, no return written)", async () => {
    const s = await seed({ paid: 20 });
    const writes: string[] = [];
    const orig = (h.prisma as any).tenantTransaction.bind(h.prisma);
    jest.spyOn(h.prisma as any, "tenantTransaction").mockImplementation((fn: any, o: any) =>
      orig((tx: any) => {
        const p = new Proxy(tx, {
          get: (t: any, k: string) =>
            k === "orderItem"
              ? new Proxy(t.orderItem, {
                  get: (m: any, a: string) =>
                    /^(update|updateMany)$/.test(a)
                      ? (...x: any[]) => (writes.push("orderItem." + a), m[a](...x))
                      : m[a].bind(m),
                })
              : t[k],
        });
        return fn(p);
      }, o),
    );
    const out: any = await refusal(
      run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "CAME_BACK" }] }),
    );
    jest.restoreAllMocks();
    expect(out.status).toBe(400);
    expect(writes).toEqual([]); // red before the fix: the return was written first
    expect(await stateOf(s)).toEqual({ invoice: "PARTIAL", order: "DELIVERED" });
  }, 90_000);

  it("FIX8 a WRITTEN_OFF sale is refused (B1607: never restated), INVOICE_ALREADY_WRITTEN_OFF, zero writes", async () => {
    const s = await seed({ writtenOff: true });
    expect(
      await refusal(run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] })),
    ).toEqual({ status: 409, code: "INVOICE_ALREADY_WRITTEN_OFF" });
    expect(await stateOf(s)).toEqual({ invoice: "WRITTEN_OFF", order: "DELIVERED" });
    expect(await newRows(s)).toEqual([]);
    expect(emitted).not.toHaveBeenCalled();
  }, 90_000);

  it("multi-invoice sale: refused with INVOICE_SALE_HAS_SIBLINGS, nothing written (plain Void invoice stays money-only)", async () => {
    const s = await seed({ siblings: true });
    expect(
      await refusal(run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] })),
    ).toEqual({ status: 409, code: "INVOICE_SALE_HAS_SIBLINGS" });
    expect(await stateOf(s)).toEqual({ invoice: "SENT", order: "DELIVERED" });
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  it("a shipped line with no answer: 409 INVOICE_VOID_SALE_ANSWER_MISSING, nothing written", async () => {
    const s = await seed();
    expect(await refusal(run(s, {}))).toEqual({
      status: 409,
      code: "INVOICE_VOID_SALE_ANSWER_MISSING",
    });
    expect(emitted).not.toHaveBeenCalled(); // a refusal before any write: no event
    expect(await stateOf(s)).toEqual({ invoice: "SENT", order: "DELIVERED" });
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  it("the switch off: 409 INVOICE_VOID_SALE_NOT_A_SALE, nothing written", async () => {
    const s = await seed({ on: false });
    expect(
      await refusal(run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] })),
    ).toEqual({ status: 409, code: "INVOICE_VOID_SALE_NOT_A_SALE" });
    expect(await stateOf(s)).toEqual({ invoice: "SENT", order: "DELIVERED" });
  }, 90_000);

  const CAME_BACK_A = (s: Seeded) => ({
    shippedLines: [{ orderItemId: s.lineA.id, answer: "CAME_BACK" }],
  });

  it("FIX1 came back is WRITTEN: the line reads delivered 0 and its evidence rows sum 0, so a reopen re-takes the full qty", async () => {
    const s = await seed();
    await run(s, CAME_BACK_A(s));
    const line = await h.prisma.orderItem.findUniqueOrThrow({ where: { id: s.lineA.id } });
    const rows = await h.prisma.deliveryMutation.findMany({ where: { orderItemId: s.lineA.id } });
    expect({
      d: Number(line.deliveredQty),
      rows: rows.reduce((n, r) => n + Number(r.quantityDelivered), 0),
    }).toEqual({ d: 0, rows: 0 }); // wrong value: { d: 10, rows: 10 }
  }, 90_000);

  it("FIX2 came back, line cut below delivered (qty 8, delivered 10): the credit is the 10 delivered, on-hand 100", async () => {
    const s = await seed({ cutTo: 8 });
    await run(s, CAME_BACK_A(s));
    expect(await newRows(s)).toEqual([{ p: s.pA.id, type: "SALE", q: 10 }]); // wrong value: +8
    expect(await onHand(s.pA.id)).toBe(100);
  }, 90_000);

  it("FIX3 an old DELIVERED sale with no recorded quantity: 409 ORDER_DELIVERY_QUANTITIES_MISSING, nothing written", async () => {
    const s = await seed({ legacy: true });
    expect(await refusal(run(s, {}))).toEqual({
      status: 409,
      code: "ORDER_DELIVERY_QUANTITIES_MISSING",
    });
    expect(await stateOf(s)).toEqual({ invoice: "SENT", order: "DELIVERED" });
    expect(await onHand(s.pA.id)).toBe(90);
  }, 90_000);

  it("FIX4 delivery rows beside a column of 0 count as shipped: no answer is 409, kept moves no stock", async () => {
    const s = await seed({ colZero: true });
    expect(await refusal(run(s, {}))).toEqual({
      status: 409,
      code: "INVOICE_VOID_SALE_ANSWER_MISSING",
    });
    await run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] });
    expect(await newRows(s)).toEqual([]); // wrong value: +10 (the column said not shipped)
  }, 90_000);

  it("FIX5 void-sale passes the order's carrier guard to the cancel, never null", () => {
    const src = require("fs").readFileSync(require("path").join(__dirname, "void-sale.ts"), "utf8");
    expect(src).not.toMatch(/carrier:\s*null/);
    expect(src).toMatch(/carrierEditGuard/);
  });

  it("FIX6a a duplicate or unknown answer id is a 400, nothing written", async () => {
    const s = await seed();
    const a = { orderItemId: s.lineA.id, answer: "KEPT" };
    expect(
      ((await refusal(run(s, { shippedLines: [a, { ...a, answer: "CAME_BACK" }] }))) as any).status,
    ).toBe(400);
    expect(
      (
        (await refusal(
          run(s, { shippedLines: [a, { orderItemId: randomUUID(), answer: "KEPT" }] }),
        )) as any
      ).status,
    ).toBe(400);
    expect(await stateOf(s)).toEqual({ invoice: "SENT", order: "DELIVERED" });
  }, 90_000);

  it("FIX6b the same Idempotency-Key twice: the retry replays (no error), one event, one void row", async () => {
    const s = await seed();
    const dto = { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] };
    await run(s, dto, "key-" + RUN);
    await run(s, dto, "key-" + RUN); // wrong value: 409 INVOICE_VOID_SALE_NOT_A_SALE
    expect(emitted).toHaveBeenCalledTimes(1);
    expect(await voidedRows(s)).toHaveLength(1);
  }, 90_000);

  it("PROVE FIRST: each payment row at 0.00 with its credit, then the cancel's own payment check", async () => {
    const s = await seed({ shipped: false, paid: 50 });
    const row = await h.prisma.invoicePayment.findFirstOrThrow({
      where: { invoiceId: s.invoice.id },
    });
    const out: Record<string, unknown> = {};
    const ctx = { user: s.principal, tenantId: s.tenantId, timeZone: null };
    await h.tenantCtx.run(s.tenantId, () =>
      h.prisma.tenantTransaction(async (tx: any) => {
        try {
          await moveInvoiceExcessToCreditInTx(tx, ctx, {
            invoiceId: s.invoice.id,
            rowId: row.id,
            excess: 50,
            body: {},
          });
          out.helperWhole = "ok";
        } catch (e: any) {
          out.helperWhole = e.getResponse?.()?.code ?? e.message;
        }
        try {
          await lowerPaymentAmountInTx(tx, s.tenantId, paymentAuditActor(s.principal), row, 0);
          out.lowerToZero = "ok";
        } catch (e: any) {
          out.lowerToZero = e.message.slice(0, 60);
        }
        await tx.invoicePayment.update({ where: { id: row.id }, data: { amount: 0 } });
        await createAdvanceInTx(
          tx,
          {
            customerId: s.invoice.customerId,
            amount: 50,
            balance: 50,
            method: "CASH",
            sourcePaymentId: row.id,
          },
          recorderOf(s.principal, "STAFF"),
          { refs: [{ type: "InvoicePayment", id: row.id }] },
        );
        const locked = await readInvoicesWithPaymentsInTx(tx, [s.invoice.id]);
        out.payments = locked[0].payments.map((p) => `${p.method} ${String(p.amount)} ${p.status}`);
        out.blockers = cancelBlockers(locked);
        try {
          await lockOrderForCancel(tx, s.order.id);
          out.cancelCheck = "passes";
        } catch (e: any) {
          out.cancelCheck = e.message;
        }
      }),
    );
    out.voidSale = await refusal(run(s, {}));
    out.state = await stateOf(s);
    out.onHand = await onHand(s.pA.id);
    expect(out).toEqual({
      // the existing helper takes only the part above the invoice total (excess-to-credit.ts:143)...
      helperWhole: "ORDER_INVOICES_NEED_REVIEW",
      // ...and its door never lowers a row to 0.00 (payment-row-writer.ts:184, pinned in payment-row-writer.spec.ts)
      lowerToZero: expect.stringContaining("PAYMENT_LOWER_REFUSED"),
      payments: ["CASH 0 PAID"],
      blockers: [], // a 0.00 row is no external money: the cancel's own check passes
      cancelCheck: "passes",
      voidSale: "NO_REFUSAL",
      state: { invoice: "VOID", order: "CANCELLED" },
      onHand: 100,
    });
  }, 90_000);

  it("FIX6c an emit that throws after the commit never turns the void into an error", async () => {
    const s = await seed();
    emitted.mockImplementationOnce(() => {
      throw new Error("socket down");
    });
    await run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] });
    expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
  }, 90_000);
});
