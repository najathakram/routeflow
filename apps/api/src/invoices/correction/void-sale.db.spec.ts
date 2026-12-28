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
import { InvoiceSaleVoider, voidSaleAccepts } from "./void-sale";
import { Test } from "@nestjs/testing";
import { PrismaService } from "../../prisma/prisma.service";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { ReturnsService } from "../../returns/returns.service";
import { ReturnUndoService } from "../../returns/return-undo";
import { InlineReturnsService } from "../../returns/inline-returns.service";
import { InlineReturnsQuoteService } from "../../returns/inline-returns-quote.service";
import { SystemConfigService } from "../../system-config/system-config.service";
import { EncryptionService } from "../../common/encryption.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { AuditService } from "../../audit/audit.service";
import { EntitlementsService } from "../../billing/entitlements.service";
import { RouteFlowGateway } from "../../gateways/routeflow.gateway";
import { NumberingService } from "../../import/numbering.service";
import { InventoryService } from "../../inventory/inventory.service";
import { setupBillUnitRig } from "../../vendor-bills/testing/bill-unit-db-rig";
import { moveInvoiceExcessToCreditInTx } from "../excess-to-credit";
import { lowerPaymentAmountInTx, recorderOf } from "../payment-row-writer";
import { paymentAuditActor } from "../payment-audit";
import { createAdvanceInTx } from "../../customers/advance-balance-write";
import { FULFILMENT_MODEL_KEY } from "../../billing/tenant-config-snapshot";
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
    await h.prisma.stockLot.deleteMany(w);
    await h.prisma.purchaseOrder.deleteMany(w);
    await h.prisma.vendorBillItem.deleteMany(w);
    await h.prisma.vendorBill.deleteMany(w);
    await h.prisma.supplier.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.driver.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.advancePayment.deleteMany(w);
    await h.prisma.returnItem.deleteMany(w);
    await h.prisma.return.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.orderRevision.deleteMany(w);
    await h.prisma.orderItem.deleteMany(w);
    await h.prisma.order.deleteMany(w);
    await h.prisma.routeRun.deleteMany(w);
    await h.prisma.route.deleteMany(w);
    await h.prisma.trackedCategory.deleteMany(w);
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
      priceA?: number; // A's unit price (default 5)
      pays?: Array<{ amount: number; method?: string; status?: string }>; // extra payment rows
      walkIn?: boolean;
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
      data: {
        userId: buyer,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
        ...(opts.walkIn ? { isWalkIn: true } : {}),
      },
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
    const pA = await product("A", opts.priceA ?? 5);
    const pB = await product("B", 4);
    const shipped = opts.shipped !== false;
    const lines = [
      { product: pA, qty: 10, price: opts.priceA ?? 5 },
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
    for (const p of opts.pays ?? [])
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: invoice.id,
          amount: p.amount.toFixed(2),
          method: p.method ?? "CASH",
          status: p.status ?? "PAID",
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
      customerId: customer.id,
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

  it("FIX2 came back, line cut below delivered (qty 8, delivered 10): the 2 kept earlier stay kept, 8 go back, on hand 98", async () => {
    const s = await seed({ cutTo: 8 });
    await run(s, CAME_BACK_A(s));
    expect(await newRows(s)).toEqual([{ p: s.pA.id, type: "SALE", q: 8 }]); // wrong value: +10
    expect(await onHand(s.pA.id)).toBe(98);
  }, 90_000);

  it("FIX3 an old DELIVERED sale with no recorded quantity is asked per line: 409 INVOICE_VOID_SALE_ANSWER_MISSING, nothing written", async () => {
    const s = await seed({ legacy: true });
    expect(await refusal(run(s, {}))).toEqual({
      status: 409,
      code: "INVOICE_VOID_SALE_ANSWER_MISSING",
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

  // ── W-2588 M3: take back a whole paid sale in one save (`takeBack`, decision 2026-12-22) ──
  const token = async (s: Seeded) =>
    (
      await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } })
    ).updatedAt.toISOString();
  const takeBack = async (s: Seeded, answer: "KEPT" | "CAME_BACK" | null = "CAME_BACK") => ({
    takeBack: true,
    expectedUpdatedAt: await token(s),
    ...(answer ? { shippedLines: [{ orderItemId: s.lineA.id, answer }] } : {}),
  });
  const credits = async (s: Seeded) =>
    (
      await h.prisma.advancePayment.findMany({
        where: { tenantId: s.tenantId },
        orderBy: { amount: "desc" },
      })
    ).map((a) => ({
      amount: Number(a.amount),
      balance: Number(a.balance),
      from: a.sourcePaymentId,
    }));
  const payRows = async (s: Seeded) =>
    (
      await h.prisma.invoicePayment.findMany({
        where: { invoiceId: s.invoice.id },
        orderBy: { id: "asc" },
      })
    ).map((r) => ({ id: r.id, amount: Number(r.amount), method: r.method, status: r.status }));
  /** Every row this take-back can write, counted: a refusal must leave all of them as they were. */
  const footprint = async (s: Seeded) => ({
    ...(await stateOf(s)),
    pays: await payRows(s),
    credits: await credits(s),
    stock: (await newRows(s)).length,
    audit: await h.prisma.auditLog.count({ where: { tenantId: s.tenantId } }),
  });
  const TAKE_BACK_REFUSED = { status: 409, code: "INVOICE_VOID_SALE_TAKE_BACK_REFUSED" };

  it("W-2588 paid 100.00 in full: one save makes 100.00 of credit naming the payment, the shelf is back, the invoice void", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    const [pay] = await payRows(s);
    await run(s, await takeBack(s));
    expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
    expect(await payRows(s)).toEqual([{ ...pay, amount: 0 }]);
    expect(await credits(s)).toEqual([{ amount: 100, balance: 100, from: pay.id }]);
    expect(await onHand(s.pA.id)).toBe(100);
  }, 90_000);

  it("W-2588 paid 60 + 40: two credits, each naming its own payment", async () => {
    const s = await seed({ priceA: 10, paid: 60, pays: [{ amount: 40, method: "CHECK" }] });
    const rows = await payRows(s);
    await run(s, await takeBack(s, "KEPT"));
    const byAmount = (a: number) => rows.find((r) => r.amount === a)!.id;
    expect(await credits(s)).toEqual([
      { amount: 60, balance: 60, from: byAmount(60) },
      { amount: 40, balance: 40, from: byAmount(40) },
    ]);
    expect((await payRows(s)).map((r) => r.amount)).toEqual([0, 0]);
    expect(await onHand(s.pA.id)).toBe(90); // KEPT: the goods stay with the customer
  }, 90_000);

  it("W-2588 unpaid and part-paid: unpaid makes no credit; part-paid makes credit of what was paid", async () => {
    const unpaid = await seed({ priceA: 10 });
    await run(unpaid, await takeBack(unpaid));
    expect(await credits(unpaid)).toEqual([]);
    expect(await stateOf(unpaid)).toEqual({ invoice: "VOID", order: "CANCELLED" });
    const part = await seed({ priceA: 10, paid: 30 });
    await run(part, await takeBack(part));
    expect((await credits(part)).map((c) => c.amount)).toEqual([30]);
  }, 90_000);

  it("W-2588 a failure after the first write writes nothing at all", async () => {
    const s = await seed({ priceA: 10, paid: 60, pays: [{ amount: 40 }] });
    const before = await footprint(s);
    jest
      .spyOn(h.orders, "cancelOrderInTx")
      .mockRejectedValueOnce(new Error("forced after the credits"));
    const out = await refusal(run(s, await takeBack(s)));
    jest.restoreAllMocks();
    expect(out).toEqual({ status: undefined, code: undefined });
    expect(await footprint(s)).toEqual(before);
  }, 90_000);

  it("W-2588 the same request twice: one void, one credit; the second is the void's own clean refusal", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    const dto = await takeBack(s);
    await run(s, dto);
    expect(await refusal(run(s, dto))).toEqual({
      status: 409,
      code: "INVOICE_VOID_SALE_NOT_A_SALE",
    });
    expect(await credits(s)).toHaveLength(1);
    expect(await voidedRows(s)).toHaveLength(1);
  }, 90_000);

  it("W-2588 a stale token (someone changed the invoice meanwhile): 409 INVOICE_STALE, nothing written", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    const dto = await takeBack(s);
    await h.prisma.invoice.update({
      where: { id: s.invoice.id },
      data: { notes: "edited meanwhile" },
    });
    const before = await footprint(s);
    expect(await refusal(run(s, dto))).toEqual({ status: 409, code: "INVOICE_STALE" });
    expect(await footprint(s)).toEqual(before);
  }, 90_000);

  it("W-2588 refused in words, nothing written: a walk-in, a check not yet cleared", async () => {
    for (const s of [
      await seed({ priceA: 10, paid: 100, walkIn: true }),
      await seed({ priceA: 10, pays: [{ amount: 100, method: "CHECK", status: "PENDING" }] }),
    ]) {
      const before = await footprint(s);
      expect(await refusal(run(s, await takeBack(s)))).toEqual(TAKE_BACK_REFUSED);
      expect(await footprint(s)).toEqual(before);
    }
  }, 90_000);

  const memo = (s: Seeded, used: number) =>
    h.prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceId: s.invoice.id,
        creditNoteNumber: `CM-W2588-${RUN}-${s.tenantId.slice(0, 6)}`,
        amount: 20,
        amountUsed: used,
        status: used > 0 ? "APPLIED" : "ISSUED",
        reason: "OTHER",
      } as any,
    });

  it("W-2588 a credit memo on this sale already used: refused in words, nothing written", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    await memo(s, 20);
    const before = await footprint(s);
    expect(await refusal(run(s, await takeBack(s)))).toEqual(TAKE_BACK_REFUSED);
    expect(await footprint(s)).toEqual(before);
  }, 90_000);

  it("W-2588 an unused credit memo on this sale: the void does what it does today (the memo is voided), credit is the payment", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    const cn = await memo(s, 0);
    await run(s, await takeBack(s));
    expect((await h.prisma.creditNote.findUniqueOrThrow({ where: { id: cn.id } })).status).toBe(
      "VOID",
    );
    expect((await credits(s)).map((c) => c.amount)).toEqual([100]);
  }, 90_000);

  it("W-2588 own credit applied to the sale is handed back once, as the void does; only the cash becomes new credit", async () => {
    const s = await seed({ priceA: 10, paid: 70 });
    const adv = await h.prisma.advancePayment.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        amount: 30,
        balance: 0,
        method: "CASH",
      } as any,
    });
    await h.prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        amount: "30.00",
        method: "ADVANCE",
        status: "PAID",
        advancePaymentId: adv.id,
      } as any,
    });
    await run(s, await takeBack(s));
    const all = await credits(s);
    expect(all.find((c) => c.from === null)).toMatchObject({ amount: 30, balance: 30 }); // handed back by the void
    expect(all.filter((c) => c.from !== null).map((c) => c.amount)).toEqual([70]);
  }, 90_000);

  it("W-2588 kept in an earlier edit stays kept: qty 8 of 10 delivered, came back credits 8 (on hand 98)", async () => {
    const s = await seed({ cutTo: 8 });
    await run(s, await takeBack(s));
    expect(await newRows(s)).toEqual([{ p: s.pA.id, type: "SALE", q: 8 }]);
    expect(await onHand(s.pA.id)).toBe(98);
  }, 90_000);

  const returnOf = (s: Seeded, status: string) =>
    h.prisma.return.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.order.id,
        customerId: s.customerId,
        reason: "DAMAGED",
        status,
        refundMethod: "EXTERNAL_REFUND",
        items: { create: [{ tenantId: s.tenantId, productId: s.pA.id, qty: 2 }] },
      } as any,
    });

  /** The real returns services on the harness's database (create, approve, receive, refund to credit, cancel, undo). */
  let rs: { returns: any; undo: any; inline: InlineReturnsService };
  const returnsServices = async () => {
    if (rs) return rs;
    const gateway = new Proxy(
      {},
      { get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : jest.fn()) },
    );
    const mod = await Test.createTestingModule({
      providers: [
        CreditNotesService,
        ReturnsService,
        ReturnUndoService,
        RegulatedLedgerService,
        CommissionEngineService,
        AuditService,
        { provide: PrismaService, useValue: h.prisma },
        { provide: EntitlementsService, useValue: { hasFlag: jest.fn().mockResolvedValue(false) } },
        { provide: RouteFlowGateway, useValue: gateway },
        {
          provide: NumberingService,
          useValue: { reserveNext: jest.fn(async () => `CM-W2588-${randomUUID().slice(0, 8)}`) },
        },
      ],
    }).compile();
    const inline: InlineReturnsService = Object.assign(
      Object.create(InlineReturnsService.prototype),
      {
        prisma: h.prisma,
        gateway,
        ledger: mod.get(RegulatedLedgerService),
        creditNotes: mod.get(CreditNotesService),
        numbering: mod.get(NumberingService),
        addonService: { hasAddon: async () => true },
        idempotency: new IdempotencyService(),
        quoteService: new InlineReturnsQuoteService(
          h.prisma,
          new SystemConfigService(h.prisma, new EncryptionService({ get: () => undefined } as any)),
        ),
      },
    );
    rs = { returns: mod.get(ReturnsService), undo: mod.get(ReturnUndoService), inline };
    return rs;
  };
  /** Two of A back on the shelf through a real return: created, approved, received (restocked), optionally refunded to credit. */
  const realReturn = async (s: Seeded, refund: boolean, productId = s.pA.id, qty = 2) => {
    const { returns } = await returnsServices();
    return h.tenantCtx.run(s.tenantId, async () => {
      const r: any = await returns.create(
        { orderId: s.order.id, reason: "EXCESS_ORDER", items: [{ productId, qty }] },
        s.principal.sub,
        "TENANT_ADMIN",
      );
      await returns.approve(r.id);
      await returns.receive(r.id, s.principal.sub, { restock: true });
      if (refund) await returns.processRefund(r.id);
      return r.id as string;
    });
  };

  for (const refund of [false, true])
    it(`W-2588 r2 goods back on a ${refund ? "return refunded to credit" : "received return"}: refused with the true next step; after following it the take-back goes through and the shelf is whole`, async () => {
      const s = await seed({ priceA: 10, paid: 100 });
      const id = await realReturn(s, refund);
      expect(await onHand(s.pA.id)).toBe(92); // 90 out + 2 back on the return
      const before = await footprint(s);
      let message = "";
      await run(s, await takeBack(s)).catch((e: any) => {
        expect(e.getResponse().code).toBe("INVOICE_VOID_SALE_TAKE_BACK_REFUSED");
        message = e.getResponse().message;
      });
      expect(message).toBe(
        `2 of ${s.pA.name} already came back on a return. Cancel or undo that return first, then void the sale.`,
      );
      expect(await footprint(s)).toEqual(before);
      const { returns, undo } = await returnsServices();
      await h.tenantCtx.run(s.tenantId, () =>
        refund ? undo.undo(id, s.principal) : returns.cancel(id, s.principal),
      );
      expect(await onHand(s.pA.id)).toBe(90); // the return's restock undone
      await run(s, await takeBack(s));
      expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
      expect(await onHand(s.pA.id)).toBe(100); // all ten back, once
      expect((await credits(s)).filter((c) => c.from !== null).map((c) => c.amount)).toEqual([100]);
    }, 120_000);

  it("W-2588 an UNPAID sale with goods already back on a return: came back is refused too, nothing written", async () => {
    const s = await seed({ priceA: 10 });
    await realReturn(s, false);
    expect(await onHand(s.pA.id)).toBe(92); // 90 out + 2 back on the return
    const before = await footprint(s);
    let got: unknown = "NO_REFUSAL";
    await run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "CAME_BACK" }] }).catch(
      (e: any) => (got = e.getResponse?.()?.message ?? e.message),
    );
    expect({ got, shelf: await onHand(s.pA.id) }).toEqual({
      got: `2 of ${s.pA.name} already came back on a return. Cancel or undo that return first, then void the sale.`,
      shelf: 92,
    });
    expect(await footprint(s)).toEqual(before);
  }, 120_000);

  it("W-2588 a return only requested (not yet received) gives way: the take-back goes through", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    await returnOf(s, "PENDING");
    await run(s, await takeBack(s));
    expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
    expect(await onHand(s.pA.id)).toBe(100);
  }, 90_000);

  it("W-2588 a refund still pending cannot become store credit once the take-back voided its sale", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    const line = await h.prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id, productId: s.pA.id },
    });
    // two of A back on an inline return, captured for a refund nobody has recorded yet
    const { id } = await h.prisma.return.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.order.id,
        customerId: s.customerId,
        reason: "DAMAGED",
        status: "RECEIVED",
        kind: "INLINE",
        refundMethod: "EXTERNAL_REFUND",
        creditSubtotal: 20,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              productId: s.pA.id,
              qty: 2,
              sourceOrderId: s.order.id,
              sourceOrderItemId: s.lineA.id,
              sourceInvoiceItemId: line.id,
            },
          ],
        },
      } as any,
    });
    await run(s, await takeBack(s, "KEPT"));
    const credit = async () => {
      const memos = await h.prisma.creditNote.findMany({
        where: { tenantId: s.tenantId, status: { not: "VOID" } },
      });
      return (
        (await credits(s)).reduce((sum, c) => sum + c.balance, 0) +
        memos.reduce((sum, m) => sum + Number(m.amount) - Number(m.amountUsed), 0)
      );
    };
    const row = () => h.prisma.return.findUniqueOrThrow({ where: { id } });
    const before = await row();
    const { inline } = await returnsServices();
    let code: unknown = "NO_REFUSAL";
    await h.tenantCtx
      .run(s.tenantId, () => inline.storeCreditInstead(id, s.principal))
      .catch((e: any) => (code = e.getResponse?.()?.code ?? e.message));
    expect({ code, credit: await credit() }).toEqual({
      code: "RETURN_NOTHING_BILLED",
      credit: 100,
    });
    expect(await row()).toEqual(before);
  }, 120_000);

  /**
   * The hole the Mac's walk found: a return recorded on THIS sale whose item was priced from the customer's OTHER sale of
   * the same product (the quote takes the newest invoice by issue day). `other`: the returned product is not sold here.
   */
  async function returnRecordedHere(
    paid: number | undefined,
    state: "REFUNDED_CASH" | "MEMO" | "PENDING" | "NONE", // NONE: the older sale only
    other = false,
  ) {
    const s = await seed({ priceA: 10, ...(paid ? { paid } : {}) });
    const tenantId = s.tenantId;
    const product = other
      ? await h.prisma.product.create({
          data: {
            tenantId,
            name: `Other ${randomUUID().slice(0, 8)}`,
            unit: "each",
            pricePerUnit: 10,
          } as any,
        })
      : s.pA;
    const older = await h.prisma.order.create({
      data: {
        tenantId,
        customerId: s.customerId,
        orderNumber: `ORD-W2588-${randomUUID().slice(0, 8)}`,
        status: "DELIVERED",
        subtotal: 100,
        total: 100,
      } as any,
    });
    const invoice = await h.prisma.invoice.create({
      data: {
        tenantId,
        customerId: s.customerId,
        orderId: older.id,
        invoiceNumber: `INV-W2588-${randomUUID().slice(0, 8)}`,
        status: "PAID",
        subtotal: 100,
        total: 100,
      },
    });
    const line = await h.prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        productId: product.id,
        description: "older",
        qty: 10,
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    if (state === "NONE") return { s, id: "", older };
    const memo =
      state === "MEMO"
        ? await h.prisma.creditNote.create({
            data: {
              tenantId,
              customerId: s.customerId,
              creditNoteNumber: `CM-W2588-${randomUUID().slice(0, 8)}`,
              amount: 20,
              status: "ISSUED",
            } as any,
          })
        : null;
    const { id } = await h.prisma.return.create({
      data: {
        tenantId,
        orderId: s.order.id,
        customerId: s.customerId,
        reason: "DAMAGED",
        kind: "INLINE",
        status: state === "MEMO" ? "PROCESSED" : state === "PENDING" ? "RECEIVED" : "REFUNDED",
        ...(memo ? { creditNoteId: memo.id } : { refundMethod: "EXTERNAL_REFUND" }),
        ...(state === "REFUNDED_CASH" ? { refundedAt: new Date(), refundTender: "CASH" } : {}),
        creditSubtotal: 20,
        items: {
          create: [
            {
              tenantId,
              productId: product.id,
              qty: 2,
              sourceOrderId: older.id,
              sourceInvoiceItemId: line.id,
            },
          ],
        },
      } as any,
    });
    return { s, id, older };
  }
  const refusalOf = (p: Promise<unknown>) =>
    p.then(
      () => "NO_REFUSAL",
      (e: any) => e.getResponse?.()?.code ?? e.message,
    );
  const dryRun = (s: Seeded) =>
    h.tenantCtx.run(s.tenantId, () =>
      voidSaleAccepts((h.orders as any).featureConfig, s.tenantId, h.prisma.forTenant(), s.invoice),
    );

  it("W-2588 r3 (a) a cash refund recorded on this order, sourced from another sale: refused on both paths, dry run and save, Back or Kept", async () => {
    const { s } = await returnRecordedHere(100, "REFUNDED_CASH");
    const before = await footprint(s);
    const got = {
      offered: await dryRun(s),
      back: await refusalOf(run(s, await takeBack(s))),
      kept: await refusalOf(run(s, await takeBack(s, "KEPT"))),
      plain: await refusalOf(
        run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] }),
      ),
    };
    expect(got).toEqual({
      offered: false,
      back: "ORDER_HAS_CASH_REFUND",
      kept: "ORDER_HAS_CASH_REFUND",
      plain: expect.any(String),
    });
    expect(got.plain).not.toBe("NO_REFUSAL");
    expect(await footprint(s)).toEqual(before);
  }, 150_000);

  it("W-2588 r3 (b) a credit memo from a return recorded on this order: the memo sentence, nothing written", async () => {
    const { s } = await returnRecordedHere(100, "MEMO");
    const before = await footprint(s);
    await expect(run(s, await takeBack(s, "KEPT"))).rejects.toMatchObject({
      response: { message: INLINE_MEMO },
    });
    expect(await footprint(s)).toEqual(before);
  }, 120_000);

  it("W-2588 r3 (c)(e) goods received on a return recorded on this order: came back is refused, paid and unpaid", async () => {
    for (const paid of [100, undefined]) {
      const { s } = await returnRecordedHere(paid, "PENDING");
      const before = await footprint(s);
      const dto = paid
        ? await takeBack(s)
        : { shippedLines: [{ orderItemId: s.lineA.id, answer: "CAME_BACK" }] };
      await expect(run(s, dto)).rejects.toMatchObject({
        response: {
          message: `2 of ${s.pA.name} already came back on a return. Cancel or undo that return first, then void the sale.`,
        },
      });
      expect(await footprint(s)).toEqual(before);
    }
  }, 180_000);

  /** Two of A captured from this sale's page through the screen's own service, priced from the customer's older sale. */
  async function capturedHere(resolution: "STORE_CREDIT" | "REFUND") {
    const { s, older } = await returnRecordedHere(100, "NONE");
    // the older sale's invoice is the newest by issue day, so the capture prices the return from it
    await h.prisma.invoice.updateMany({
      where: { id: s.invoice.id },
      data: { issueDate: new Date(Date.now() - 5 * 86_400_000) },
    });
    await h.prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: older.id,
        productId: s.pA.id,
        name: "older",
        qty: 10,
        deliveredQty: 10,
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    if (resolution === "REFUND") {
      const paid = await h.prisma.invoice.findFirstOrThrow({ where: { orderId: older.id } });
      await h.prisma.invoicePayment.create({
        data: { tenantId: s.tenantId, invoiceId: paid.id, amount: 100, method: "CASH" } as any,
      });
    }
    const { inline } = await returnsServices();
    const { id } = await h.tenantCtx.run(s.tenantId, () =>
      inline.capture(
        {
          customerId: s.customerId,
          orderId: s.order.id,
          items: [{ productId: s.pA.id, qty: 2, boxes: 0, pieces: 2 }],
          returnKey: `w2588-${randomUUID()}`,
          resolution,
        } as any,
        s.principal,
      ),
    );
    return { s, older, inline, id: id as string };
  }

  it("W-2588 r3 (f) store credit captured from this order's page, priced from an older sale: the void is refused, nothing written", async () => {
    const { s, older } = await capturedHere("STORE_CREDIT");
    const items = await h.prisma.returnItem.findMany({ where: { tenantId: s.tenantId } });
    expect(items.map((i) => i.sourceOrderId)).toEqual([older.id]);
    const before = await footprint(s);
    await expect(run(s, await takeBack(s))).rejects.toMatchObject({
      response: { message: INLINE_MEMO },
    });
    expect(await footprint(s)).toEqual(before);
  }, 150_000);

  it("W-2588 r3 (d) a return here of another product does not stop the void", async () => {
    for (const state of ["REFUNDED_CASH", "MEMO"] as const) {
      const { s } = await returnRecordedHere(100, state, true);
      await run(s, await takeBack(s));
      expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
    }
  }, 180_000);

  it("W-2658 a store credit being saved while Void sale starts: the void waits for it, then says to undo that credit memo", async () => {
    const { s, inline, id } = await capturedHere("REFUND");
    let saving!: () => void;
    let finish!: () => void;
    const started = new Promise<void>((r) => (saving = r));
    const gate = new Promise<void>((r) => (finish = r));
    // the store credit stops inside its own transaction, holding the return and the order, its credit not saved yet
    jest.spyOn((inline as any).numbering, "reserveNext").mockImplementationOnce(async () => {
      saving();
      await gate;
      return `CM-W2658-${randomUUID().slice(0, 8)}`;
    });
    const credit = refusalOf(
      h.tenantCtx.run(s.tenantId, () => inline.storeCreditInstead(id, s.principal)),
    );
    await Promise.race([started, credit]);
    const voiding = run(s, await takeBack(s, "KEPT")).then(
      () => "NO_REFUSAL",
      (e: any) => ({ code: e.getResponse?.()?.code, message: e.message }),
    );
    const waits = async () =>
      (
        await h.prisma.$queryRaw<
          unknown[]
        >`SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`
      ).length > 0;
    let waited = false;
    for (let n = 0; n < 40 && !waited; n += 1) {
      await new Promise((r) => setTimeout(r, 50));
      waited = await waits();
    }
    finish();
    expect({ waited, credit: await credit, voided: await voiding }).toEqual({
      waited: true,
      credit: "NO_REFUSAL",
      voided: { code: TAKE_BACK_REFUSED.code, message: INLINE_MEMO },
    });
    expect((await stateOf(s)).invoice).not.toBe("VOID");
    expect((await credits(s)).length).toBe(0); // the payment was not turned into credit as well
  }, 120_000);

  it("W-2588 r3 a pending refund recorded here: once the take-back made the money credit, no refund and no store credit on it", async () => {
    const { s, id } = await returnRecordedHere(100, "PENDING");
    await run(s, await takeBack(s, "KEPT"));
    const { inline } = await returnsServices();
    const row = () => h.prisma.return.findUniqueOrThrow({ where: { id } });
    const before = await row();
    const got = {
      store: await refusalOf(
        h.tenantCtx.run(s.tenantId, () => inline.storeCreditInstead(id, s.principal)),
      ),
      cash: await refusalOf(
        h.tenantCtx.run(s.tenantId, () =>
          inline.refund(id, { tender: "CASH", expectedAmount: 20 } as any, s.principal),
        ),
      ),
    };
    expect(got).toEqual({ store: "RETURN_NOTHING_BILLED", cash: "RETURN_NOTHING_BILLED" });
    expect(await row()).toEqual(before);
    expect((await credits(s)).map((c) => c.balance)).toEqual([100]);
  }, 150_000);

  it("W-2588 r4 a taken-back sale reopened, delivered and paid again refunds a return as usual", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    const tenantId = s.tenantId;
    await run(s, await takeBack(s, "KEPT"));
    await h.tenantCtx.run(tenantId, () => h.orders.reopenOrder(s.order.id, s.principal));
    await h.prisma.order.update({ where: { id: s.order.id }, data: { status: "DELIVERED" } });
    await h.prisma.orderItem.updateMany({
      where: { orderId: s.order.id },
      data: { status: "DELIVERED" },
    });
    const invoice = await h.prisma.invoice.create({
      data: {
        tenantId,
        customerId: s.customerId,
        orderId: s.order.id,
        invoiceNumber: `INV-W2588-${randomUUID().slice(0, 8)}`,
        status: "PAID",
        subtotal: 100,
        total: 100,
      },
    });
    const line = await h.prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: invoice.id,
        orderItemId: s.lineA.id,
        productId: s.pA.id,
        description: "again",
        qty: 10,
        unitPrice: 10,
        subtotal: 100,
      } as any,
    });
    await h.prisma.invoicePayment.create({
      data: { tenantId, invoiceId: invoice.id, amount: 100, method: "CASH" },
    });
    const { id } = await h.prisma.return.create({
      data: {
        tenantId,
        orderId: s.order.id,
        customerId: s.customerId,
        reason: "DAMAGED",
        status: "RECEIVED",
        kind: "INLINE",
        refundMethod: "EXTERNAL_REFUND",
        creditSubtotal: 20,
        items: {
          create: [
            {
              tenantId,
              productId: s.pA.id,
              qty: 2,
              sourceOrderId: s.order.id,
              sourceOrderItemId: s.lineA.id,
              sourceInvoiceItemId: line.id,
            },
          ],
        },
      } as any,
    });
    const { inline } = await returnsServices();
    const got = await refusalOf(
      h.tenantCtx.run(tenantId, () =>
        inline.refund(id, { tender: "CASH", expectedAmount: 20 } as any, s.principal),
      ),
    );
    const row = await h.prisma.return.findUniqueOrThrow({ where: { id } });
    expect({ got, paid: !!row.refundedAt, tender: row.refundTender }).toEqual({
      got: "NO_REFUSAL",
      paid: true,
      tender: "CASH",
    });
  }, 150_000);

  const INLINE_MEMO =
    "This sale already has a credit memo for returned items. Open that credit memo and choose Undo, then void the sale.";
  /** A credit memo made with products: an INLINE return whose note carries no invoice (as `mintStandaloneInTx` stores it). */
  const inlineMemo = async (
    s: Seeded,
    o: { used?: number; line?: { id: string }; productId?: string },
  ) => {
    const cn = await h.prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.customerId,
        invoiceId: null,
        creditNoteNumber: `CM-W2588-${randomUUID().slice(0, 8)}`,
        amount: 20,
        amountUsed: o.used ?? 0,
        status: o.used ? "APPLIED" : "ISSUED",
      } as any,
    });
    await h.prisma.return.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.order.id,
        customerId: s.customerId,
        reason: "DAMAGED",
        status: "PROCESSED",
        kind: "INLINE",
        creditNoteId: cn.id,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              productId: o.productId ?? s.pA.id,
              qty: 2,
              sourceOrderId: s.order.id,
              sourceOrderItemId: (o.line ?? s.lineA).id,
            },
          ],
        },
      } as any,
    });
    return cn;
  };

  it("W-2588 r2 a credit memo for returned items (inline return) refuses the take-back whatever the answers, nothing written", async () => {
    const cases: Array<[string, () => Promise<{ s: Seeded; dto: Record<string, unknown> }>]> = [
      [
        "(a) unused, line KEPT",
        async () => {
          const s = await seed({ priceA: 10, paid: 100 });
          await inlineMemo(s, {});
          return { s, dto: await takeBack(s, "KEPT") };
        },
      ],
      [
        "(b) spent elsewhere",
        async () => {
          const s = await seed({ priceA: 10, paid: 100 });
          await inlineMemo(s, { used: 20 });
          return { s, dto: await takeBack(s, "KEPT") };
        },
      ],
      [
        "(c) on another line",
        async () => {
          const s = await seed({ priceA: 10, paid: 100, withB: true });
          await inlineMemo(s, { line: s.lineB, productId: s.pB.id });
          return {
            s,
            dto: {
              ...(await takeBack(s, "KEPT")),
              shippedLines: [
                { orderItemId: s.lineA.id, answer: "KEPT" },
                { orderItemId: s.lineB.id, answer: "KEPT" },
              ],
            },
          };
        },
      ],
      [
        "(d) part paid, the memo applied here",
        async () => {
          const s = await seed({ priceA: 10, paid: 60 });
          const cn = await inlineMemo(s, { used: 20 });
          await h.prisma.invoicePayment.create({
            data: {
              tenantId: s.tenantId,
              invoiceId: s.invoice.id,
              amount: "20.00",
              method: "CREDIT_NOTE",
              status: "PAID",
              creditNoteId: cn.id,
            } as any,
          });
          return { s, dto: await takeBack(s, "KEPT") };
        },
      ],
    ];
    const out: Record<string, unknown> = {};
    for (const [name, make] of cases) {
      const { s, dto } = await make();
      const before = await footprint(s);
      let got: unknown = "NO_REFUSAL";
      await run(s, dto).catch((e: any) => (got = e.getResponse?.()?.message ?? e.message));
      out[name] = { got, unchanged: JSON.stringify(await footprint(s)) === JSON.stringify(before) };
    }
    expect(out).toEqual(
      Object.fromEntries(cases.map(([n]) => [n, { got: INLINE_MEMO, unchanged: true }])),
    );
  }, 180_000);

  it("W-2588 r2b an unpaid sale with a credit memo for returned items: plain Void sale (no take-back) is refused in words, nothing written", async () => {
    const s = await seed({ priceA: 10 }); // no payments: the plain path
    await inlineMemo(s, {});
    const before = await footprint(s);
    let got: unknown = "NO_REFUSAL";
    await run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] }).catch(
      (e: any) => (got = e.getResponse?.()?.message ?? e.message),
    );
    expect({
      got,
      unchanged: JSON.stringify(await footprint(s)) === JSON.stringify(before),
    }).toEqual({
      got: INLINE_MEMO,
      unchanged: true,
    }); // wrong value on master: NO_REFUSAL (stock and credit both counted twice)
  }, 90_000);

  it("W-2588 r2 deleting the cancelled order after a take-back is refused, and the 100.00 credit stays spendable", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    await run(s, await takeBack(s));
    const [pay] = await payRows(s);
    const out = await refusal(
      h.tenantCtx.run(s.tenantId, () => h.orders.deleteOrder(s.order.id, s.principal)),
    );
    expect(out).toEqual({ status: 409, code: "ORDER_HAS_PAYMENT_CREDIT" });
    expect(await payRows(s)).toEqual([{ ...pay, amount: 0, status: "PAID" }]); // the row the credit names, still confirmed
    expect(await credits(s)).toEqual([{ amount: 100, balance: 100, from: pay.id }]);
  }, 90_000);

  it("W-2588 r2 a delivered custom line (no product) needs no answer and does not break the take-back", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    await h.prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.order.id,
        productId: null,
        name: "Acme custom work",
        status: "DELIVERED",
        qty: 1,
        deliveredQty: 1,
        invoicedQty: 1,
        unitPrice: 0,
        subtotal: 0,
      } as any,
    });
    expect(await refusal(run(s, await takeBack(s)))).toBe("NO_REFUSAL"); // it answers line A only (W-2606)
    expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
  }, 90_000);

  it("W-2588 r2 the answer carries the credit made (takeBackCredit), also on a keyed replay", async () => {
    const s = await seed({ priceA: 10, paid: 60, pays: [{ amount: 40 }] });
    const dto = await takeBack(s);
    const first: any = await run(s, dto, "key-tb-" + RUN);
    const again: any = await run(s, dto, "key-tb-" + RUN);
    expect({ first: first.takeBackCredit, again: again.takeBackCredit }).toEqual({
      first: 100,
      again: 100,
    });
    const plain: any = await run(await seed({ shipped: false }), {});
    expect(plain.takeBackCredit).toBeUndefined(); // without the answer: today's body
  }, 90_000);

  it("W-2588 r2 run money is refused in words, nothing written", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    const route = await h.prisma.route.create({
      data: { tenantId: s.tenantId, name: "Acme route" } as any,
    });
    const runRow = await h.prisma.routeRun.create({
      data: { tenantId: s.tenantId, routeId: route.id, scheduledDate: new Date() } as any,
    });
    await h.prisma.order.update({ where: { id: s.order.id }, data: { routeRunId: runRow.id } });
    const before = await footprint(s);
    expect(await refusal(run(s, await takeBack(s)))).toEqual(TAKE_BACK_REFUSED);
    expect(await footprint(s)).toEqual(before);
  }, 90_000);

  it("W-2588 r2 a regulated line in an open month: the take-back reverses its ledger row, as the void does", async () => {
    const s = await seed({ priceA: 10, paid: 100 });
    const cat = await h.prisma.trackedCategory.create({
      data: { tenantId: s.tenantId, name: "Acme regulated" } as any,
    });
    const item = await h.prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id },
    });
    await h.prisma.regulatedSalesLedger.create({
      data: {
        tenantId: s.tenantId,
        trackedCategoryId: cat.id,
        entryType: "SALE",
        qty: 10,
        netSales: 100,
        soldAt: new Date(),
        periodBucket: new Date().toISOString().slice(0, 7),
        invoiceId: s.invoice.id,
        invoiceItemId: item.id,
        orderId: s.order.id,
        orderItemId: s.lineA.id,
      } as any,
    });
    await run(s, await takeBack(s));
    const rows = await h.prisma.regulatedSalesLedger.findMany({
      where: { tenantId: s.tenantId },
      orderBy: { createdAt: "asc" },
    });
    expect(rows.map((r) => [r.entryType, Number(r.qty)])).toEqual([
      ["SALE", 10],
      ["REVERSAL", -10],
    ]);
    expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
  }, 90_000);

  it("W-2588 a check that bounces after the take-back removes its credit once (balance 0, never twice)", async () => {
    const s = await seed({ priceA: 10, pays: [{ amount: 100, method: "CHECK" }] });
    const [pay] = await payRows(s);
    await h.prisma.invoicePayment.update({
      where: { id: pay.id },
      data: { checkStatus: "DEPOSITED" } as any,
    });
    await run(s, await takeBack(s));
    const bounce = () =>
      h.tenantCtx.run(s.tenantId, () =>
        h.invoicesService.setCheckStatus(
          s.invoice.id,
          pay.id,
          { status: "BOUNCED" } as any,
          s.principal as any,
        ),
      );
    const first = await refusal(bounce());
    const second = await refusal(bounce());
    const [credit] = await h.prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });
    expect({
      first,
      second,
      balance: Number(credit.balance),
      reversed: credit.reference ?? "",
    }).toMatchObject({
      first: "NO_REFUSAL",
      balance: 0,
      reversed: expect.stringContaining(":REVERSED"),
    });
    expect(second).not.toBe("NO_REFUSAL");
  }, 90_000);

  it("FIX6c an emit that throws after the commit never turns the void into an error", async () => {
    const s = await seed();
    emitted.mockImplementationOnce(() => {
      throw new Error("socket down");
    });
    await run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] });
    expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
  }, 90_000);

  /** W-2711: the sale with a charge beside its goods, as `createSale` leaves it (column = qty) with optional delivery rows. */
  const withCharge = async (s: Seeded, rowBy?: "office" | "driver") => {
    const charge = await h.prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.order.id,
        productId: null,
        name: "Delivery",
        status: "DELIVERED",
        qty: 1,
        deliveredQty: 1,
        invoicedQty: 1,
        unitPrice: 15,
        subtotal: 15,
      } as any,
    });
    await h.prisma.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        orderItemId: charge.id,
        description: "Delivery",
        qty: 1,
        unitPrice: 15,
        subtotal: 15,
      } as any,
    });
    await h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { total: 65 } });
    const driver =
      rowBy === "driver"
        ? await h.prisma.driver.create({ data: { tenantId: s.tenantId, userId: s.principal.sub } })
        : null;
    if (rowBy)
      await h.prisma.deliveryMutation.create({
        data: {
          tenantId: s.tenantId,
          orderId: s.order.id,
          orderItemId: charge.id,
          driverId: driver?.id ?? null,
          type: "DELIVERED",
          quantityDelivered: 1,
        },
      });
    return charge.id;
  };
  const chargeDelivered = async (id: string) =>
    Number((await h.prisma.orderItem.findUniqueOrThrow({ where: { id } })).deliveredQty);
  const reopen = (s: Seeded) =>
    h.tenantCtx.run(s.tenantId, () => h.orders.reopenOrder(s.order.id, s.principal));
  const setStatus = (s: Seeded, status: string) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.orders.changeStatus(s.order.id, { status } as any, s.principal),
    );
  const cancelOutcome = (s: Seeded) =>
    setStatus(s, "CANCELLED").then(
      () => "CANCELLED",
      (e: Error) => e.message,
    );
  const answer = (s: Seeded, a: "KEPT" | "CAME_BACK") => ({
    shippedLines: [{ orderItemId: s.lineA.id, answer: a }],
  });

  for (const rowBy of [undefined, "office"] as const)
    it(`W-2711 came back, charge ${rowBy ? "with an office delivery row" : "with no delivery row"}: reopen then cancel succeeds`, async () => {
      const s = await seed();
      const charge = await withCharge(s, rowBy);
      await run(s, answer(s, "CAME_BACK"));
      expect(await chargeDelivered(charge)).toBe(0);
      await reopen(s);
      expect(await cancelOutcome(s)).toBe("CANCELLED");
      expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
      expect((await newRows(s)).map((r) => r.q)).toEqual([10, -10, 10]); // void, reopen, cancel
      expect(await onHand(s.pA.id)).toBe(100);
      expect(await voidedRows(s)).toHaveLength(1);
      expect(await h.prisma.invoice.count({ where: { orderId: s.order.id } })).toBe(1);
      expect(await h.prisma.invoicePayment.count({ where: { tenantId: s.tenantId } })).toBe(0);
    }, 120_000);

  it("W-2711 goods kept: the charge reads 0, cancel is refused for the 10 kept units only", async () => {
    const s = await seed();
    const charge = await withCharge(s);
    await run(s, answer(s, "KEPT"));
    expect(await chargeDelivered(charge)).toBe(0);
    await reopen(s);
    expect(await cancelOutcome(s)).toContain("(10 unit(s) already delivered)");
    expect(await onHand(s.pA.id)).toBe(90);
  }, 120_000);

  it("W-2711 a charge a driver recorded keeps its figure (column and rows agree), so cancel is refused", async () => {
    const s = await seed();
    const charge = await withCharge(s, "driver");
    await run(s, answer(s, "CAME_BACK"));
    expect(await chargeDelivered(charge)).toBe(1);
    await reopen(s);
    expect(await cancelOutcome(s)).toContain("(1 unit(s) already delivered)");
  }, 120_000);

  for (const rowBy of [undefined, "office"] as const)
    it(`W-2711 reopened and delivered again, the charge (${rowBy ?? "no"} row) is billed once`, async () => {
      const s = await seed();
      const charge = await withCharge(s, rowBy);
      await run(s, answer(s, "CAME_BACK"));
      await reopen(s);
      await setStatus(s, "CONFIRMED");
      await setStatus(s, "DELIVERED");
      const billed = await h.prisma.invoiceItem.findMany({
        where: { orderItemId: charge, invoice: { status: { not: "VOID" } } },
      });
      expect(billed.map((b) => Number(b.qty))).toEqual([1]);
      expect(await chargeDelivered(charge)).toBe(1);
      // the same lines sold new: the same money, the same stock taken
      const [again, ...extra] = await h.prisma.invoice.findMany({
        where: { orderId: s.order.id, status: { not: "VOID" } },
      });
      const afterReopened = await onHand(s.pA.id);
      const fresh: any = await h.tenantCtx.run(s.tenantId, () =>
        h.orders.createSale(
          {
            customerId: s.customerId,
            items: [
              { productId: s.pA.id, qty: 10 },
              { name: "Delivery", unitPrice: 15, qty: 1 },
            ],
            deliveredNow: true,
          },
          s.principal,
        ),
      );
      const sold = await h.prisma.invoice.findUniqueOrThrow({ where: { id: fresh.id } });
      expect(extra).toEqual([]);
      expect([Number(again.total), Number(sold.total)]).toEqual([65, 65]);
      expect([100 - afterReopened, afterReopened - (await onHand(s.pA.id))]).toEqual([10, 10]);
    }, 120_000);

  describe("W-2697 the void's own record on its order.cancelled row", () => {
    const rows = (s: Seeded) =>
      h.prisma.auditLog.findMany({
        where: { tenantId: s.tenantId, entityId: s.order.id, action: "order.cancelled" },
      });
    const record = async (s: Seeded) => {
      const all = await rows(s);
      expect(all).toHaveLength(1);
      return (all[0].meta as any).voidSale;
    };
    const figures = (lines: any[]) =>
      lines.map(({ id, deliveredQty, qty }) => ({ id, deliveredQty, qty }));
    const back = (s: Seeded) => [{ orderItemId: s.lineA.id, answer: "CAME_BACK" }];
    const takingBack = async (s: Seeded, shippedLines: unknown) => ({
      takeBack: true,
      expectedUpdatedAt: (
        await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } })
      ).updatedAt.toISOString(),
      shippedLines,
    });

    const all = async (s: Seeded) =>
      (
        await h.prisma.auditLog.findMany({
          where: { tenantId: s.tenantId, entityId: s.order.id, action: "order.cancelled" },
          orderBy: { createdAt: "asc" },
        })
      ).map((r) => (r.meta as any).voidSale);
    const credits = async (s: Seeded) =>
      h.prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });

    it("cut first: the payment names the credit this void made, not the older one of the same payment", async () => {
      const s = await seed({ paid: 50 });
      const row = await h.prisma.invoicePayment.findFirstOrThrow({
        where: { invoiceId: s.invoice.id },
      });
      await h.prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { total: 40, subtotal: 40, status: "PAID" },
      });
      await h.tenantCtx.run(s.tenantId, () =>
        h.prisma.tenantTransaction((tx: any) =>
          moveInvoiceExcessToCreditInTx(
            tx,
            { user: s.principal, tenantId: s.tenantId, timeZone: null },
            { invoiceId: s.invoice.id, rowId: row.id, excess: 10, body: {} },
          ),
        ),
      );
      await run(s, await takingBack(s, back(s)));
      const made = (await record(s)).payments[0];
      expect(made.amount).toBe(40);
      expect(Number((await credits(s)).find((c) => c.id === made.creditId)!.amount)).toBe(40);
    });

    it("void, put back, void again, twice: a payment already at 0.00 names no credit; choices and office records are kept", async () => {
      const s = await seed({ paid: 50 });
      const first = await h.prisma.deliveryMutation.findFirstOrThrow({
        where: { orderId: s.order.id },
      });
      await h.prisma.deliveryMutation.update({
        where: { id: first.id },
        data: { quantityDelivered: 4 },
      });
      const { id: _id, createdAt: _at, ...rest } = first as any;
      await h.prisma.deliveryMutation.create({ data: { ...rest, quantityDelivered: 6 } });
      const memo = await h.prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          creditNoteNumber: `CM-${s.order.id}`,
          amount: 5,
          status: "ISSUED",
        } as any,
      });
      await h.prisma.orderCreditNote.create({
        data: { tenantId: s.tenantId, orderId: s.order.id, creditNoteId: memo.id, amount: 5 },
      });
      await run(s, await takingBack(s, back(s)));
      const [one] = await all(s);
      expect(one.orderCredits).toEqual([{ creditNoteId: memo.id, amount: 5 }]);
      expect(one.officeRows.map((r: any) => r.quantity).sort()).toEqual([4, 6]);
      const made = one.payments[0].creditId;
      expect(made).toBeDefined();

      // by hand: reopened and unvoided, then the credit goes back onto the invoice
      for (let round = 0; round < 2; round++) {
        await h.tenantCtx.run(s.tenantId, () => h.orders.reopenOrder(s.order.id, s.principal));
        await h.tenantCtx.run(s.tenantId, () =>
          h.invoicesService.unvoidInvoice(s.invoice.id, s.principal),
        );
        await h.prisma.advancePayment.update({ where: { id: made }, data: { balance: 0 } });
        await h.prisma.invoicePayment.create({
          data: {
            tenantId: s.tenantId,
            invoiceId: s.invoice.id,
            amount: "50.00",
            method: "ADVANCE",
            status: "PAID",
            advancePaymentId: made,
          } as any,
        });
        await h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "PAID" } });
        await h.prisma.order.update({ where: { id: s.order.id }, data: { status: "DELIVERED" } });
        await h.prisma.orderItem.update({ where: { id: s.lineA.id }, data: { deliveredQty: 10 } });
        await run(s, await takingBack(s, back(s)));
      }
      const last = (await all(s)).at(-1);
      expect(last.payments.map((p: any) => [p.method, p.amount, p.creditId]).sort()).toEqual([
        ["ADVANCE", 50, undefined],
        ["CASH", 0, undefined],
      ]);
      expect(await credits(s)).toHaveLength(1);
    });

    it("two payments of 40.00 get two different credits", async () => {
      const s = await seed({ pays: [{ amount: 40 }, { amount: 40 }] });
      await h.prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { total: 80, subtotal: 80, status: "PAID" },
      });
      await run(s, await takingBack(s, back(s)));
      const { payments } = await record(s);
      expect(new Set(payments.map((p: any) => p.creditId)).size).toBe(2);
      for (const p of payments)
        expect((await credits(s)).find((c) => c.id === p.creditId)!.sourcePaymentId).toBe(p.id);
    });

    it("two cash payments: the invoice as it was before the take-back, each payment with its credit", async () => {
      const s = await seed({ pays: [{ amount: 30 }, { amount: 20 }] });
      const sentAt = new Date("2026-01-02T03:04:05.000Z");
      const paidAt = new Date("2026-01-03T03:04:05.000Z");
      await h.prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { status: "PAID", sentAt, paidAt },
      });
      await run(s, await takingBack(s, back(s)));
      const r = await record(s);
      expect(r.invoice).toEqual({
        id: s.invoice.id,
        status: "PAID",
        sentAt: sentAt.toISOString(),
        paidAt: paidAt.toISOString(),
      });
      expect(figures(r.lines)).toEqual([{ id: s.lineA.id, deliveredQty: 10, qty: 10 }]);
      const credits = await h.prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });
      expect(r.payments).toHaveLength(2);
      for (const p of r.payments) {
        expect(p).toMatchObject({ method: "CASH", status: "PAID" });
        expect(p.creditId).toBe(credits.find((c) => c.sourcePaymentId === p.id)!.id);
        expect(Number(credits.find((c) => c.id === p.creditId)!.amount)).toBe(p.amount);
      }
      // what master does, unchanged
      expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
      expect(await onHand(s.pA.id)).toBe(100);
    });

    it("a customer credit already on the invoice is named with its amount, and goes back as before", async () => {
      const s = await seed({ pays: [{ amount: 10 }] });
      const advance = await h.prisma.advancePayment.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          amount: 15,
          balance: 0,
          method: "CASH",
        } as any,
      });
      await h.prisma.invoicePayment.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.invoice.id,
          amount: "15.00",
          method: "ADVANCE",
          status: "PAID",
          advancePaymentId: advance.id,
        } as any,
      });
      await run(s, await takingBack(s, back(s)));
      const r = await record(s);
      expect(r.payments.map((p: any) => [p.method, p.amount, p.advancePaymentId]).sort()).toEqual([
        ["ADVANCE", 15, advance.id],
        ["CASH", 10, null],
      ]);
      const after = await h.prisma.advancePayment.findUniqueOrThrow({ where: { id: advance.id } });
      expect(Number(after.balance)).toBe(15);
    });

    it("the order's total and what each line was sold as, as before the void", async () => {
      const s = await seed({});
      const before = await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
      await run(s, { shippedLines: back(s) });
      const r = await record(s);
      const sold = {
        unitPrice: 5,
        productId: s.pA.id,
        unitLabel: null,
        unitsPerBox: null,
        boxes: null,
      };
      expect([r.total, r.lines]).toEqual([Number(before.total), [expect.objectContaining(sold)]]);
      expect(r.total).toBeGreaterThan(0);
    });

    it("goods kept, after an earlier cut: the delivered figure is the one before the void (10 of a line of 8)", async () => {
      const s = await seed({ cutTo: 8 });
      await run(s, { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] });
      expect(figures((await record(s)).lines)).toEqual([
        { id: s.lineA.id, deliveredQty: 10, qty: 8 },
      ]);
    });

    it("two invoices on the order, B's voided earlier: every line's delivered figure", async () => {
      const s = await seed({ siblings: true });
      await h.prisma.invoice.updateMany({
        where: { tenantId: s.tenantId, id: { not: s.invoice.id } },
        data: { status: "VOID" },
      });
      await run(s, {
        shippedLines: [...back(s), { orderItemId: s.lineB.id, answer: "CAME_BACK" }],
      });
      const r = await record(s);
      expect(figures(r.lines).sort((a: any, b: any) => a.deliveredQty - b.deliveredQty)).toEqual([
        { id: s.lineB.id, deliveredQty: 5, qty: 5 },
        { id: s.lineA.id, deliveredQty: 10, qty: 10 },
      ]);
    });

    it("a till sale writes it too", async () => {
      const s = await seed();
      await h.prisma.order.update({ where: { id: s.order.id }, data: { counterSale: true } });
      await run(s, { shippedLines: back(s) });
      expect((await record(s)).invoice.id).toBe(s.invoice.id);
    });

    it("a void that fails after its first write leaves no record; a plain office cancel writes none", async () => {
      const s = await seed({ paid: 50 });
      await expect(run(s, { shippedLines: back(s) })).rejects.toThrow();
      expect(await rows(s)).toHaveLength(0);
      const c = await seed({ shipped: false });
      await h.tenantCtx.run(c.tenantId, () =>
        h.orders.changeStatus(c.order.id, { status: "CANCELLED" } as any, c.principal),
      );
      expect((await rows(c))[0].meta).toEqual({ fromStatus: "CONFIRMED" });
    });
  });

  describe("W-3319 the goods a voided delivered sale leaves out of stock", () => {
    const as = <T>(s: Seeded, fn: () => Promise<T>): Promise<T> => h.tenantCtx.run(s.tenantId, fn);
    const plainVoid = (s: Seeded, id = s.invoice.id) =>
      as(s, () => h.invoicesService.voidInvoice(id, s.principal as any, { reason: "typed wrong" }));
    /** What the invoice page reads. */
    const field = async (s: Seeded, id = s.invoice.id) =>
      ((await as(s, () => h.invoicesService.findOne(id, s.principal))) as any).goodsStillOut ??
      null;
    /** The body of a press right after its question was read: it carries the `seen` of that read. */
    const back = async (s: Seeded, ...lines: Array<{ id: string }>) => ({
      reason: "Goods put back in stock after the invoice was voided",
      shippedLines: lines.map((l) => ({ orderItemId: l.id, answer: "CAME_BACK" })),
      seen: (await field(s))?.seen,
    });
    const putBack = async (s: Seeded, key: string = randomUUID()) =>
      run(s, await back(s, s.lineA), key);
    const NOT_A_SALE = { status: 409, code: "INVOICE_VOID_SALE_NOT_A_SALE" };
    /** No sign, the route refuses, and the shelf stays where it was. */
    const nothingOffered = async (s: Seeded, shelf: number) => {
      const offered = await field(s);
      const refused = await refusal(putBack(s));
      expect({ offered, refused, shelf: await onHand(s.pA.id) }).toEqual({
        offered: null,
        refused: NOT_A_SALE,
        shelf,
      });
    };
    /** A manual count or correction of a good, as its ADJUSTMENT row and the shelf keep it. */
    const correct = async (s: Seeded, quantity: number, createdAt?: Date, id = s.pA.id) => {
      await h.prisma.stockMovement.create({
        data: {
          tenantId: s.tenantId,
          productId: id,
          type: "ADJUSTMENT",
          quantity,
          ...(createdAt && { createdAt }),
        },
      });
      await h.prisma.product.update({
        where: { id },
        data: { currentStock: { increment: quantity } },
      });
    };
    const inventory = () =>
      new InventoryService(h.prisma, {
        fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }),
      } as any);
    /** Quick restock, through the service its page calls. */
    const restock = (s: Seeded, quantity: number, productId = s.pA.id) =>
      as(s, () =>
        inventory().recordPurchase({ productId, quantity, unitCost: 2 } as any, s.principal.sub),
      );
    /** The sale typed again: a new delivered order of `qty` x A, its stock taken. */
    const typeAgain = (s: Seeded, qty: number) =>
      as(s, () =>
        h.orders.createSale(
          {
            customerId: s.customerId,
            items: [{ productId: s.pA.id, qty }],
            deliveredNow: true,
          },
          s.principal,
        ),
      );
    const voided = async (opts: Parameters<typeof seed>[0] = {}) => {
      const s = await seed({ on: false, ...opts });
      await plainVoid(s);
      return s;
    };
    /** The press of an open question: the figures it was opened on. */
    const press = (s: Seeded, question: any, key: string = randomUUID()) =>
      run(
        s,
        {
          shippedLines: question.lines.map((l: any) => ({
            orderItemId: l.orderItemId,
            answer: "CAME_BACK",
          })),
          seen: question.seen,
        },
        key,
      );
    const supplierOf = (s: Seeded) =>
      h.prisma.supplier.create({ data: { tenantId: s.tenantId, name: "Acme Supply" } });
    /** A purchase order for A, received in full through its real service. */
    const receiveOrder = async (s: Seeded, qty: number) => {
      const { tenantId } = s;
      const po = await h.prisma.purchaseOrder.create({
        data: {
          tenantId,
          poNumber: `PO-W3319-${randomUUID().slice(0, 8)}`,
          supplierId: (await supplierOf(s)).id,
          status: "SENT",
          totalAmount: qty * 2,
          items: {
            create: [
              { tenantId, productId: s.pA.id, qtyOrdered: qty, unitCost: 2, totalCost: qty * 2 },
            ],
          },
        },
        include: { items: true },
      });
      const items = [{ itemId: po.items[0].id, qtyReceived: qty }];
      await as(s, () => inventory().receivePurchaseOrder(po.id, { items }, s.principal.sub));
    };
    /** A supplier bill for A, received through the real VendorBillsService in this sale's tenant. */
    const receiveBill = async (s: Seeded, qty: number) => {
      const rig = await setupBillUnitRig(async () => s.pA);
      const w = {
        tenantId: s.tenantId,
        userId: s.principal.sub,
        supplierId: (await supplierOf(s)).id,
        productId: s.pA.id,
      };
      try {
        const today = new Date().toISOString().slice(0, 10);
        const bill = await rig.createBill(w, [rig.line(w, { qty, unitCost: 2 })], today);
        await rig.receive(w, bill.id);
      } finally {
        await rig.cleanup();
      }
    };
    const byDriver = async (s: Seeded) => {
      const driver = await h.prisma.driver.create({
        data: { tenantId: s.tenantId, userId: s.principal.sub },
      });
      await h.prisma.deliveryMutation.updateMany({
        where: { orderId: s.order.id },
        data: { driverId: driver.id },
      });
    };

    it("G-1 the void moves nothing and the page names 10 of A", async () => {
      const s = await voided();
      expect(await onHand(s.pA.id)).toBe(90);
      expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "DELIVERED" });
      expect(await field(s)).toMatchObject({
        orderId: s.order.id,
        driver: false,
        added: [],
        lines: [{ orderItemId: s.lineA.id, name: s.pA.name, qty: 10, boxes: null, pieces: null }],
      });
    }, 90_000);

    it("G-2 put back: shelf 100, order CANCELLED, one row of +10, no sign left", async () => {
      const s = await voided();
      expect((await field(s)).stock).toEqual([{ name: s.pA.name, from: 90, to: 100 }]);
      await putBack(s);
      expect(await onHand(s.pA.id)).toBe(100);
      expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
      expect(await newRows(s)).toEqual([{ p: s.pA.id, type: "SALE", q: 10 }]);
      expect(await field(s)).toBeNull();
      expect(await voidedRows(s)).toHaveLength(1);
    }, 90_000);

    it("G-3 put back, then the sale typed again as 9: 91", async () => {
      const s = await voided();
      const refused = await refusal(putBack(s));
      await typeAgain(s, 9);
      expect(await onHand(s.pA.id)).toBe(91); // wrong value on master: 81
      expect(refused).toBe("NO_REFUSAL");
    }, 90_000);

    it("G-4 typed again as 9 first (81), then put back: 91", async () => {
      const s = await voided();
      await typeAgain(s, 9);
      expect(await onHand(s.pA.id)).toBe(81);
      const refused = await refusal(putBack(s));
      expect(await onHand(s.pA.id)).toBe(91); // wrong value on master: 81
      expect(refused).toBe("NO_REFUSAL");
    }, 90_000);

    it("G-5 the old order billed again: no sign, 409, 90; billed after a put back: no new invoice, 100", async () => {
      const bill = (s: Seeded) =>
        as(s, () => h.invoicesService.createInvoiceFromOrder(s.order.id)).catch(() => undefined);
      const live = (s: Seeded) =>
        h.prisma.invoice.count({ where: { orderId: s.order.id, status: { not: "VOID" } } });
      const s = await voided();
      await bill(s);
      expect(await live(s)).toBe(1);
      await nothingOffered(s, 90);
      const t = await voided();
      await putBack(t);
      await bill(t);
      expect([await live(t), await onHand(t.pA.id)]).toEqual([0, 100]);
    }, 120_000);

    it("G-6 the same key twice, two keys in turn, two at once: one +10 row, 100", async () => {
      const once = async (s: Seeded) => {
        expect(await newRows(s)).toEqual([{ p: s.pA.id, type: "SALE", q: 10 }]);
        expect(await onHand(s.pA.id)).toBe(100);
      };
      const same = await voided();
      const key = randomUUID();
      await putBack(same, key);
      await putBack(same, key);
      await once(same);
      const turn = await voided();
      await putBack(turn);
      expect(await refusal(putBack(turn))).toEqual(NOT_A_SALE);
      await once(turn);
      const race = await voided();
      const settled = await Promise.allSettled([putBack(race), putBack(race)]);
      expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      await once(race);
    }, 180_000);

    it("G-7 two invoices: the sign comes after the last void, names both goods, and both go back", async () => {
      const s = await voided({ siblings: true });
      await nothingOffered(s, 90);
      const other = await h.prisma.invoice.findFirstOrThrow({
        where: { orderId: s.order.id, status: { not: "VOID" } },
      });
      await plainVoid(s, other.id);
      const goods = await field(s);
      expect(goods.lines.map((l: any) => l.qty).sort()).toEqual([10, 5]);
      expect(await field(s, other.id)).toEqual(goods);
      expect(goods.stock).toHaveLength(2);
      expect(goods.stock).toEqual(
        expect.arrayContaining([
          { name: s.pA.name, from: 90, to: 100 },
          { name: s.pB.name, from: 95, to: 100 },
        ]),
      );
      await run(s, await back(s, s.lineA, s.lineB), randomUUID());
      expect([await onHand(s.pA.id), await onHand(s.pB.id)]).toEqual([100, 100]);
    }, 120_000);

    it("G-8 goods already received on a return: nothing offered, shelf 92", async () => {
      const s = await seed({ on: false });
      await realReturn(s, false);
      await plainVoid(s);
      await nothingOffered(s, 92);
    }, 120_000);

    it("G-9 a driver's delivery: the sign says so, put back is LINE_ALREADY_DELIVERED, 90", async () => {
      const s = await seed({ on: false });
      await byDriver(s);
      await plainVoid(s);
      expect(await field(s)).toMatchObject({ driver: true, lines: [{ qty: 10 }] });
      expect(await refusal(putBack(s))).toEqual({ status: 409, code: "LINE_ALREADY_DELIVERED" });
      expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "DELIVERED" });
      expect(await onHand(s.pA.id)).toBe(90);
    }, 90_000);

    it("G-10 the count corrected by hand since the void: nothing offered, 100 and never 110", async () => {
      const s = await voided();
      await correct(s, 10);
      await nothingOffered(s, 100);
    }, 90_000);

    it("G-10b a count of +1 before the void: offered, says 1 was added, put back gives 101", async () => {
      const s = await seed({ on: false });
      await correct(s, 1);
      await plainVoid(s);
      expect(await field(s)).toMatchObject({
        lines: [{ qty: 10 }],
        added: [{ name: s.pA.name, pieces: 1 }],
        stock: [{ from: 91, to: 101 }],
      });
      await putBack(s);
      expect(await onHand(s.pA.id)).toBe(101);
    }, 90_000);

    it("G-19 void, count to 100, unvoid, void: nothing offered, 100", async () => {
      const s = await voided();
      await correct(s, 10);
      await as(s, () => h.invoicesService.unvoidInvoice(s.invoice.id, s.principal));
      await plainVoid(s);
      await nothingOffered(s, 100); // the sign and 110 when only the newest void is read
    }, 90_000);

    it("G-20 void, count to 100, the order billed again, that invoice voided: nothing offered, 100", async () => {
      const s = await voided();
      await correct(s, 10);
      await as(s, () => h.invoicesService.createInvoiceFromOrder(s.order.id));
      const again = await h.prisma.invoice.findFirstOrThrow({
        where: { orderId: s.order.id, status: { not: "VOID" } },
      });
      await plainVoid(s, again.id);
      await nothingOffered(s, 100);
      expect(await field(s, again.id)).toBeNull();
    }, 90_000);

    it("G-21 two invoices, A put right between the two voids: nothing offered, A 100 and B 95", async () => {
      const s = await voided({ siblings: true });
      await correct(s, 10);
      const other = await h.prisma.invoice.findFirstOrThrow({
        where: { orderId: s.order.id, status: { not: "VOID" } },
      });
      await plainVoid(s, other.id);
      const offered = await field(s);
      const refused = await refusal(run(s, await back(s, s.lineA, s.lineB), randomUUID()));
      expect({ offered, refused, shelf: [await onHand(s.pA.id), await onHand(s.pB.id)] }).toEqual({
        offered: null,
        refused: NOT_A_SALE,
        shelf: [100, 95],
      });
    }, 90_000);

    it("G-22 a count of +10 before the void: offered, and it says 10 were added", async () => {
      const s = await seed({ on: false });
      await correct(s, 10);
      await plainVoid(s);
      expect(await field(s)).toMatchObject({
        lines: [{ qty: 10 }],
        added: [{ name: s.pA.name, pieces: 10 }],
      });
    }, 90_000);

    it("G-23 a loss of 10 doesn't hide a count of 10; a count from before the sale is not named", async () => {
      const s = await seed({ on: false });
      await correct(s, -10);
      await correct(s, 10);
      await plainVoid(s);
      expect((await field(s)).added).toEqual([{ name: s.pA.name, pieces: 10 }]);
      const t = await seed({ on: false });
      await correct(t, 10, new Date(Date.now() - 86_400_000));
      await plainVoid(t);
      expect((await field(t)).added).toEqual([]);
    }, 120_000);

    it("G-24 Quick restock of 10 before the void: named, stock 100 to 110", async () => {
      const s = await seed({ on: false });
      await restock(s, 10);
      await plainVoid(s);
      expect(await field(s)).toMatchObject({
        added: [{ name: s.pA.name, pieces: 10 }],
        stock: [{ name: s.pA.name, from: 100, to: 110 }],
      });
    }, 90_000);

    it("G-25 Quick restock of 10 after the void: still offered and named; a press gives the 110 it said", async () => {
      const s = await voided();
      await restock(s, 10);
      expect(await field(s)).toMatchObject({
        added: [{ name: s.pA.name, pieces: 10 }],
        stock: [{ name: s.pA.name, from: 100, to: 110 }],
      });
      await putBack(s);
      expect(await onHand(s.pA.id)).toBe(110);
    }, 90_000);

    it("G-26 a purchase order of 5 before the void and a supplier bill of 20 after it: 25 came in, 115 to 125", async () => {
      const s = await seed({ on: false });
      await receiveOrder(s, 5);
      await plainVoid(s);
      await receiveBill(s, 20);
      expect(await onHand(s.pA.id)).toBe(115);
      expect(await field(s)).toMatchObject({
        added: [],
        stock: [{ name: s.pA.name, from: 115, to: 125, cameIn: 25 }],
      });
    }, 120_000);

    it("G-31 a restock of 10 while the question is open: the press is refused, 100, and the next question names it", async () => {
      const s = await voided();
      const question = await field(s);
      await restock(s, 10);
      expect(await refusal(press(s, question))).toEqual(NOT_A_SALE);
      expect(await onHand(s.pA.id)).toBe(100); // 110 without the compare
      expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "DELIVERED" });
      expect(await field(s)).toMatchObject({
        added: [{ name: s.pA.name, pieces: 10 }],
        stock: [{ from: 100, to: 110 }],
      });
    }, 90_000);

    it("G-32 a supplier bill of 10 while the question is open: refused, 100, and the next question names it", async () => {
      const s = await voided();
      const question = await field(s);
      await receiveBill(s, 10);
      expect(await refusal(press(s, question))).toEqual(NOT_A_SALE);
      expect(await onHand(s.pA.id)).toBe(100);
      expect(await field(s)).toMatchObject({
        added: [],
        stock: [{ from: 100, to: 110, cameIn: 10 }],
      });
    }, 120_000);

    it.each([
      ["bill", "before"],
      ["bill", "after"],
      ["purchase order", "before"],
      ["purchase order", "after"],
    ])(
      "G-33 a %s of 10 %s the void: the question names the 10",
      async (how, when) => {
        const s = await seed({ on: false });
        const receive = how === "bill" ? receiveBill : receiveOrder;
        if (when === "before") await receive(s, 10);
        await plainVoid(s);
        if (when === "after") await receive(s, 10);
        expect(await field(s)).toMatchObject({
          added: [],
          stock: [{ from: 100, to: 110, cameIn: 10 }],
        });
      },
      120_000,
    );

    it("G-34 a credit memo of 10 on the customer's other sale: the question names the 10, 90 to 100", async () => {
      const s = await seed({ on: false });
      await typeAgain(s, 10);
      await plainVoid(s);
      const other = await h.prisma.order.findFirstOrThrow({
        where: { tenantId: s.tenantId, id: { not: s.order.id } },
      });
      const { inline } = await returnsServices();
      await as(s, () =>
        inline.capture(
          {
            customerId: s.customerId,
            orderId: other.id,
            items: [{ productId: s.pA.id, qty: 10, boxes: 0, pieces: 10 }],
            returnKey: `g34-${randomUUID()}`,
            resolution: "STORE_CREDIT",
            reason: "EXCESS_ORDER",
          } as any,
          s.principal,
          "credit-memo",
        ),
      );
      expect(await field(s)).toMatchObject({
        added: [],
        stock: [{ from: 90, to: 100, cameIn: 10 }],
      });
    }, 120_000);

    /** 2 packs of 12 sold (76 left); `own` = the line's own size, `size` = the product's size today. */
    const packs = async (size: number, own: number | null) => {
      const s = await seed({ on: false });
      const where = { tenantId: s.tenantId };
      await h.prisma.orderItem.update({
        where: { id: s.lineA.id },
        data: { qty: 2, unitsPerBox: own, deliveredQty: 2, invoicedQty: 2 },
      });
      await h.prisma.deliveryMutation.updateMany({ where, data: { quantityDelivered: 2 } });
      await h.prisma.invoiceItem.updateMany({ where, data: { qty: 2 } });
      await h.prisma.stockMovement.updateMany({ where, data: { quantity: -24 } });
      await h.prisma.product.update({
        where: { id: s.pA.id },
        data: { currentStock: 76, unitsPerBox: size },
      });
      await plainVoid(s);
      return s;
    };
    it("G-35 packs of 12, no size on the line, size now 24: nothing offered, 76", async () => {
      await nothingOffered(await packs(24, null), 76); // 124 without the check
    }, 90_000);

    it.each([
      [6, null, 88],
      [24, 12, 100],
    ])(
      "G-36 packs of 12, size now %s, the line's own size %s: a press gives the %s it said",
      async (size, own, right) => {
        const s = await packs(size, own);
        expect((await field(s)).stock).toMatchObject([{ from: 76, to: right }]);
        await putBack(s);
        expect(await onHand(s.pA.id)).toBe(right);
      },
      90_000,
    );

    it("G-37 a press on a void invoice without the question's `seen`: refused, 90", async () => {
      const s = await voided();
      expect(await refusal(press(s, { ...(await field(s)), seen: undefined }))).toEqual(NOT_A_SALE);
      expect(await onHand(s.pA.id)).toBe(90);
    }, 90_000);

    it("G-38 saved, a restock of 5, the same key again: the first answer, 105", async () => {
      const s = await voided();
      const question = await field(s);
      const key = randomUUID();
      await press(s, question, key);
      await restock(s, 5);
      expect(await refusal(press(s, question, key))).toBe("NO_REFUSAL");
      expect(await onHand(s.pA.id)).toBe(105);
    }, 90_000);

    it("G-39 a sale of 9 elsewhere while the question is open: saved, 91", async () => {
      const s = await voided();
      const question = await field(s);
      await typeAgain(s, 9);
      await press(s, question);
      expect(await onHand(s.pA.id)).toBe(91);
    }, 90_000);

    describe.each([false, true])("W-3346 the order set back from Delivered, switch %s", (on) => {
      const toStatus = (s: Seeded, status: string) =>
        as(s, () =>
          h.orders.changeStatus(s.order.id, { status, reason: "wrong" } as any, s.principal),
        );
      /** 10 of 100 sold, set back to Confirmed, the invoice voided. */
      const setBack = async (before?: (s: Seeded) => Promise<unknown>) => {
        const s = await seed({ on });
        await before?.(s);
        await toStatus(s, "CONFIRMED");
        await plainVoid(s);
        return s;
      };

      it.each([
        ["CAME_BACK", 100],
        ["KEPT", 90],
      ])(
        "S-1 %s: a sign, then %s and the order cancelled",
        async (answer, shelf) => {
          const s = await setBack();
          const question = await field(s);
          expect(question).toMatchObject({ lines: [{ qty: 10 }], stock: [{ from: 90, to: 100 }] });
          const dto = { shippedLines: [{ orderItemId: s.lineA.id, answer }], seen: question.seen };
          await run(s, dto, randomUUID());
          expect(await onHand(s.pA.id)).toBe(shelf);
          expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
        },
        90_000,
      );

      it("S-2 in boxes of 5: 100", async () => {
        const s = await setBack((x) =>
          h.prisma.orderItem.update({
            where: { id: x.lineA.id },
            data: { unitLabel: "Case", unitsPerBox: 5, boxes: 2, pieces: 0 },
          }),
        );
        await putBack(s);
        expect(await onHand(s.pA.id)).toBe(100);
      }, 90_000);

      it("S-3 two people: 100 once, the second is refused; the same press again is answered", async () => {
        const s = await setBack();
        const question = await field(s);
        const key = randomUUID();
        await press(s, question, key);
        expect(await refusal(press(s, question))).toEqual(NOT_A_SALE);
        expect(await refusal(press(s, question, key))).toBe("NO_REFUSAL");
        expect(await onHand(s.pA.id)).toBe(100);
      }, 90_000);

      it("S-4 put back, then reopened: 90", async () => {
        const s = await setBack();
        await putBack(s);
        await reopen(s);
        expect(await onHand(s.pA.id)).toBe(90);
      }, 90_000);

      it("S-5 delivered again while the question is open: refused, 90, one new draft", async () => {
        const s = await setBack();
        const question = await field(s);
        await toStatus(s, "DELIVERED");
        expect(await refusal(press(s, question))).toEqual(NOT_A_SALE);
        expect(await onHand(s.pA.id)).toBe(90);
        const invoices = await h.prisma.invoice.findMany({ where: { orderId: s.order.id } });
        expect(invoices.map((i) => i.status).sort()).toEqual(["DRAFT", "VOID"]);
      }, 90_000);

      it("S-6 a count of 95 between the void and the press: refused, 95, as on a delivered sale", async () => {
        const s = await setBack();
        const question = await field(s);
        await correct(s, 5);
        expect(await refusal(press(s, question))).toEqual(NOT_A_SALE);
        await nothingOffered(s, 95);
        const delivered = await seed({ on });
        await plainVoid(delivered);
        const its = await field(delivered);
        await correct(delivered, 5);
        expect(await refusal(press(delivered, its))).toEqual(NOT_A_SALE);
        await nothingOffered(delivered, 95);
      }, 120_000);

      it("S-8 billed at shipment and with the carrier: every press is refused, so no sign, 90", async () => {
        const config = (h.orders as any).featureConfig;
        const real = config.getEffectiveMode;
        const mode = jest
          .spyOn(config, "getEffectiveMode")
          .mockImplementation(async (t, key) =>
            key === FULFILMENT_MODEL_KEY ? "ship" : real(t, key),
          );
        try {
          const s = await setBack((o) =>
            h.prisma.order.update({
              where: { id: o.order.id },
              data: { fulfillPath: "SHIP", shippedAt: new Date() },
            }),
          );
          expect(await refusal(putBack(s))).toEqual({
            status: 409,
            code: "ORDER_WITH_CARRIER_NO_CANCEL",
          });
          expect({ sign: await field(s), shelf: await onHand(s.pA.id) }).toEqual({
            sign: null,
            shelf: 90,
          });
        } finally {
          mode.mockRestore();
        }
      }, 90_000);

      it("S-7 goods still to deliver, or the invoice still live: no sign", async () => {
        const s = await setBack();
        await h.prisma.orderItem.create({
          data: {
            tenantId: s.tenantId,
            orderId: s.order.id,
            productId: s.pB.id,
            status: "CONFIRMED",
            qty: 3,
            unitPrice: 4,
            subtotal: 12,
          },
        });
        expect(await field(s)).toBeNull();
        const short = await setBack(); // 8 of 10 delivered, all 10 booked out
        await h.prisma.orderItem.update({
          where: { id: short.lineA.id },
          data: { deliveredQty: 8 },
        });
        await h.prisma.deliveryMutation.updateMany({
          where: { orderItemId: short.lineA.id },
          data: { quantityDelivered: 8 },
        });
        expect(await field(short)).toBeNull();
        const live = await seed({ on });
        await toStatus(live, "CONFIRMED");
        expect(await field(live)).toBeNull();
      }, 90_000);
    });

    /** A delivered 10, B's 5 refused at the door and still booked out: the cancel books B back too. */
    const refusedB = async () => {
      const s = await seed({ on: false, withB: true });
      await h.prisma.orderItem.update({ where: { id: s.lineB.id }, data: { deliveredQty: 0 } });
      await h.prisma.deliveryMutation.updateMany({
        where: { orderItemId: s.lineB.id },
        data: { quantityDelivered: 0 },
      });
      return s;
    };
    const shelves = async (s: Seeded) => [await onHand(s.pA.id), await onHand(s.pB.id)];
    it("G-40 the refused B restocked by 5 while the question is open: refused, 90 and 100, then named", async () => {
      const s = await refusedB();
      await plainVoid(s);
      const question = await field(s);
      await restock(s, 5, s.pB.id);
      expect(await refusal(press(s, question))).toEqual(NOT_A_SALE);
      expect(await shelves(s)).toEqual([90, 100]); // 100 and 105 without B in `seen`
      expect((await field(s)).added).toEqual([{ name: s.pB.name, pieces: 5 }]);
    }, 90_000);
    it("G-41 the refused B restocked by 5 before the question: named", async () => {
      const s = await refusedB();
      await plainVoid(s);
      await restock(s, 5, s.pB.id);
      expect((await field(s)).added).toEqual([{ name: s.pB.name, pieces: 5 }]);
    }, 90_000);
    it("G-42 the refused B counted in after the void: nothing offered, 90 and 100", async () => {
      const s = await refusedB();
      await plainVoid(s);
      await correct(s, 5, undefined, s.pB.id);
      await nothingOffered(s, 90);
      expect(await shelves(s)).toEqual([90, 100]);
    }, 90_000);
    it("G-43 the refused B back on a received return, then the void: nothing offered, 90 and 100", async () => {
      const s = await refusedB();
      await realReturn(s, false, s.pB.id, 5);
      await plainVoid(s);
      await nothingOffered(s, 90);
      expect(await shelves(s)).toEqual([90, 100]);
    }, 120_000);

    it("G-28 one product on two lines, 10 and 5: one entry, 85 to 100, and a press gives 100", async () => {
      const s = await seed({ on: false, siblings: true });
      await h.prisma.stockMovement.updateMany({
        where: { tenantId: s.tenantId, productId: s.pB.id },
        data: { productId: s.pA.id },
      });
      const line = await h.prisma.orderItem.update({
        where: { id: s.lineB.id },
        data: { productId: s.pA.id },
      });
      await h.prisma.deliveryMutation.updateMany({
        where: { orderItemId: line.id },
        data: { productId: s.pA.id },
      });
      await h.prisma.invoiceItem.updateMany({
        where: { orderItemId: line.id },
        data: { productId: s.pA.id },
      });
      await h.prisma.product.update({ where: { id: s.pA.id }, data: { currentStock: 85 } });
      for (const { id } of await h.prisma.invoice.findMany({ where: { orderId: s.order.id } }))
        await plainVoid(s, id);
      expect((await field(s)).stock).toEqual([{ name: s.pA.name, from: 85, to: 100 }]);
      await run(s, await back(s, s.lineA, s.lineB), randomUUID());
      expect(await onHand(s.pA.id)).toBe(100);
    }, 90_000);

    it.each([
      ["8 of 10 delivered", 0],
      ["the second good refused at the door", 1],
    ])(
      "G-29 %s: the press puts back what was booked, and the figures say so",
      async (_n, which) => {
        const s = await seed({ on: false, withB: true });
        const line = which ? s.lineB : s.lineA;
        const got = which ? 0 : 8;
        await h.prisma.orderItem.update({ where: { id: line.id }, data: { deliveredQty: got } });
        await h.prisma.deliveryMutation.updateMany({
          where: { orderItemId: line.id },
          data: { quantityDelivered: got },
        });
        await plainVoid(s);
        const { stock } = await field(s);
        await run(s, await back(s, ...(which ? [s.lineA] : [s.lineA, s.lineB])), randomUUID());
        expect([await onHand(s.pA.id), await onHand(s.pB.id)]).toEqual([100, 100]);
        expect(stock).toHaveLength(2);
        expect(stock).toEqual(
          expect.arrayContaining([
            { name: s.pA.name, from: 90, to: 100 },
            { name: s.pB.name, from: 95, to: 100 },
          ]),
        );
      },
      90_000,
    );

    it("G-30 2 packs of 12, stored as 2: the figures are in pieces, 76 to 100, and a press gives 100", async () => {
      const s = await seed({ on: false });
      const { tenantId } = s;
      await h.prisma.orderItem.update({
        where: { id: s.lineA.id },
        data: { qty: 2, unitsPerBox: 12, deliveredQty: 2, invoicedQty: 2 },
      });
      await h.prisma.deliveryMutation.updateMany({
        where: { tenantId },
        data: { quantityDelivered: 2 },
      });
      await h.prisma.invoiceItem.updateMany({ where: { tenantId }, data: { qty: 2 } });
      await h.prisma.stockMovement.updateMany({ where: { tenantId }, data: { quantity: -24 } });
      await h.prisma.product.update({ where: { id: s.pA.id }, data: { currentStock: 76 } });
      await plainVoid(s);
      expect((await field(s)).stock).toEqual([{ name: s.pA.name, from: 76, to: 100 }]);
      await putBack(s);
      expect(await onHand(s.pA.id)).toBe(100);
    }, 90_000);

    it("G-11 a sale that never took stock: nothing offered", async () => {
      const s = await voided();
      await h.prisma.stockMovement.deleteMany({ where: { tenantId: s.tenantId } });
      await nothingOffered(s, 90);
    }, 90_000);

    it("G-12 put back, Reopen order: 90 and PENDING; cancelled again: 100", async () => {
      const s = await voided();
      await putBack(s);
      await reopen(s);
      expect([await onHand(s.pA.id), (await stateOf(s)).order]).toEqual([90, "PENDING"]);
      expect(await field(s)).toBeNull();
      expect(await cancelOutcome(s)).toBe("CANCELLED");
      expect(await onHand(s.pA.id)).toBe(100);
    }, 90_000);

    it("G-13 voided before the switch was turned on: put back works, 100", async () => {
      const s = await voided();
      h.switchOn.add(s.tenantId);
      await putBack(s);
      expect(await onHand(s.pA.id)).toBe(100);
    }, 90_000);

    it("G-14 a regulated line: its ledger rows are the same before and after the put back", async () => {
      const s = await seed({ on: false });
      const cat = await h.prisma.trackedCategory.create({
        data: { tenantId: s.tenantId, name: "Acme regulated" } as any,
      });
      const item = await h.prisma.invoiceItem.findFirstOrThrow({
        where: { invoiceId: s.invoice.id },
      });
      await h.prisma.regulatedSalesLedger.create({
        data: {
          tenantId: s.tenantId,
          trackedCategoryId: cat.id,
          entryType: "SALE",
          qty: 10,
          netSales: 50,
          soldAt: new Date(),
          periodBucket: new Date().toISOString().slice(0, 7),
          invoiceId: s.invoice.id,
          invoiceItemId: item.id,
          orderId: s.order.id,
          orderItemId: s.lineA.id,
        } as any,
      });
      await plainVoid(s);
      const ledger = () =>
        h.prisma.regulatedSalesLedger.findMany({
          where: { tenantId: s.tenantId },
          orderBy: { id: "asc" },
        });
      const before = await ledger();
      expect(before.map((r) => Number(r.qty)).sort((a, b) => a - b)).toEqual([-10, 10]);
      await putBack(s);
      expect(await ledger()).toEqual(before);
      expect(await onHand(s.pA.id)).toBe(100);
    }, 90_000);

    it("G-15 the plain void of a paid or part-paid sale is refused as before, nothing moves", async () => {
      for (const paid of [50, 20]) {
        const s = await seed({ on: false, paid });
        expect(await refusal(plainVoid(s))).toMatchObject({ status: 400 });
        expect(await stateOf(s)).toEqual({ invoice: "PARTIAL", order: "DELIVERED" });
        expect(await onHand(s.pA.id)).toBe(90);
      }
    }, 90_000);

    it("G-16 no answers for a void invoice: 409 INVOICE_VOID_SALE_ANSWER_MISSING, 90", async () => {
      const s = await voided();
      expect(await refusal(run(s, { reason: "again", seen: 0 }, randomUUID()))).toEqual({
        status: 409,
        code: "INVOICE_VOID_SALE_ANSWER_MISSING",
      });
      expect(await onHand(s.pA.id)).toBe(90);
    }, 90_000);

    it("G-17 a line cut to 8 after 10 were delivered: the sign says 8, put back gives 98", async () => {
      const s = await voided({ cutTo: 8 });
      expect(await field(s)).toMatchObject({
        lines: [{ qty: 8 }],
        stock: [{ from: 90, to: 98 }],
      });
      await putBack(s);
      expect(await onHand(s.pA.id)).toBe(98);
    }, 90_000);

    it("G-18 a partly delivered order and a customer's own read: no field", async () => {
      const s = await voided();
      const { userId } = await h.prisma.customer.findUniqueOrThrow({ where: { id: s.customerId } });
      const own: any = await as(s, () =>
        h.invoicesService.findOne(s.invoice.id, {
          ...s.principal,
          sub: userId,
          role: "CUSTOMER",
        } as JwtPayload),
      );
      expect(own.id).toBe(s.invoice.id);
      expect(own).not.toHaveProperty("goodsStillOut");
      await h.prisma.order.update({
        where: { id: s.order.id },
        data: { status: "PARTIALLY_DELIVERED" },
      });
      expect(await field(s)).toBeNull();
    }, 90_000);

    it("a boxed line is split in its own unit: 10 pieces are 2 of 5", async () => {
      const s = await seed({ on: false });
      await h.prisma.orderItem.update({
        where: { id: s.lineA.id },
        data: { unitLabel: "Case", unitsPerBox: 5, boxes: 2, pieces: 0 },
      });
      await plainVoid(s);
      expect((await field(s)).lines).toMatchObject([
        { qty: 10, unitLabel: "Case", boxes: 2, pieces: 0 },
      ]);
      await putBack(s);
      expect(await onHand(s.pA.id)).toBe(100);
    }, 90_000);

    it("unvoided by someone else between the read and the lock: refused, the draft is not voided", async () => {
      const s = await voided();
      const read: any = await as(s, () => h.invoicesService.findOne(s.invoice.id, s.principal));
      await h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "DRAFT" } });
      const dto = { ...(await back(s, s.lineA)), seen: read.goodsStillOut.seen };
      jest.spyOn(h.invoicesService, "findOne").mockResolvedValueOnce(read);
      const out = await refusal(run(s, dto, randomUUID()));
      jest.restoreAllMocks();
      expect(out).toEqual(NOT_A_SALE);
      expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "DELIVERED" });
      expect(await onHand(s.pA.id)).toBe(90);
    }, 90_000);

    it("the take-back is not for a void invoice: 409, nothing written", async () => {
      const s = await voided();
      const dto = {
        ...(await back(s, s.lineA)),
        takeBack: true,
        expectedUpdatedAt: new Date().toISOString(),
      };
      expect(await refusal(run(s, dto, randomUUID()))).toEqual(NOT_A_SALE);
      expect(await onHand(s.pA.id)).toBe(90);
    }, 90_000);
  });
});
