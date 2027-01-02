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
import { ConflictException, Logger } from "@nestjs/common";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { describeDb } from "../../common/testing/db-spec";
import { OFFICE_MARKED_NOTE } from "../../orders/office-evidence-completion";
import * as lineStockRecord from "../../orders/line-stock-record";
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
import { ProductLabelsService } from "../../product-labels/product-labels.service";
import { SellingRestrictionsService } from "../../selling-restrictions/selling-restrictions.service";
import { InvoiceCustomerMove } from "../invoice-customer-move";
import { CustomersService } from "../../customers/customers.service";
import { PolicyService } from "../../policy/policy.service";
import { recordRefund } from "../../refunds/refund-writer";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { AuditService } from "../../audit/audit.service";
import { EntitlementsService } from "../../billing/entitlements.service";
import { RouteFlowGateway } from "../../gateways/routeflow.gateway";
import { NumberingService } from "../../import/numbering.service";
import { InventoryService } from "../../inventory/inventory.service";
import { moveInvoiceExcessToCreditInTx } from "../excess-to-credit";
import { createPaymentRowInTx, lowerPaymentAmountInTx, recorderOf } from "../payment-row-writer";
import { paymentAuditActor } from "../payment-audit";
import { createAdvanceInTx, debitAdvanceBalanceInTx } from "../../customers/advance-balance-write";
import { unvoidedNote } from "@routeflow/types";
import { InvoicesController } from "../invoices.controller";
import { InvoiceIssueSaleController } from "../../orders/invoice-issue-sale.controller";
import { PaymentAllocationService } from "../payment-allocation.service";
import { PickupCompleteService } from "../../orders/counter-sale/pickup-complete.service";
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
    await h.prisma.sellingRestriction.deleteMany(w);
    await h.prisma.customerAddress.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.creditNoteItem.deleteMany(w);
    await h.prisma.creditNote.deleteMany(w);
    await h.prisma.systemConfig.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.stockLot.deleteMany(w);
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
    const kept = jest.spyOn(lineStockRecord.goodsKept, "set");
    await run(s, {
      reason: "customer cancelled the deal",
      shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }],
    });
    expect(kept.mock.calls.flatMap(([, ids]) => [...ids])).toEqual([s.lineA.id]); // W-3345
    kept.mockRestore();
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
  const realReturn = async (s: Seeded, refund: boolean) => {
    const { returns } = await returnsServices();
    return h.tenantCtx.run(s.tenantId, async () => {
      const r: any = await returns.create(
        { orderId: s.order.id, reason: "EXCESS_ORDER", items: [{ productId: s.pA.id, qty: 2 }] },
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
    const field = async (s: Seeded): Promise<any> =>
      ((await as(s, () => h.invoicesService.findOne(s.invoice.id, s.principal))) as any)
        .goodsStillOut ?? null;
    /** null, or per product "A 10". */
    const sign = async (s: Seeded) =>
      (await field(s))?.products.map((p: any) => `${p.name[0]} ${p.pieces}`) ?? null;
    const inventory = () =>
      new InventoryService(h.prisma, {
        fireForProducts: jest.fn().mockResolvedValue({ notified: 0 }),
      } as any);
    const count = (s: Seeded, quantity: number, productId = s.pA.id) =>
      as(s, () =>
        inventory().countProduct(
          productId,
          { mode: "SET", parts: [{ quantity }], reason: "COUNT_CORRECTION" } as any,
          s.principal.sub,
        ),
      );
    const move = async (s: Seeded, id: string, ...statuses: string[]) => {
      for (const status of statuses)
        // eslint-disable-next-line no-await-in-loop -- one step after the other
        await as(s, () =>
          h.orders.changeStatus(id, { status, reason: "fixing the sale" } as any, s.principal),
        );
    };
    const voided = async (opts: Parameters<typeof seed>[0] = {}) => {
      const s = await seed({ on: false, ...opts });
      await plainVoid(s);
      return s;
    };
    it("C-1 the void moves nothing: 90, and the page names 10 of A", async () => {
      const s = await voided();
      expect(await onHand(s.pA.id)).toBe(90);
      const { orderNumber } = await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } });
      const { id, name, unit, unitsPerBox } = s.pA;
      expect(await field(s)).toEqual({
        orderId: s.order.id,
        orderNumber,
        products: [{ id, name, unit, unitsPerBox, pieces: 10 }],
        othersUnknown: false,
      });
    }, 90_000);

    it.each([
      [["CONFIRMED"]],
      [["CONFIRMED", "PENDING"]],
      [["CONFIRMED", "PENDING", "DRAFT"]],
      [["PARTIALLY_DELIVERED"]],
    ])(
      "C-4 set back through %s, voided before or after: nothing to say, as on master",
      async (steps) => {
        const s = await seed({ on: false });
        await move(s, s.order.id, ...steps);
        await plainVoid(s);
        expect([await field(s), await onHand(s.pA.id)]).toEqual([null, 90]);
        const late = await voided();
        await move(late, late.order.id, ...steps);
        expect([await field(late), await onHand(late.pA.id)]).toEqual([null, 90]);
      },
      90_000,
    );

    it("C-4b set back and voided, delivered again, its new invoice voided, then counted: 100", async () => {
      const s = await seed({ on: false });
      await move(s, s.order.id, "CONFIRMED");
      await plainVoid(s);
      await move(s, s.order.id, "DELIVERED");
      expect([await onHand(s.pA.id), await sign(s)]).toEqual([90, null]); // a live invoice again
      const fresh = await h.prisma.invoice.findFirstOrThrow({
        where: { orderId: s.order.id, status: { not: "VOID" } },
      });
      await plainVoid(s, fresh.id);
      expect(await field(s)).toMatchObject({
        products: [{ pieces: 10 }],
      });
      await count(s, 100);
      expect([await onHand(s.pA.id), await sign(s)]).toEqual([100, null]);
    }, 90_000);

    it("C-5 B refused at the door is still booked out: named too, until it is counted", async () => {
      const s = await seed({ on: false, withB: true });
      const id = s.lineB!.id;
      await h.prisma.orderItem.update({ where: { id }, data: { deliveredQty: 0 } });
      await h.prisma.deliveryMutation.updateMany({
        where: { orderItemId: id },
        data: { quantityDelivered: 0 },
      });
      await plainVoid(s);
      expect(await sign(s)).toEqual(["A 10", "B 5"]);
      await count(s, 100, s.pB.id);
      expect([await onHand(s.pB.id), await sign(s)]).toEqual([100, ["A 10"]]);
    }, 90_000);

    it("C-6 one product counted before the void, one after it: only the second leaves", async () => {
      const s = await seed({ on: false, withB: true });
      await count(s, 91);
      await plainVoid(s);
      await count(s, 100, s.pB.id);
      expect(await sign(s)).toEqual(["A 10"]);
    }, 90_000);

    it("C-7 a count of exactly what RouteFlow has leaves no trace: still named, 90", async () => {
      const s = await voided();
      await count(s, 90);
      expect([await onHand(s.pA.id), await sign(s)]).toEqual([90, ["A 10"]]);
    }, 90_000);

    it("C-8 a box size given after the sale: the line has none of its own, so nothing is said, as on master", async () => {
      const s = await seed({ on: false });
      const size = (unitsPerBox: number) =>
        h.prisma.product.update({ where: { id: s.pA.id }, data: { unitsPerBox } });
      await plainVoid(s);
      expect(await sign(s)).toEqual(["A 10"]);
      await size(6);
      expect([await onHand(s.pA.id), await sign(s)]).toEqual([90, null]);
    }, 90_000);

    it.each(["asked for", "approved", "received", "cancelled"])(
      "C-10 2 of A on a return that is %s: A leaves the list unless it was cancelled, B stays",
      async (state) => {
        const s = await voided({ withB: true });
        const { returns } = await returnsServices();
        await as(s, async () => {
          const items = [{ productId: s.pA.id, qty: 2 }];
          const r: any = await returns.create(
            { orderId: s.order.id, reason: "EXCESS_ORDER", items },
            s.principal.sub,
            "TENANT_ADMIN",
          );
          if (state !== "asked for") await returns.approve(r.id);
          if (state === "received") await returns.receive(r.id, s.principal.sub, { restock: true });
          if (state === "cancelled") await returns.cancel(r.id, s.principal);
        });
        expect(await sign(s)).toEqual(state === "cancelled" ? ["A 10", "B 5"] : ["B 5"]);
      },
      90_000,
    );

    /** Real orders of the same customer, merged when there are two, delivered, billed and voided: what the page says. */
    type Item = { qty: number; boxes?: number; pieces?: number; b?: true };
    const realSale = async (
      orders: Item[][],
      opts: { pack?: number; merge?: "hand" | "hourly"; between?: (s: Seeded) => Promise<unknown> },
    ) => {
      const s = await seed({ on: false });
      const start = await onHand(s.pA.id);
      const pack = (unitsPerBox: number) =>
        h.prisma.product.update({ where: { id: s.pA.id }, data: { unitsPerBox } });
      if (opts.pack) await pack(opts.pack);
      for (const items of orders) {
        const lines = items.map(({ b, ...i }) => ({ ...i, productId: b ? s.pB.id : s.pA.id }));
        // eslint-disable-next-line no-await-in-loop -- the second order is the newer one
        await as(s, () =>
          h.orders.create({ customerId: s.customerId, items: lines } as any, s.principal),
        );
      }
      if (opts.merge === "hand") await as(s, () => h.orders.forceConsolidateCustomer(s.customerId));
      if (opts.merge === "hourly")
        await as(s, () => h.orders.mergeAllPendingForCustomer(s.customerId));
      const order = await h.prisma.order.findFirstOrThrow({
        where: { tenantId: s.tenantId, id: { not: s.order.id } },
      });
      const t = { ...s, order } as Seeded;
      await opts.between?.(t);
      await move(t, order.id, "CONFIRMED", "DELIVERED");
      t.invoice = (await h.prisma.invoice.findFirstOrThrow({
        where: { orderId: order.id, status: { not: "VOID" } },
      })) as any;
      await plainVoid(t);
      return { t, out: start - (await onHand(s.pA.id)) };
    };
    const cutTo = (qty: number) => async (s: Seeded) => {
      const lines = await h.prisma.orderItem.findMany({ where: { orderId: s.order.id } });
      const items = lines.map((l) => ({
        id: l.id,
        productId: l.productId,
        qty: l.productId === s.pA.id ? qty : Number(l.qty),
      }));
      await as(s, () => h.orders.updateOrderItems(s.order.id, { items } as any, s.principal));
    };

    it.each(["hand", "hourly"] as const)(
      "C-13 two orders merged by the %s merge (A 10; A 5, B 4): 15 of A are out, so A isn't named; B 4 is",
      async (merge) => {
        const { t, out } = await realSale([[{ qty: 10 }], [{ qty: 5 }, { qty: 4, b: true }]], {
          merge,
        });
        expect([out, await sign(t)]).toEqual([15, ["B 4"]]);
        expect(await field(t)).toMatchObject({ othersUnknown: true });
      },
      90_000,
    );

    it("C-13 merged boxes, a merged order cut before delivery, a box size given after it: A isn't named", async () => {
      const box = { qty: 24, boxes: 1, pieces: 0 };
      const boxes = await realSale([[box], [box]], { merge: "hand", pack: 24 });
      expect([boxes.out, await sign(boxes.t)]).toEqual([48, null]);
      const cut = await realSale([[{ qty: 10 }], [{ qty: 5 }]], {
        merge: "hand",
        between: cutTo(12),
      });
      expect([cut.out, await sign(cut.t)]).toEqual([12, null]);
      const later = await realSale([[{ qty: 10 }], [{ qty: 5 }]], { merge: "hand" });
      await h.prisma.product.update({ where: { id: later.t.pA.id }, data: { unitsPerBox: 12 } });
      expect([later.out, await sign(later.t)]).toEqual([15, null]);
      // its line taken off the bill after delivery: the line keeps what was delivered
      const off = { status: "CANCELLED" as const, qty: 0 };
      await h.prisma.orderItem.updateMany({ where: { orderId: later.t.order.id }, data: off });
      expect(await sign(later.t)).toBeNull();
    }, 180_000);

    it.each<[string, Item, number, Parameters<typeof realSale>[1]]>([
      ["2 boxes of 24", { qty: 48, boxes: 2, pieces: 0 }, 48, { pack: 24 }],
      ["1 box of 24 and 3 pieces", { qty: 27, boxes: 1, pieces: 3 }, 27, { pack: 24 }],
      ["cut from 10 to 6 before delivery", { qty: 10 }, 6, { between: cutTo(6) }],
      [
        "10, 2 of them free",
        { qty: 10 },
        10,
        {
          between: (s) =>
            h.prisma.orderItem.updateMany({
              where: { orderId: s.order.id },
              data: { promoFreeUnits: 2 },
            }),
        },
      ],
    ])(
      "C-14 %s: named with what left the stock",
      async (_name, item, pieces, opts) => {
        const { t, out } = await realSale([[item]], opts);
        expect([out, await sign(t)]).toEqual([pieces, [`A ${pieces}`]]);
      },
      90_000,
    );

    it("C-14 a line with no pack of its own on a product in boxes: 1 for 10 pieces, then 10 (a merge) for 10, never named", async () => {
      const s = await seed({ on: false });
      const one = { qty: 1, deliveredQty: 1 };
      await h.prisma.product.update({ where: { id: s.pA.id }, data: { unitsPerBox: 10 } });
      const line = { id: s.lineA.id };
      await h.prisma.orderItem.update({ where: line, data: one });
      await plainVoid(s);
      expect(await sign(s)).toBeNull();
      await h.prisma.orderItem.update({ where: line, data: { qty: 10, deliveredQty: 10 } });
      expect(await sign(s)).toBeNull(); // 100 pieces are out, the rows say 10
    }, 90_000);

    it("C-15 set back to Draft, sent out and voided again (W-3410): taken twice (80), so 20 for a sale of 10 isn't named", async () => {
      const s = await voided();
      await move(s, s.order.id, "CONFIRMED", "PENDING", "DRAFT", "PENDING", "CONFIRMED");
      await move(s, s.order.id, "DELIVERED");
      const fresh = await h.prisma.invoice.findFirstOrThrow({
        where: { orderId: s.order.id, status: { not: "VOID" } },
      });
      await plainVoid(s, fresh.id);
      expect([await onHand(s.pA.id), await sign(s)]).toEqual([80, null]);
      // a box of 2 given later makes the line read 20 as well: still not a figure to name
      await h.prisma.product.update({ where: { id: s.pA.id }, data: { unitsPerBox: 2 } });
      expect(await sign(s)).toBeNull();
    }, 90_000);

    it("C-14 delivered 6 of 10: the 10 of the stock rows, as the stock shows", async () => {
      const s = await seed({ on: false });
      await h.prisma.orderItem.update({ where: { id: s.lineA.id }, data: { deliveredQty: 6 } });
      await plainVoid(s);
      expect([await onHand(s.pA.id), await sign(s)]).toEqual([90, ["A 10"]]);
    }, 90_000);

    it("C-12 a variant is named with its family", async () => {
      const s = await voided();
      const family = { tenantId: s.tenantId, name: "Acme Soda", unit: "ea", pricePerUnit: 5 };
      const { id } = await h.prisma.product.create({ data: family });
      await h.prisma.product.update({
        where: { id: s.pA.id },
        data: { parentProductId: id, variantName: "Classic" },
      });
      expect(await field(s)).toMatchObject({
        products: [{ name: "Acme Soda - Classic" }],
        othersUnknown: false,
      });
    }, 90_000);

    it.each<[string, (s: Seeded) => Promise<unknown>, boolean?]>([
      ["a live invoice", async () => undefined],
      [
        "a cancelled order",
        async (s) => {
          await plainVoid(s);
          await h.prisma.order.update({ where: { id: s.order.id }, data: { status: "CANCELLED" } });
        },
      ],
      ["an order that never went out", (s) => plainVoid(s), false],
    ])(
      "C-9 %s: nothing to say",
      async (_name, act, shipped = true) => {
        const s = await seed({ on: false, shipped });
        await act(s);
        expect(await field(s)).toBeNull();
      },
      90_000,
    );
  });

  describe("W-3626 Unvoid brings a voided sale back", () => {
    const as = <T>(s: Seeded, fn: () => Promise<T>) => h.tenantCtx.run(s.tenantId, fn);
    const restore = (s: Seeded, dto: object = {}, id = s.invoice.id): Promise<any> =>
      as(s, () => voider.restoreSale(id, dto as any, s.principal));
    /** Everything a void and its undoing can move. */
    const picture = async (s: Seeded) => {
      const order = await h.prisma.order.findUniqueOrThrow({
        where: { id: s.order.id },
        include: { lineItems: { orderBy: { id: "asc" } } },
      });
      const invoice = await h.prisma.invoice.findUniqueOrThrow({
        where: { id: s.invoice.id },
        include: { items: { orderBy: { id: "asc" } } },
      });
      const office = await h.prisma.deliveryMutation.findMany({
        where: { orderId: s.order.id },
        orderBy: { id: "asc" },
      });
      return {
        order: order.status,
        orderTotal: Number(order.total),
        lines: order.lineItems.map((l) => [
          Number(l.qty),
          Number(l.deliveredQty),
          Number(l.invoicedQty),
          l.status === "CANCELLED",
        ]),
        records: office.map((m) => Number(m.quantityDelivered)),
        invoice: invoice.status,
        totals: [invoice.subtotal, invoice.taxAmount, invoice.discount, invoice.total].map(Number),
        items: invoice.items.map((i) => [Number(i.qty), Number(i.unitPrice), Number(i.subtotal)]),
        shelf: [await onHand(s.pA.id), await onHand(s.pB.id)],
      };
    };

    /** The credit services as in the app, for the invoice and for the order's cancel: the harness has stand-ins. */
    const fakes: unknown[] = [];
    beforeAll(async () => {
      const real = ((await returnsServices()).inline as any).creditNotes;
      for (const service of [h.invoicesService, h.orders] as any[]) {
        fakes.push(service.creditNotes);
        service.creditNotes = real;
      }
    });
    afterAll(() => {
      (h.invoicesService as any).creditNotes = fakes[0];
      (h.orders as any).creditNotes = fakes[1];
    });

    const AS_WAS = { order: "as-was" };
    /** Nothing to say of the money. */
    const NONE = {
      back: 0,
      atSend: 0,
      notBack: 0,
      goesBack: 0,
      usedElsewhere: 0,
      withEarlierCustomer: 0,
    };
    /** W-3505: what the lines say is off the shelf is what the order's SALE rows say, or a line doesn't say. */
    const ownStockAgrees = async (s: Seeded) => {
      const lines = await h.prisma.orderItem.findMany({ where: { orderId: s.order.id } });
      const rows = await h.prisma.stockMovement.findMany({
        where: { reference: `ORDER:${s.order.id}`, type: "SALE" },
      });
      for (const { id } of [s.pA, s.pB]) {
        const own = lines.filter((l) => l.productId === id);
        if (own.length === 0 || own.some((l) => l.outPieces === null)) continue;
        const out = rows.filter((r) => r.productId === id);
        expect(own.reduce((sum, l) => sum + Number(l.outPieces), 0)).toBe(
          -out.reduce((sum, r) => sum + Number(r.quantity), 0) + 0,
        );
        proved += 1;
      }
    };
    let proved = 0;
    afterAll(() => expect(proved).toBeGreaterThan(0));
    /** One plain Save of the order and one of the invoice, nothing changed. */
    const saveMovesNothing = async (s: Seeded) => {
      const before = await picture(s);
      const order = await h.prisma.orderItem.findMany({
        where: { orderId: s.order.id, status: { not: "CANCELLED" } },
      });
      const items = order.map((l) => ({ id: l.id, productId: l.productId, qty: Number(l.qty) }));
      await as(s, () => h.orders.updateOrderItems(s.order.id, { items } as any, s.principal));
      expect(await picture(s)).toEqual(before);
      const billed = await h.prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice.id } });
      const page: any = await as(s, () => h.invoicesService.findOne(s.invoice.id, s.principal));
      const tokens = {
        expectedUpdatedAt: page.updatedAt.toISOString(),
        expectedOrderRevisionNumber: page.orderRevisionNumber,
      };
      const lines = billed.map((i) => ({
        id: i.id,
        orderItemId: i.orderItemId,
        productId: i.productId,
        description: i.description,
        qty: Number(i.qty),
        unitPrice: Number(i.unitPrice),
        taxRate: Number(i.taxRate),
      }));
      await as(s, () =>
        h.invoicesService.update(s.invoice.id, { items: lines, ...tokens } as any, s.principal),
      );
      expect(await picture(s)).toEqual(before);
      await ownStockAgrees(s);
    };
    /** Void, Unvoid: the sale as it was, the invoice a draft; then a plain Save moves nothing; then the same again. */
    const roundTrip = async (s: Seeded, dto: () => Promise<object> | object, delivered = true) => {
      const before = await picture(s);
      for (const round of [1, 2]) {
        // eslint-disable-next-line no-await-in-loop -- the second void starts where the first restore ended
        await run(s, { ...(await dto()) });
        // eslint-disable-next-line no-await-in-loop
        const out = await restore(s);
        expect([round, out.saleRestored]).toEqual([round, { ...AS_WAS, delivered }]);
        // eslint-disable-next-line no-await-in-loop
        expect([round, await picture(s)]).toEqual([round, { ...before, invoice: "DRAFT" }]);
        // eslint-disable-next-line no-await-in-loop
        await saveMovesNothing(s);
        // eslint-disable-next-line no-await-in-loop
        await sentAndSaved(s);
      }
    };
    /** The real Send, then a plain Save of the sent invoice's sale: still as it was. */
    const sentAndSaved = async (s: Seeded) => {
      const before = await picture(s);
      // a sale not delivered yet is not sent, here as on master: its seeded invoice was
      if (before.order !== "DELIVERED")
        return h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "SENT" } });
      await as(s, () => h.invoicesService.send(s.invoice.id, { principal: s.principal }));
      expect(await picture(s)).toEqual({ ...before, invoice: "SENT" });
      await saveMovesNothing(s);
    };

    it("a delivered sale of 10 x 50.00, goods back: Delivered again, shelf 90, a draft of 500.00", async () => {
      const s = await seed({ priceA: 50 });
      const before = await picture(s);
      await run(s, answer(s, "CAME_BACK"));
      expect(await onHand(s.pA.id)).toBe(100);
      const out = await restore(s); // on master: 409 UNVOID_ORDER_CANCELLED, and the shelf stays 100
      expect(out.saleRestored).toEqual({ ...AS_WAS, delivered: true });
      expect(await picture(s)).toEqual({ ...before, invoice: "DRAFT" });
      await saveMovesNothing(s);
      expect(before).toMatchObject({
        order: "DELIVERED",
        shelf: [90, 100],
        totals: [500, 0, 0, 500],
      });
    }, 90_000);

    const both = (s: Seeded, a: string, b: string) => ({
      shippedLines: [
        { orderItemId: s.lineA.id, answer: a },
        { orderItemId: s.lineB.id, answer: b },
      ],
    });
    const cut = async (s: Seeded) =>
      h.prisma.invoiceItem
        .updateMany({ where: { invoiceId: s.invoice.id }, data: { qty: 8, subtotal: 40 } })
        .then(() =>
          Promise.all([
            h.prisma.invoice.update({
              where: { id: s.invoice.id },
              data: { subtotal: 40, total: 40 },
            }),
            h.prisma.order.update({ where: { id: s.order.id }, data: { subtotal: 40, total: 40 } }),
            h.prisma.orderItem.update({
              where: { id: s.lineA.id },
              data: { invoicedQty: 8, subtotal: 40 },
            }),
          ]),
        );
    it.each<[string, Parameters<typeof seed>[0], (s: Seeded) => object, ((s: Seeded) => any)?]>([
      ["goods kept", {}, (s) => answer(s, "KEPT")],
      ["goods came back", {}, (s) => answer(s, "CAME_BACK")],
      ["one line back, one kept", { withB: true }, (s) => both(s, "CAME_BACK", "KEPT")],
      [
        "cut 10 to 8, 2 kept earlier, the rest back",
        { cutTo: 8 },
        (s) => answer(s, "CAME_BACK"),
        cut,
      ],
      ["cut 10 to 8, all kept", { cutTo: 8 }, (s) => answer(s, "KEPT"), cut],
      [
        "a charge with an office record",
        {},
        (s) => answer(s, "CAME_BACK"),
        async (s) => {
          await withCharge(s, "office");
          const figures = { data: { subtotal: 65, total: 65 } };
          await h.prisma.order.update({ where: { id: s.order.id }, ...figures });
          await h.prisma.invoice.update({ where: { id: s.invoice.id }, ...figures });
        },
      ],
      ["not delivered yet: Confirmed stays Confirmed", { shipped: false }, () => ({})],
    ])(
      "%s: everything as before the void, twice, and a plain Save moves nothing",
      async (...[, opts, dto, prep]) => {
        const s = await seed(opts);
        await prep?.(s);
        await roundTrip(s, () => dto(s), opts!.shipped !== false);
      },
      180_000,
    );

    it("delivered 8 of 10, kept: 8 on record, 2 of the 10 on the shelf, as before", async () => {
      const s = await seed();
      await h.prisma.orderItem.update({ where: { id: s.lineA.id }, data: { deliveredQty: 8 } });
      await h.prisma.deliveryMutation.updateMany({
        where: { orderId: s.order.id },
        data: { quantityDelivered: 8 },
      });
      const before = await picture(s);
      await run(s, answer(s, "KEPT"));
      await restore(s);
      expect(await picture(s)).toEqual({ ...before, invoice: "DRAFT" });
    }, 90_000);

    it("an old sale with no count on record: the billed 10 are its count, shelf 90", async () => {
      const s = await seed({ legacy: true });
      await run(s, answer(s, "CAME_BACK"));
      await restore(s);
      expect(await picture(s)).toMatchObject({ lines: [[10, 10, 10, false]], shelf: [90, 100] });
      await saveMovesNothing(s);
    }, 90_000);

    it("a line struck off before the void stays struck off", async () => {
      const s = await seed({ withB: true });
      await h.prisma.invoiceItem.deleteMany({ where: { orderItemId: s.lineB.id } });
      await h.prisma.orderItem.update({
        where: { id: s.lineB.id },
        data: { status: "CANCELLED", qty: 0, deliveredQty: 0, invoicedQty: 0, subtotal: 0 },
      });
      await h.prisma.deliveryMutation.deleteMany({ where: { orderItemId: s.lineB.id } });
      const before = await picture(s);
      await run(s, answer(s, "CAME_BACK"));
      await restore(s);
      expect(await picture(s)).toEqual({ ...before, invoice: "DRAFT" });
    }, 90_000);

    it("changed by hand since (reopened, cancelled again): nothing delivered, a draft, and it says so", async () => {
      const s = await seed();
      await run(s, answer(s, "CAME_BACK"));
      await reopen(s);
      await setStatus(s, "CANCELLED");
      const out = await restore(s);
      expect(out.saleRestored).toEqual({ ...AS_WAS, order: "changed", delivered: false });
      expect(await picture(s)).toMatchObject({
        order: "PENDING",
        invoice: "DRAFT",
        lines: [[10, 0, 10, false]],
        shelf: [90, 100],
      });
      await saveMovesNothing(s);
    }, 90_000);

    it("reopened by hand since and still open: the plain Unvoid, the order untouched", async () => {
      const s = await seed();
      await run(s, answer(s, "CAME_BACK"));
      await reopen(s);
      const out = await restore(s);
      expect(out.saleRestored).toBeUndefined();
      expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "PENDING" });
      expect(await onHand(s.pA.id)).toBe(90);
    }, 90_000);

    it("voided before the record existed, paid 50.00: the order as Reopen gives it, the credit named", async () => {
      const s = await seed({ paid: 50 });
      await run(s, await takeBack(s));
      const row = await h.prisma.auditLog.findFirstOrThrow({
        where: { entityId: s.order.id, action: "order.cancelled" },
      });
      await h.prisma.auditLog.update({
        where: { id: row.id },
        data: { meta: { fromStatus: "DELIVERED" } },
      });
      expect((await restore(s)).saleRestored).toEqual({
        ...AS_WAS,
        order: "no-record",
        delivered: false,
      });
      expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "PENDING" });
      expect(await onHand(s.pA.id)).toBe(90);
    }, 90_000);

    it.each([
      ["invoice-first", true],
      ["orders-first", false],
    ])(
      "a plain office cancel, %s business: the order open again, a draft",
      async (_n, on) => {
        const s = await seed({ shipped: false, on });
        await setStatus(s, "CANCELLED");
        const out = await restore(s);
        expect(out.saleRestored).toEqual({ ...AS_WAS, order: "no-record", delivered: false });
        expect(await picture(s)).toMatchObject({
          order: "PENDING",
          invoice: "DRAFT",
          totals: [50, 0, 0, 50],
          shelf: [90, 100],
        });
        await saveMovesNothing(s);
      },
      90_000,
    );

    it.each([
      ["paid in full", [50], 0],
      ["part paid", [20], 0],
      ["two payments", [30, 20], 0],
      ["part of the credit spent since", [30, 20], 12],
    ] as const)(
      "%s: still the customer's credit on the draft, its amount said",
      async (_n, pays, spent) => {
        const s = await seed({ paid: pays[0], pays: pays.slice(1).map((amount) => ({ amount })) });
        await run(s, await takeBack(s));
        const paid = pays.reduce<number>((a, b) => a + b, 0);
        if (spent) {
          const c = await h.prisma.advancePayment.findFirstOrThrow({
            where: { tenantId: s.tenantId, amount: 30 },
          });
          await h.prisma.advancePayment.update({
            where: { id: c.id },
            data: { balance: 30 - spent },
          });
        }
        const before = await credits(s);
        const out = await restore(s);
        expect(out.credit).toEqual({ ...NONE, goesBack: paid - spent, usedElsewhere: spent });
        expect(await credits(s)).toEqual(before);
        expect((await payRows(s)).every((p) => p.amount === 0)).toBe(true);
        expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "DELIVERED" });
        await saveMovesNothing(s);
      },
      90_000,
    );

    it("older credit used on the sale: still credit on the draft, one amount said with the cash", async () => {
      const s = await seed({ paid: 20 });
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
      expect((await restore(s)).credit).toEqual({ ...NONE, goesBack: 50 });
      expect((await credits(s)).map((c) => c.balance)).toEqual([30, 20]);
    }, 90_000);

    it("two void invoices on the order: the pressed one returns, the other is refused as today", async () => {
      const s = await seed();
      const other = await h.prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.order.id,
          invoiceNumber: `INV-W3626-${RUN}-${s.tenantId.slice(0, 6)}`,
          status: "VOID",
          subtotal: 50,
          total: 50,
          items: {
            create: [
              {
                tenantId: s.tenantId,
                orderItemId: s.lineA.id,
                productId: s.pA.id,
                description: "A",
                qty: 10,
                unitPrice: 5,
                subtotal: 50,
              },
            ],
          } as any,
        },
      });
      await run(s, answer(s, "CAME_BACK"));
      await restore(s);
      expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "DELIVERED" });
      expect(await refusal(restore(s, {}, other.id))).toEqual({
        status: 409,
        code: "ORDER_BILLING_CHANGED",
      });
    }, 90_000);

    it("a line lowered by hand since: refused as an unvoid is today, its step named, nothing written", async () => {
      const s = await seed();
      await run(s, answer(s, "CAME_BACK"));
      await reopen(s);
      await as(s, () =>
        h.orders.updateOrderItems(
          s.order.id,
          { items: [{ id: s.lineA.id, productId: s.pA.id, qty: 8 }] } as any,
          s.principal,
        ),
      );
      await setStatus(s, "CANCELLED");
      const before = await picture(s);
      const out = await restore(s).catch((e) => e.getResponse());
      expect(out).toMatchObject({ code: "ORDER_BILLING_CHANGED", reason: "LINE_REDUCED" });
      expect(out.message).toContain("If the order is cancelled, reopen it first.");
      expect(await picture(s)).toEqual(before);
    }, 90_000);

    it("a paid invoice still on the order: refused with a code, naming that invoice as the step", async () => {
      const s = await seed();
      await run(s, answer(s, "CAME_BACK"));
      await h.prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.order.id,
          invoiceNumber: `INV-P-${RUN}-${s.tenantId.slice(0, 6)}`,
          status: "PAID",
          subtotal: 5,
          total: 5,
        },
      });
      const before = await picture(s);
      const out = await restore(s).catch((e) => e.getResponse());
      expect(out).toMatchObject({ code: "ORDER_BILLING_CHANGED", reason: "OTHER_INVOICE" });
      expect(await picture(s)).toEqual(before);
    }, 90_000);

    it("a till sale asks the right its void asks", async () => {
      const s = await seed({ walkIn: true });
      await h.prisma.order.update({ where: { id: s.order.id }, data: { counterSale: true } });
      await run(s, answer(s, "CAME_BACK"));
      const clerk = await h.prisma.user.create({
        data: {
          email: `o-${s.tenantId}@example.invalid`,
          username: `o-${s.tenantId}`,
          role: "OPERATOR",
          tenantId: s.tenantId,
          deniedPermissionGroups: ["COUNTER"],
        },
      });
      const staff = { ...s.principal, sub: clerk.id, role: "OPERATOR" } as JwtPayload;
      const out = await refusal(as(s, () => voider.restoreSale(s.invoice.id, {}, staff)));
      expect(out).toMatchObject({ status: 403 });
      expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "CANCELLED" });
      await restore(s);
      expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "DELIVERED" });
    }, 90_000);

    it("a credit limit that stops a plain Reopen does not stop it", async () => {
      const s = await seed();
      await run(s, answer(s, "CAME_BACK"));
      const gate = jest
        .spyOn(h.orders as any, "creditGate")
        .mockRejectedValue(new ConflictException({ code: "CREDIT_LIMIT_EXCEEDED" }));
      try {
        expect(await refusal(reopen(s))).toEqual({ status: 409, code: "CREDIT_LIMIT_EXCEEDED" });
        await restore(s);
      } finally {
        gate.mockRestore();
      }
      expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "DELIVERED" });
    }, 90_000);

    it("two presses at once: one result, the goods out once; a third press changes nothing", async () => {
      const s = await seed();
      const before = await picture(s);
      await run(s, answer(s, "CAME_BACK"));
      const outs = await Promise.all([restore(s), restore(s)]);
      expect(outs.map((o) => o.status)).toEqual(["DRAFT", "DRAFT"]);
      expect(await picture(s)).toEqual({ ...before, invoice: "DRAFT" });
      const rows = await newRows(s);
      await restore(s);
      expect(await newRows(s)).toEqual(rows);
      expect(rows.reduce((n, r) => n + r.q, 0)).toBe(0);
    }, 90_000);

    it("a failure at any write of the transaction writes nothing", async () => {
      const s = await seed({ withB: true, paid: 70 });
      await memo(s, 0);
      await run(s, { ...(await takeBack(s, null)), ...both(s, "CAME_BACK", "KEPT") });
      const everything = async () => ({
        memos: (await h.prisma.creditNote.findMany({ where: { tenantId: s.tenantId } })).map(
          (m) => m.status,
        ),
        ...(await picture(s)),
        rows: await h.prisma.stockMovement.count({ where: { tenantId: s.tenantId } }),
        audit: await h.prisma.auditLog.count({ where: { tenantId: s.tenantId } }),
        revisions: await h.prisma.orderRevision.count({ where: { tenantId: s.tenantId } }),
        notes: (await h.prisma.order.findUniqueOrThrow({ where: { id: s.order.id } })).notes,
      });
      const before = await everything();
      const real = (h.prisma as any).tenantTransaction.bind(h.prisma);
      const failAt = async (n: number) => {
        const done: string[] = [];
        const count =
          (name: string, fn: (...a: any[]) => any) =>
          (...a: any[]) => {
            done.push(name);
            if (done.length === n) throw new Error("stop here");
            return fn(...a);
          };
        const wrap = (tx: any) =>
          new Proxy(tx, {
            get: (t, k: string) => {
              if (typeof t[k] === "function") return t[k].bind(t);
              if (!t[k] || typeof t[k] !== "object") return t[k];
              return new Proxy(t[k], {
                get: (m, a: string) =>
                  /^(create|update|delete|upsert)/.test(a)
                    ? count(`${k}.${a}`, m[a].bind(m))
                    : typeof m[a] === "function"
                      ? m[a].bind(m)
                      : m[a],
              });
            },
          });
        const spy = jest
          .spyOn(h.prisma as any, "tenantTransaction")
          .mockImplementation((fn: any, o: any) => real((tx: any) => fn(wrap(tx)), o));
        const failed = await restore(s).then(
          () => false,
          (e) => {
            expect(e.message).toBe("stop here");
            return true;
          },
        );
        spy.mockRestore();
        return { failed, done };
      };
      let n = 1;
      for (;;) {
        // eslint-disable-next-line no-await-in-loop -- each stop starts from the same voided sale
        const { failed, done } = await failAt(n);
        if (!failed) {
          // the steps this row stopped at, one by one
          expect(done).toEqual(
            expect.arrayContaining([
              "order.updateMany",
              "orderItem.updateMany",
              "orderRevision.create",
              "invoice.update",
              "creditNote.update",
              "deliveryMutation.updateMany",
              "orderItem.update",
              "order.update",
            ]),
          );
          break;
        }
        // eslint-disable-next-line no-await-in-loop
        expect([n, await everything()]).toEqual([n, before]);
        n += 1;
      }
      expect(n).toBeGreaterThan(8);
      expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "DELIVERED" });
    }, 300_000);

    it("boxes, loose pieces and a discount: every figure back to the cent, and a plain Save moves none", async () => {
      const seeded = await seed({ withB: true });
      await h.prisma.product.update({
        where: { id: seeded.pA.id },
        data: { unitsPerBox: 12, pricePerUnit: 13.33 },
      });
      await as(seeded, () =>
        h.orders.create(
          {
            customerId: seeded.customerId,
            items: [
              { productId: seeded.pA.id, qty: 29, boxes: 2, pieces: 5 },
              { productId: seeded.pB.id, qty: 3 },
            ],
            discountAmount: 7.77,
          } as any,
          seeded.principal,
        ),
      );
      const order = await h.prisma.order.findFirstOrThrow({
        where: { tenantId: seeded.tenantId, id: { not: seeded.order.id } },
        include: { lineItems: true },
      });
      for (const status of ["CONFIRMED", "DELIVERED"])
        // eslint-disable-next-line no-await-in-loop -- one step after the other
        await as(seeded, () =>
          h.orders.changeStatus(order.id, { status } as any, seeded.principal),
        );
      const invoice = await h.prisma.invoice.findFirstOrThrow({ where: { orderId: order.id } });
      const s = { ...seeded, order, invoice } as unknown as Seeded;
      await h.prisma.invoice.update({ where: { id: invoice.id }, data: { status: "SENT" } });
      const before = await picture(s);
      expect(before.totals[2]).toBe(7.77);
      const shippedLines = order.lineItems.map((l) => ({ orderItemId: l.id, answer: "CAME_BACK" }));
      await run(s, { shippedLines });
      await restore(s);
      expect(await picture(s)).toEqual({ ...before, invoice: "DRAFT" });
      await saveMovesNothing(s);
    }, 90_000);

    it("the void sat in a filed month: brought back, the month named", async () => {
      const s = await seed();
      const cat = await h.prisma.trackedCategory.create({
        data: { tenantId: s.tenantId, name: "Acme regulated" } as any,
      });
      await h.prisma.product.update({
        where: { id: s.pA.id },
        data: { trackedCategoryId: cat.id } as any,
      });
      await h.prisma.invoiceItem.updateMany({
        where: { invoiceId: s.invoice.id },
        data: { trackedCategoryId: cat.id },
      });
      const item = await h.prisma.invoiceItem.findFirstOrThrow({
        where: { invoiceId: s.invoice.id },
      });
      const then = new Date(Date.now() - 62 * 86_400_000); // a month already over
      const month = then.toISOString().slice(0, 7);
      await h.prisma.regulatedSalesLedger.create({
        data: {
          tenantId: s.tenantId,
          trackedCategoryId: cat.id,
          entryType: "SALE",
          qty: 10,
          netSales: 50,
          soldAt: then,
          periodBucket: month,
          invoiceId: s.invoice.id,
          invoiceItemId: item.id,
          orderId: s.order.id,
          orderItemId: s.lineA.id,
        } as any,
      });
      await run(s, answer(s, "CAME_BACK"));
      await h.prisma.regulatedSalesLedger.updateMany({
        where: { tenantId: s.tenantId, entryType: "REVERSAL" },
        data: { soldAt: then, periodBucket: month },
      });
      await h.prisma.regulatedFiling.create({
        data: {
          tenantId: s.tenantId,
          trackedCategoryId: cat.id,
          reportTemplate: "GENERIC",
          periodKey: month,
          periodStart: new Date(`${month}-01T00:00:00Z`),
          periodEnd: new Date(),
          rows: [],
        } as any,
      });
      const out = await restore(s);
      expect(out.amendedPeriod).toMatchObject({ periodKey: month, status: "GENERATED" });
      const rows = await h.prisma.regulatedSalesLedger.findMany({
        where: { tenantId: s.tenantId },
      });
      expect(rows.reduce((n, r) => n + Number(r.qty), 0)).toBe(10);
      await h.prisma.regulatedFiling.deleteMany({ where: { tenantId: s.tenantId } });
    }, 90_000);

    describe("credit given on the invoice comes back with it", () => {
      const give = async (s: Seeded, used = 0, amount = 100) =>
        h.prisma.creditNote.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            invoiceId: s.invoice.id,
            creditNoteNumber: `CM-W3626-${randomUUID().slice(0, 8)}`,
            amount,
            amountUsed: used,
            status: "ISSUED",
            reason: "OTHER",
          } as any,
        });
      const memoNow = async (id: string) => {
        const m = await h.prisma.creditNote.findUniqueOrThrow({ where: { id } });
        return [m.status, Number(m.amount), Number(m.amountUsed)];
      };
      const spend = (s: Seeded, creditNoteId: string, invoiceId: string, amount: number) =>
        h.prisma.invoicePayment.create({
          data: {
            tenantId: s.tenantId,
            invoiceId,
            amount,
            method: "CREDIT_NOTE",
            status: "PAID",
            creditNoteId,
          } as any,
        });
      /** The credit services as in the app: the harness has stand-ins. */
      let fake: unknown;
      beforeAll(async () => {
        fake = (h.invoicesService as any).creditNotes;
        (h.invoicesService as any).creditNotes = (
          (await returnsServices()).inline as any
        ).creditNotes;
      });
      afterAll(() => {
        (h.invoicesService as any).creditNotes = fake;
      });

      it("unused: 100.00 is back and open, twice, each time sent and saved", async () => {
        const s = await seed({ priceA: 50 });
        const cn = await give(s);
        for (const round of [1, 2]) {
          // eslint-disable-next-line no-await-in-loop -- the second void starts where the first restore ended
          await run(s, answer(s, "CAME_BACK"));
          // eslint-disable-next-line no-await-in-loop
          expect([round, await memoNow(cn.id)]).toEqual([round, ["VOID", 100, 0]]);
          // eslint-disable-next-line no-await-in-loop
          const out = await restore(s); // at 06e84ec305: the memo stays VOID and nothing says so
          expect([round, out.credit]).toEqual([round, { ...NONE, back: 100 }]);
          // eslint-disable-next-line no-await-in-loop
          expect([round, await memoNow(cn.id)]).toEqual([round, ["ISSUED", 100, 0]]);
          // eslint-disable-next-line no-await-in-loop
          await saveMovesNothing(s);
          // eslint-disable-next-line no-await-in-loop
          await sentAndSaved(s);
        }
      }, 180_000);

      it("used on this invoice (400.00 owed): the memo is open again, and the Send uses it", async () => {
        const s = await seed({ priceA: 50 });
        const cn = await give(s, 100);
        await spend(s, cn.id, s.invoice.id, 100);
        await run(s, answer(s, "CAME_BACK"));
        const out = await restore(s);
        expect(out.credit).toEqual({ ...NONE, goesBack: 100 }); // one 100.00, said once
        expect(await memoNow(cn.id)).toEqual(["ISSUED", 100, 0]);
        await saveMovesNothing(s);
        await as(s, () => h.invoicesService.send(s.invoice.id, { principal: s.principal }));
        await saveMovesNothing(s);
        expect(await memoNow(cn.id)).toEqual(["APPLIED", 100, 100]);
        expect((await payRows(s)).filter((p) => p.status === "PAID")).toMatchObject([
          { amount: 100, method: "CREDIT_NOTE" }, // 400.00 owed, as before the void
        ]);
      }, 120_000);

      it("40.00 used on another invoice: the other 60.00 is back; cut again after more use, the last void's figures count", async () => {
        const s = await seed({ priceA: 50 });
        const cn = await give(s, 40);
        const other = await h.prisma.invoice.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            invoiceNumber: `INV-O-${RUN}-${s.tenantId.slice(0, 6)}`,
            status: "PARTIAL",
            subtotal: 200,
            total: 200,
          },
        });
        await spend(s, cn.id, other.id, 40);
        await run(s, answer(s, "KEPT"));
        expect(await memoNow(cn.id)).toEqual(["APPLIED", 40, 40]);
        expect((await restore(s)).credit).toEqual({ ...NONE, back: 60 });
        expect(await memoNow(cn.id)).toEqual(["ISSUED", 100, 40]);
        // the memo grows by hand and 30.00 more is used, then the same again
        await h.prisma.creditNote.update({
          where: { id: cn.id },
          data: { amount: 120, amountUsed: 70 },
        });
        await spend(s, cn.id, other.id, 30);
        await saveMovesNothing(s);
        await sentAndSaved(s);
        await run(s, answer(s, "KEPT"));
        expect(await memoNow(cn.id)).toEqual(["APPLIED", 70, 70]);
        expect((await restore(s)).credit).toEqual({ ...NONE, back: 50 });
        expect(await memoNow(cn.id)).toEqual(["ISSUED", 120, 70]);
        await saveMovesNothing(s);
      }, 120_000);

      it("the memo of a return undone before the void stays as the undo left it, and is not named", async () => {
        const s = await seed({ priceA: 50 });
        const { undo } = await returnsServices();
        const id = await realReturn(s, true);
        await as(s, () => undo.undo(id, s.principal));
        await run(s, answer(s, "CAME_BACK"));
        expect((await restore(s)).credit).toEqual(NONE);
        const memos = await h.prisma.creditNote.findMany({ where: { tenantId: s.tenantId } });
        expect(memos.map((m) => m.status)).toEqual(["VOID"]);
        await sentAndSaved(s);
      }, 120_000);

      it("regulated goods: the memo's 2 leave the ledger with the void and come off it again, twice", async () => {
        const s = await seed({ priceA: 50 });
        const ledger: any = (h.invoicesService as any).ledger;
        const cat = await h.prisma.trackedCategory.create({
          data: { tenantId: s.tenantId, name: "Acme regulated" } as any,
        });
        await h.prisma.product.update({
          where: { id: s.pA.id },
          data: { trackedCategoryId: cat.id } as any,
        });
        await h.prisma.invoiceItem.updateMany({
          where: { invoiceId: s.invoice.id },
          data: { trackedCategoryId: cat.id },
        });
        await h.prisma.orderItem.updateMany({
          where: { orderId: s.order.id },
          data: { trackedCategoryId: cat.id },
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
            netSales: 500,
            soldAt: new Date(),
            periodBucket: new Date().toISOString().slice(0, 7),
            invoiceId: s.invoice.id,
            invoiceItemId: item.id,
            orderId: s.order.id,
            orderItemId: s.lineA.id,
          } as any,
        });
        const cn = await give(s);
        await h.prisma.creditNoteItem.create({
          data: {
            tenantId: s.tenantId,
            creditNoteId: cn.id,
            invoiceItemId: item.id,
            trackedCategoryId: cat.id,
            qty: 2,
            amount: 100,
          } as any,
        });
        await as(s, () =>
          h.prisma.$transaction((tx) =>
            ledger.reverseCreditNoteEntries({ creditNoteId: cn.id, db: tx }),
          ),
        );
        const net = async () => {
          const rows = await h.prisma.regulatedSalesLedger.findMany({
            where: { tenantId: s.tenantId },
          });
          return [
            rows.reduce((n, r) => n + Number(r.qty), 0),
            rows.reduce((n, r) => n + Number(r.netSales), 0),
          ];
        };
        expect(await net()).toEqual([8, 400]);
        for (const round of [1, 2]) {
          // eslint-disable-next-line no-await-in-loop -- the second void starts where the first restore ended
          await run(s, answer(s, "CAME_BACK"));
          // eslint-disable-next-line no-await-in-loop
          expect([round, await net()]).toEqual([round, [0, 0]]);
          // eslint-disable-next-line no-await-in-loop
          expect((await restore(s)).credit).toEqual({ ...NONE, back: 100 });
          // eslint-disable-next-line no-await-in-loop
          expect([round, await net()]).toEqual([round, [8, 400]]);
          // eslint-disable-next-line no-await-in-loop
          await saveMovesNothing(s);
          // eslint-disable-next-line no-await-in-loop
          await sentAndSaved(s);
        }
        expect(await net()).toEqual([8, 400]);
      }, 180_000);

      it.each<[string, number, (s: Seeded, id: string) => Promise<unknown>, object, unknown[]]>([
        [
          "raised by hand since",
          40,
          (_s, id) =>
            h.prisma.creditNote.update({ where: { id }, data: { amount: 55, status: "ISSUED" } }),
          { ...NONE, notBack: 60 },
          ["ISSUED", 55, 40],
        ],
        [
          "no record of the void",
          0,
          async (s) => {
            await h.prisma.auditLog.deleteMany({
              where: { tenantId: s.tenantId, entityType: "CreditNote" },
            });
            await h.prisma.auditLog.updateMany({
              where: { entityId: s.invoice.id, action: "invoice.voided" },
              data: { meta: {} },
            });
          },
          { ...NONE, notBack: 100 },
          ["VOID", 100, 0],
        ],
        [
          "the part used elsewhere taken back since",
          40,
          (_s, id) =>
            h.prisma.creditNote.update({
              where: { id },
              data: { amountUsed: 0, status: "ISSUED" },
            }),
          { ...NONE, back: 60 }, // at 4d42965406: 100, the 40.00 free again by itself counted too
          ["ISSUED", 100, 0],
        ],
      ])(
        "%s: never guessed, its amount named",
        async (_n, used, since, credit, memo) => {
          const s = await seed({ priceA: 50 });
          const cn = await give(s, used);
          await run(s, answer(s, "CAME_BACK"));
          await since(s, cn.id);
          expect((await restore(s)).credit).toEqual(credit);
          expect(await memoNow(cn.id)).toEqual(memo);
          await saveMovesNothing(s);
        },
        120_000,
      );

      it("an older memo used here (100.00), 70.00 of it spent since: the message says 30.00 goes back and 70.00 was used elsewhere", async () => {
        const s = await seed({ priceA: 50 });
        const cn = await give(s, 100);
        await h.prisma.creditNote.update({ where: { id: cn.id }, data: { invoiceId: null } });
        await spend(s, cn.id, s.invoice.id, 100);
        await run(s, answer(s, "CAME_BACK"));
        expect(await memoNow(cn.id)).toEqual(["ISSUED", 100, 0]);
        await h.prisma.creditNote.update({ where: { id: cn.id }, data: { amountUsed: 70 } });
        const out = await restore(s);
        expect(unvoidedNote(out, (n) => `$${n.toFixed(2)}`)).toBe(
          "The sale is back, delivered as before. $30.00 of the customer's credit goes back on the invoice when you send it, unless you take a payment or lower it first. $70.00 was used or paid out since.",
        );
      }, 90_000);

      describe("the plain Unvoid (an invoice without an order) leaves the memo void until the Send, and says so", () => {
        /** A sent invoice of 10 x 50.00 with a 100.00 memo, voided and brought back to a draft. */
        const plain = async (used = 0, expired = false) => {
          const s = await seed({ priceA: 50 });
          const invoice = await h.prisma.invoice.create({
            data: {
              tenantId: s.tenantId,
              customerId: s.customerId,
              invoiceNumber: `INV-P-${RUN}-${s.tenantId.slice(0, 6)}`,
              status: "SENT",
              subtotal: 500,
              total: 500,
              items: {
                create: [
                  {
                    tenantId: s.tenantId,
                    productId: s.pA.id,
                    description: "A",
                    qty: 10,
                    unitPrice: 50,
                    subtotal: 500,
                  },
                ],
              } as any,
            },
          });
          const cn = await give({ ...s, invoice }, used);
          if (used) await spend(s, cn.id, s.invoice.id, used); // the order's invoice, not this one
          if (expired)
            await h.prisma.creditNote.update({
              where: { id: cn.id },
              data: { expiresAt: new Date(Date.now() - 86_400_000) },
            });
          const back: any = await as(s, async () => {
            await h.invoicesService.voidInvoice(invoice.id, s.principal as any, { reason: "typo" });
            return h.invoicesService.unvoidInvoice(invoice.id, s.principal);
          });
          expect(back.status).toBe("DRAFT");
          return { s, id: invoice.id, cn, credit: back.credit };
        };

        it("then Delete: deleted", async () => {
          const { s, id } = await plain();
          await as(s, () => h.invoicesService.deleteInvoice(id, s.principal)); // at 4d42965406: 409 INVOICE_HAS_UNSPENT_CREDIT
          expect(await h.prisma.invoice.findUnique({ where: { id } })).toBeNull();
        }, 90_000);

        it("then 10 down to 8: saved, 400.00", async () => {
          const { s, id } = await plain();
          const page: any = await as(s, () => h.invoicesService.findOne(id, s.principal));
          const [line] = page.items;
          const dto = {
            items: [{ id: line.id, productId: s.pA.id, description: "A", qty: 8, unitPrice: 50 }],
            expectedUpdatedAt: page.updatedAt.toISOString(),
          };
          await as(s, () => h.invoicesService.update(id, dto as any, s.principal)); // at 4d42965406: 409 INVOICE_EDIT_REFUSED
          const { total } = await h.prisma.invoice.findUniqueOrThrow({ where: { id } });
          expect(Number(total)).toBe(400);
        }, 90_000);

        it.each<[string, number, boolean, object, unknown[]]>([
          ["unused", 0, false, { ...NONE, atSend: 100 }, ["VOID", 100, 0]],
          ["40.00 used elsewhere", 40, false, { ...NONE, atSend: 60 }, ["APPLIED", 40, 40]],
          ["expired: nothing usable was lost", 0, true, NONE, ["VOID", 100, 0]],
        ])(
          "%s",
          async (_n, used, expired, credit, memo) => {
            const r = await plain(used, expired);
            expect([r.credit, await memoNow(r.cn.id)]).toEqual([credit, memo]);
          },
          90_000,
        );
      });

      it("the customer changed while void: both come back with the new one; the memo stays with the old one, named", async () => {
        const s = await seed({ priceA: 50 });
        const cn = await give(s);
        const before = await picture(s);
        await run(s, answer(s, "CAME_BACK"));
        const user = await h.prisma.user.create({
          data: {
            email: `n-${s.tenantId}@example.invalid`,
            username: `n-${s.tenantId}`,
            role: "CUSTOMER",
            tenantId: s.tenantId,
          },
        });
        const next = await h.prisma.customer.create({
          data: {
            userId: user.id,
            businessName: "Acme New",
            contactName: "Tester",
            tenantId: s.tenantId,
          },
        });
        const mover = new InvoiceCustomerMove(
          h.prisma,
          { syncInvoiceCommissionSafe: async () => undefined } as never,
          (h.invoicesService as any).sellingRestrictions,
          { can: async () => false } as never,
          { assertAuthorizedOrThrow: async () => undefined } as never,
        );
        const row = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
        await as(s, () =>
          mover.move(
            s.invoice.id,
            { customerId: next.id, expectedUpdatedAt: row.updatedAt.toISOString() } as never,
            s.principal,
          ),
        );
        expect((await restore(s)).credit).toEqual({ ...NONE, notBack: 100 });
        expect(await picture(s)).toEqual({ ...before, invoice: "DRAFT" });
        const where = { id: s.order.id };
        const { customerId } = await h.prisma.order.findUniqueOrThrow({ where });
        expect(customerId).toBe(next.id);
        expect(await memoNow(cn.id)).toEqual(["VOID", 100, 0]);
        await saveMovesNothing(s);
      }, 120_000);
    });

    it("a taxed sale: every figure back to the cent, twice", async () => {
      const seeded = await seed();
      const rate = jest.spyOn(h.orders as any, "getTaxRate").mockResolvedValue(0.0825);
      try {
        const made: any = await as(seeded, () =>
          h.orders.create(
            {
              customerId: seeded.customerId,
              items: [{ productId: seeded.pB.id, qty: 7 }],
            } as any,
            seeded.principal,
          ),
        );
        for (const status of ["CONFIRMED", "DELIVERED"])
          // eslint-disable-next-line no-await-in-loop -- one step after the other
          await as(seeded, () =>
            h.orders.changeStatus(made.id, { status } as any, seeded.principal),
          );
        const order = await h.prisma.order.findUniqueOrThrow({
          where: { id: made.id },
          include: { lineItems: true },
        });
        const invoice = await h.prisma.invoice.findFirstOrThrow({ where: { orderId: order.id } });
        const s = { ...seeded, order, invoice, lineA: order.lineItems[0] } as unknown as Seeded;
        if (invoice.status === "DRAFT")
          await as(s, () => h.invoicesService.send(invoice.id, { principal: s.principal }));
        expect(Number(invoice.taxAmount)).toBe(2.31);
        await roundTrip(s, () => answer(s, "CAME_BACK"));
      } finally {
        rate.mockRestore();
      }
    }, 180_000);

    it("a colleague's Reopen between the questions and the write: the invoice comes back, nothing is misnamed", async () => {
      const s = await seed();
      await run(s, answer(s, "CAME_BACK"));
      const real = h.orders.reopenOrder.bind(h.orders);
      const spy = jest
        .spyOn(h.orders, "reopenOrder")
        .mockImplementationOnce(async (...a: any[]) => {
          await real(s.order.id, s.principal);
          return real(...a);
        });
      try {
        expect((await restore(s)).status).toBe("DRAFT"); // at 06e84ec305: "Another invoice now bills these items."
      } finally {
        spy.mockRestore();
      }
      expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "PENDING" });
      expect(await onHand(s.pA.id)).toBe(90);
      await saveMovesNothing(s);
    }, 90_000);

    it("two void invoices, the older one pressed first: it returns on an open order, and says it isn't marked delivered", async () => {
      const s = await seed();
      await run(s, answer(s, "CAME_BACK"));
      const older = await h.prisma.invoice.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          orderId: s.order.id,
          invoiceNumber: `INV-OLD-${RUN}-${s.tenantId.slice(0, 6)}`,
          status: "VOID",
          subtotal: 50,
          total: 50,
          items: {
            create: [
              {
                tenantId: s.tenantId,
                orderItemId: s.lineA.id,
                productId: s.pA.id,
                description: "A",
                qty: 10,
                unitPrice: 5,
                subtotal: 50,
              },
            ],
          } as any,
        },
      });
      const out = await restore(s, {}, older.id);
      expect(out.saleRestored).toMatchObject({ order: "no-record", delivered: false });
      expect(await refusal(restore(s))).toEqual({ status: 409, code: "ORDER_BILLING_CHANGED" });
      expect(await stateOf(s)).toEqual({ invoice: "VOID", order: "PENDING" });
      expect(await onHand(s.pA.id)).toBe(90);
    }, 90_000);

    describe("with the real selling restriction check", () => {
      let stand: [unknown, unknown];
      beforeAll(async () => {
        const mod = await Test.createTestingModule({
          providers: [
            SellingRestrictionsService,
            ProductLabelsService,
            { provide: PrismaService, useValue: h.prisma },
          ],
        }).compile();
        const real = mod.get(SellingRestrictionsService);
        const [o, i] = [h.orders as any, h.invoicesService as any];
        stand = [o.sellingRestrictions, i.sellingRestrictions];
        o.sellingRestrictions = real;
        i.sellingRestrictions = real;
      });
      afterAll(() => {
        [(h.orders as any).sellingRestrictions, (h.invoicesService as any).sellingRestrictions] =
          stand;
      });
      const inTexas = async (s: Seeded) => {
        await h.prisma.systemConfig.create({
          data: { tenantId: s.tenantId, key: "selling_restrictions.enabled", value: "true" },
        });
        await h.prisma.customerAddress.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            line1: "1 Test St",
            city: "Testville",
            state: "TX",
            stateCode: "TX",
            zip: "00000",
            isDefault: true,
            addressType: "BILLING",
          } as any,
        });
      };
      const ban = (s: Seeded, productId: string) =>
        h.prisma.sellingRestriction.create({
          data: {
            tenantId: s.tenantId,
            productId,
            jurisdiction: "STATE",
            states: ["TX"],
            reason: "Acme state ban",
            effectiveFrom: new Date("2026-01-01T00:00:00Z"),
          } as any,
        });
      /** Unvoid, each question answered as the dialog does: the lines just shown, one reason each. */
      const answered = async (s: Seeded) => {
        const shown: string[][] = [];
        let dto: object = {};
        for (;;) {
          // eslint-disable-next-line no-await-in-loop -- one question after the other
          const e = await restore(s, dto).then(
            () => null,
            (err) => err.getResponse(),
          );
          if (!e) return shown;
          if (e.code !== "RESTRICTION_WARNING" || shown.length > 4)
            throw new Error(JSON.stringify(e));
          shown.push(e.lines.map((l: any) => (l.productId === s.pA.id ? "A" : "B")).sort());
          dto = {
            warningHash: e.warningHash,
            restrictionOverrides: e.lines.map((l: any) => ({
              lineKey: l.lineKey,
              reason: "Licensed buyer, paperwork on file",
            })),
          };
        }
      };

      it("A allowed on the order only, B banned later: at most two questions, the sale is back", async () => {
        const s = await seed({ withB: true, shipped: false });
        await inTexas(s);
        const rule = await ban(s, s.pA.id);
        await h.prisma.orderItem.update({
          where: { id: s.lineA.id },
          data: {
            restrictionOverrideReason: "Licensed since",
            restrictionOverrideBy: s.principal.sub,
            restrictionOverrideAt: new Date(),
            restrictionOverrideRuleIds: [`${rule.id}:TX`],
          },
        });
        await ban(s, s.pB.id);
        await run(s);
        const before = await picture(s);
        await restore(s).catch(() => undefined);
        expect(await picture(s)).toEqual(before); // asked before any write
        const shown = await answered(s); // at 06e84ec305: B, A+B, B, A+B, for ever
        expect(shown.length).toBeLessThanOrEqual(2);
        expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "CONFIRMED" });
        expect([await onHand(s.pA.id), await onHand(s.pB.id)]).toEqual([90, 95]);
      }, 120_000);

      it("a banned line not on the invoice and another on it: one question for both", async () => {
        const s = await seed({ withB: true, shipped: false });
        await inTexas(s);
        await h.prisma.invoiceItem.deleteMany({ where: { orderItemId: s.lineB.id } });
        await h.prisma.invoice.update({
          where: { id: s.invoice.id },
          data: { subtotal: 50, total: 50 },
        });
        await h.prisma.orderItem.update({ where: { id: s.lineB.id }, data: { invoicedQty: 0 } });
        const rule = await ban(s, s.pA.id);
        await ban(s, s.pB.id);
        await h.prisma.orderItem.update({
          where: { id: s.lineA.id },
          data: {
            restrictionOverrideReason: "Licensed since",
            restrictionOverrideBy: s.principal.sub,
            restrictionOverrideAt: new Date(),
            restrictionOverrideRuleIds: [`${rule.id}:TX`],
          },
        });
        await run(s);
        expect(await answered(s)).toEqual([["A", "B"]]);
        expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "CONFIRMED" });
      }, 120_000);

      it("a banned line struck off before the void is not asked about: it stays struck off", async () => {
        const s = await seed({ withB: true });
        await inTexas(s);
        await h.prisma.invoiceItem.deleteMany({ where: { orderItemId: s.lineB.id } });
        await h.prisma.orderItem.update({
          where: { id: s.lineB.id },
          data: { status: "CANCELLED", qty: 0, deliveredQty: 0, invoicedQty: 0, subtotal: 0 },
        });
        await h.prisma.deliveryMutation.deleteMany({ where: { orderItemId: s.lineB.id } });
        await ban(s, s.pB.id);
        const before = await picture(s);
        await run(s, answer(s, "CAME_BACK"));
        expect(await answered(s)).toEqual([]); // at 06e84ec305: asked for B
        expect(await picture(s)).toEqual({ ...before, invoice: "DRAFT" });
      }, 120_000);
    });

    it("a restricted item: asked once, before any write; one answer covers the order and the invoice", async () => {
      const s = await seed();
      await run(s, answer(s, "CAME_BACK"));
      const gate = (kind: string) => async (a: any) => {
        const warningHash = `${kind}:${a.lines.map((l: any) => l.lineKey).join()}`;
        const reasons = a.ack?.restrictionOverrides ?? [];
        const said = a.lines.every((l: any) => reasons.some((o: any) => o.lineKey === l.lineKey));
        if (a.ack?.warningHash === warningHash && said) return undefined;
        throw new ConflictException({ code: "RESTRICTION_WARNING", warningHash, lines: a.lines });
      };
      const onOrder = jest
        .spyOn((h.orders as any).sellingRestrictions, "assertLinesSellable")
        .mockImplementation(gate("order") as any);
      const onInvoice = jest
        .spyOn((h.invoicesService as any).sellingRestrictions, "assertLinesSellable")
        .mockImplementation(gate("invoice") as any);
      try {
        const before = await picture(s);
        const asked = await restore(s).catch((e) => e.getResponse());
        expect(asked).toMatchObject({
          code: "RESTRICTION_WARNING",
          lines: [{ lineKey: `l:${s.lineA.id}` }],
        });
        expect(await picture(s)).toEqual(before);
        await restore(s, {
          warningHash: asked.warningHash,
          restrictionOverrides: [{ lineKey: `l:${s.lineA.id}`, reason: "Licensed since" }],
        });
        expect(await stateOf(s)).toEqual({ invoice: "DRAFT", order: "DELIVERED" });
      } finally {
        onOrder.mockRestore();
        onInvoice.mockRestore();
      }
    }, 90_000);

    describe("W-3998: the first Send after Unvoid puts the money back on the invoice", () => {
      type Doc = { s: Seeded; id: string };
      const sum = (ns: unknown[]) =>
        Math.round(ns.reduce<number>((a, n) => a + Number(n), 0) * 100) / 100;
      /** Status, due, free credit, the invoice's live money rows. */
      const money = async ({ s, id }: Doc) => {
        const inv = await h.prisma.invoice.findUniqueOrThrow({
          where: { id },
          include: { payments: true },
        });
        const rows = inv.payments.filter((p) => p.status === "PAID" && Number(p.amount) > 0);
        const credit = await h.prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });
        return [
          inv.status,
          Number(inv.total) - sum(rows.map((p) => p.amount)),
          sum(credit.map((c) => c.balance)),
          rows.length,
        ];
      };
      const memoNow = async (id: string) => {
        const m = await h.prisma.creditNote.findUniqueOrThrow({ where: { id } });
        return [m.status, Number(m.amount), Number(m.amountUsed)];
      };
      const send = async ({ s, id }: Doc) => {
        await as(s, () => h.invoicesService.send(id, { principal: s.principal }));
        await ownStockAgrees(s);
      };
      const email = async ({ s, id }: Doc) => {
        const pdf = (h.invoicesService as any).pdfService.getOrGenerate as jest.Mock;
        pdf.mockClear();
        await as(s, () =>
          h.invoicesService.sendEmail(id, "buyer@example.invalid", "final", s.principal.sub),
        );
        await ownStockAgrees(s);
        const { model } = pdf.mock.calls[0][1];
        const paid = model.payments.filter((p: any) => p.status === "PAID");
        return Number(model.total) - sum(paid.map((p: any) => p.amount)); // the due the customer's PDF shows
      };
      const unvoidPlain = ({ s, id }: Doc): Promise<any> =>
        as(s, () => h.invoicesService.unvoidInvoice(id, s.principal));
      const voidPlain = ({ s, id }: Doc) =>
        as(s, () =>
          h.invoicesService.voidInvoice(id, s.principal as any, { reason: "typo" } as any),
        );
      /** The draft's lines typed again, `qty` and `unitPrice` by line name; unnamed ones as they are. */
      const edit = async (
        { s, id }: Doc,
        to: Record<string, { qty?: number; unitPrice?: number }> = {},
      ) => {
        const page: any = await as(s, () => h.invoicesService.findOne(id, s.principal));
        const items = page.items.map((i: any) => ({
          id: i.id,
          orderItemId: i.orderItemId ?? undefined,
          productId: i.productId,
          description: i.description,
          qty: Number(i.qty),
          unitPrice: Number(i.unitPrice),
          ...to[i.productId === s.pA.id ? "A" : "B"],
        }));
        const dto = {
          items,
          expectedUpdatedAt: page.updatedAt.toISOString(),
          ...(page.orderRevisionNumber != null && {
            expectedOrderRevisionNumber: page.orderRevisionNumber,
          }),
        };
        await as(s, () => h.invoicesService.update(id, dto as any, s.principal));
      };
      const sale = async (opts: Parameters<typeof seed>[0] = {}) => {
        const s = await seed({ priceA: 50, ...opts });
        return { s, id: s.invoice.id };
      };
      const CASH = { paid: 300, pays: [{ amount: 200 }] };
      const voidSale = async ({ s }: Doc) => run(s, await takeBack(s));
      const other = async (s: Seeded, total = 1000) =>
        h.prisma.invoice.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            invoiceNumber: `INV-O-${randomUUID().slice(0, 8)}`,
            status: "SENT",
            subtotal: total,
            total,
          },
        });
      const memoOf = async (s: Seeded, data: object, used?: { on: string; amount: number }) => {
        const cn = await h.prisma.creditNote.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            creditNoteNumber: `CM-W3998-${randomUUID().slice(0, 8)}`,
            amount: 100,
            amountUsed: 0,
            status: "ISSUED",
            reason: "OTHER",
            ...data,
          } as any,
        });
        if (used) await applyMemo(s, cn.id, used.on, used.amount);
        return cn.id;
      };
      const applyMemo = (s: Seeded, memoId: string, invoiceId: string, amount: number) =>
        as(s, () =>
          (h.invoicesService as any).creditNotes.applyToInvoice(
            memoId,
            invoiceId,
            recorderOf(s.principal, "STAFF"),
            amount,
          ),
        );
      /** Part of a credit spent on another invoice, by the real writers. */
      const spend = async (s: Seeded, amount: number, first = 300, total = 1000) => {
        const on = await other(s, total);
        const c = await h.prisma.advancePayment.findFirstOrThrow({
          where: { tenantId: s.tenantId, amount: first },
        });
        await as(s, () =>
          h.prisma.tenantTransaction(async (tx: any) => {
            const row = await createPaymentRowInTx(
              tx,
              { invoiceId: on.id, amount, method: "ADVANCE", advancePaymentId: c.id },
              recorderOf(s.principal, "STAFF"),
            );
            await debitAdvanceBalanceInTx(tx, c.id, amount, {
              refs: [
                { type: "Invoice", id: on.id },
                { type: "InvoicePayment", id: row.id },
              ],
            });
          }),
        );
        return { s, id: on.id };
      };
      const olderCredit = async ({ s, id }: Doc, amount: number) => {
        const c = await h.prisma.advancePayment.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            amount,
            balance: 0,
            method: "CASH",
          } as any,
        });
        await h.prisma.invoicePayment.create({
          data: {
            tenantId: s.tenantId,
            invoiceId: id,
            amount,
            method: "ADVANCE",
            status: "PAID",
            advancePaymentId: c.id,
          } as any,
        });
      };
      const newCustomer = async (s: Seeded) => {
        const user = await h.prisma.user.create({
          data: {
            email: `m-${s.tenantId}@example.invalid`,
            username: `m-${s.tenantId}`,
            role: "CUSTOMER",
            tenantId: s.tenantId,
          },
        });
        return h.prisma.customer.create({
          data: {
            userId: user.id,
            businessName: "Acme New",
            contactName: "Tester",
            tenantId: s.tenantId,
          },
        });
      };
      const words = (out: any) => unvoidedNote(out, (n) => `$${n.toFixed(2)}`);

      it.each([["Mark as sent"], ["Email"]])(
        "cash 300 + 200, %s: Paid, credit 0.00, two rows; twice round, and a plain Save and a second Send move nothing",
        async (door) => {
          const d = await sale(CASH);
          for (const round of [1, 2]) {
            /* eslint-disable no-await-in-loop -- the second void starts where the first round ended */
            await voidSale(d);
            const out = await restore(d.s);
            expect([round, await money(d)]).toEqual([round, ["DRAFT", 500, 500, 0]]);
            expect(words(out)).toContain(
              "$500.00 of the customer's credit goes back on the invoice when you send it, unless you take a payment or lower it first.",
            );
            await saveMovesNothing(d.s);
            if (door === "Email") expect([round, await email(d)]).toEqual([round, 0]);
            else await send(d);
            expect([round, await money(d)]).toEqual([round, ["PAID", 0, 0, 2]]);
            await saveMovesNothing(d.s);
            await send(d);
            expect([round, await money(d)]).toEqual([round, ["PAID", 0, 0, 2]]);
            /* eslint-enable no-await-in-loop */
          }
          expect(await h.prisma.advancePayment.count({ where: { tenantId: d.s.tenantId } })).toBe(
            2,
          );
        },
        240_000,
      );

      /** One press on the invoice page: the page's own read, then the button it shows with the body it posts. */
      const press = async ({ s, id }: Doc, mail: boolean) => {
        const page: any = await as(s, () => h.invoicesService.findOne(id, s.principal));
        const at = page.updatedAt.toISOString();
        if (page.issueSaleOffered) {
          const body = {
            expectedUpdatedAt: at,
            expectedOrderRevisionNumber: page.orderRevisionNumber,
          };
          const door = new InvoiceIssueSaleController(h.orders);
          await as(s, () => door.issueSale(id, body as any, s.principal));
          return "Issue invoice (sale)";
        }
        if (page.sendLocked) return "locked";
        const door = new InvoicesController(
          h.invoicesService,
          ...([] as unknown as [any, any, any, any, any]),
        );
        if (!mail) await as(s, () => door.send(id, s.principal, at));
        else {
          const body = {
            variant: page.pdfVariant,
            expectedUpdatedAt: at,
            shownLastSentAt: page.sendState.lastSentAt,
          };
          await as(s, () => door.sendEmail(id, body, s.principal));
        }
        return mail ? "Email" : "Issue invoice";
      };

      // the page shows no Send while the order waits for delivery, before and after this change
      it.each<[string, boolean, boolean, boolean, string[]]>([
        ["a delivered order, Issue invoice", true, false, false, ["Issue invoice"]],
        ["a delivered order, Email", true, false, true, ["Email"]],
        ["a delivered sale that began as an invoice", true, true, false, ["Issue invoice (sale)"]],
        ["an order not delivered, Issue invoice", false, false, false, ["locked", "Issue invoice"]],
        ["an order not delivered, Email", false, false, true, ["locked", "Email"]],
        [
          "a sale not delivered that began as an invoice",
          false,
          true,
          false,
          ["locked", "Issue invoice (sale)"],
        ],
      ])(
        "what the page posts at the first Send, %s: Paid, credit 0.00",
        async (_n, shipped, invoiceFirst, mail, buttons) => {
          const d = await sale({ ...CASH, shipped });
          await h.prisma.customer.update({
            where: { id: d.s.customerId },
            data: { email: "buyer@example.com" },
          });
          if (invoiceFirst) {
            await h.prisma.order.update({
              where: { id: d.s.order.id },
              data: { idempotencyKey: `w3998-${randomUUID()}` },
            });
            await h.prisma.auditLog.create({
              data: {
                tenantId: d.s.tenantId,
                action: "order.invoice-first-draft",
                entityType: "Order",
                entityId: d.s.order.id,
              } as any,
            });
          }
          await run(d.s, await takeBack(d.s, shipped ? "CAME_BACK" : null));
          await restore(d.s);
          const pressed = [await press(d, mail)];
          if (!shipped) {
            expect(await money(d)).toEqual(["DRAFT", 500, 500, 0]);
            const status = invoiceFirst ? "PENDING" : "DELIVERED";
            await as(d.s, () =>
              h.orders.changeStatus(d.s.order.id, { status, reason: "typo" } as any, d.s.principal),
            );
            pressed.push(await press(d, mail));
          }
          await ownStockAgrees(d.s);
          expect([pressed, await money(d)]).toEqual([buttons, ["PAID", 0, 0, 2]]);
        },
        120_000,
      );

      it.each<[string, Parameters<typeof seed>[0], unknown[]]>([
        [
          "a card 500.00",
          { paid: 0, pays: [{ amount: 500, method: "CREDIT_CARD" }] },
          ["PAID", 0, 0, 1],
        ],
        ["part paid 200.00", { paid: 200 }, ["PARTIAL", 300, 0, 1]],
      ])(
        "%s",
        async (_n, opts, right) => {
          const d = await sale(opts);
          await voidSale(d);
          await restore(d.s);
          await send(d);
          expect(await money(d)).toEqual(right);
        },
        120_000,
      );

      it.each<[string, number[], unknown[], string]>([
        [
          "120.00 used elsewhere",
          [120],
          ["PARTIAL", 120, 0, 2],
          "$380.00 of the customer's credit goes back on the invoice when you send it, unless you take a payment or lower it first. $120.00 was used or paid out since.",
        ],
        [
          "all used elsewhere",
          [300, 200],
          ["SENT", 500, 0, 0],
          "$500.00 was used or paid out since.",
        ],
      ])(
        "%s since: the other invoice keeps it",
        async (_n, spent, right, said) => {
          const d = await sale(CASH);
          await voidSale(d);
          const on: Doc[] = [];
          for (const [i, n] of spent.entries()) on.push(await spend(d.s, n, [300, 200][i])); // eslint-disable-line no-await-in-loop
          expect(words(await restore(d.s))).toContain(said);
          await send(d);
          expect(await money(d)).toEqual(right);
          for (const [i, o] of on.entries()) expect((await money(o))[1]).toBe(1000 - spent[i]); // eslint-disable-line no-await-in-loop
        },
        120_000,
      );

      it.each<[string, number, unknown[], unknown[]]>([
        ["nothing of it spent", 0, ["PARTIAL", 400, 0, 1], ["APPLIED", 100, 100]],
        ["70.00 of it spent since", 70, ["PARTIAL", 470, 0, 1], ["APPLIED", 100, 100]],
      ])(
        "an older memo paid 100.00 here, %s",
        async (_n, spent, right, memo) => {
          const d = await sale();
          const cn = await memoOf(d.s, {}, { on: d.id, amount: 100 });
          await run(d.s, answer(d.s, "CAME_BACK"));
          await restore(d.s);
          if (spent) await applyMemo(d.s, cn, (await other(d.s)).id, spent);
          await send(d);
          expect([await money(d), await memoNow(cn)]).toEqual([right, memo]);
        },
        120_000,
      );

      it("older credit paid 100.00 here, cash 400.00: both back, one figure in the message", async () => {
        const d = await sale({ paid: 400 });
        await olderCredit(d, 100);
        await voidSale(d);
        expect(words(await restore(d.s))).toContain(
          "$500.00 of the customer's credit goes back on the invoice when you send it, unless you take a payment or lower it first.",
        );
        await send(d);
        expect(await money(d)).toEqual(["PAID", 0, 0, 2]);
      }, 120_000);

      it.each<[string, boolean, unknown[], unknown[]]>([
        ["used here", true, ["PARTIAL", 400, 0, 1], ["APPLIED", 100, 100]],
        ["never used", false, ["SENT", 500, 0, 0], ["ISSUED", 100, 0]],
      ])(
        "the sale's own memo, %s",
        async (_n, used, right, memo) => {
          const d = await sale();
          const on = used ? { on: d.id, amount: 100 } : undefined;
          const cn = await memoOf(d.s, { invoiceId: d.id }, on);
          await run(d.s, answer(d.s, "CAME_BACK"));
          await restore(d.s);
          expect((await memoNow(cn))[0]).toBe("ISSUED");
          await send(d);
          expect([await money(d), await memoNow(cn)]).toEqual([right, memo]);
        },
        120_000,
      );

      it.each<[string, number, unknown[]]>([
        ["raised to 600.00", 60, ["PARTIAL", 100, 0, 2]],
        ["lowered to 400.00", 40, ["PAID", 0, 100, 2]],
      ])(
        "a paid sale %s on the draft",
        async (_n, unitPrice, right) => {
          const d = await sale(CASH);
          await voidSale(d);
          await restore(d.s);
          await edit(d, { A: { unitPrice } });
          await send(d);
          expect(await money(d)).toEqual(right);
        },
        120_000,
      );

      it("still a draft: the credit stays the customer's, and the draft is not deleted, as before", async () => {
        const d = await sale(CASH);
        await voidSale(d);
        await restore(d.s);
        expect(await money(d)).toEqual(["DRAFT", 500, 500, 0]);
        await expect(
          as(d.s, () => h.invoicesService.deleteInvoice(d.id, d.s.principal)),
        ).rejects.toThrow("This invoice has payment history");
        expect((await credits(d.s)).map((c) => c.balance)).toEqual([300, 200]);
      }, 120_000);

      it("the customer changed while void: the money stays with the earlier one, and it says so", async () => {
        const d = await sale(CASH);
        await voidSale(d);
        const next = await newCustomer(d.s);
        for (const model of ["order", "invoice"] as const)
          // eslint-disable-next-line no-await-in-loop
          await (h.prisma[model] as any).updateMany({
            where: { id: { in: [d.id, d.s.order.id] } },
            data: { customerId: next.id },
          });
        expect(words(await restore(d.s))).toContain(
          "$500.00 stays as credit with the earlier customer.",
        );
        await send(d);
        expect(await money(d)).toEqual(["SENT", 500, 500, 0]);
      }, 120_000);

      it("the first check bounces after the money is back: 500.00 due, credit 0.00", async () => {
        const d = await sale({ paid: 0, pays: [{ amount: 500, method: "CHECK" }] });
        const [pay] = await payRows(d.s);
        await h.prisma.invoicePayment.update({
          where: { id: pay.id },
          data: { checkStatus: "DEPOSITED" } as any,
        });
        await voidSale(d);
        await restore(d.s);
        await send(d);
        expect(await money(d)).toEqual(["PAID", 0, 0, 1]);
        await as(d.s, () =>
          h.invoicesService.setCheckStatus(
            d.id,
            pay.id,
            { status: "BOUNCED" } as any,
            d.s.principal as any,
          ),
        );
        expect((await money(d)).slice(0, 3)).toEqual(["SENT", 500, 0]);
      }, 120_000);

      it("a plain office cancel, no void record, a memo used: 400.00 due", async () => {
        const d = await sale({ shipped: false });
        const cn = await memoOf(d.s, {}, { on: d.id, amount: 100 });
        await setStatus(d.s, "CANCELLED");
        await restore(d.s);
        await setStatus(d.s, "CONFIRMED");
        await setStatus(d.s, "DELIVERED");
        await send(d);
        expect([await money(d), await memoNow(cn)]).toEqual([
          ["PARTIAL", 400, 0, 1],
          ["APPLIED", 100, 100],
        ]);
      }, 120_000);

      it("two Sends at once, and a Send beside another use of the same credit: each dollar once", async () => {
        const d = await sale(CASH);
        await voidSale(d);
        await restore(d.s);
        await Promise.all([send(d), send(d)]);
        expect(await money(d)).toEqual(["PAID", 0, 0, 2]);
        await voidSale(d);
        await restore(d.s);
        const [sent, spent] = await Promise.allSettled([send(d), spend(d.s, 120)]);
        expect(sent.status).toBe("fulfilled");
        const due = spent.status === "fulfilled" ? 120 : 0;
        expect((await money(d)).slice(1, 3)).toEqual([due, 0]);
      }, 180_000);

      it("a write of the Send that fails leaves nothing", async () => {
        const d = await sale(CASH);
        const cn = await memoOf(d.s, { invoiceId: d.id });
        await voidSale(d);
        await restore(d.s);
        const before = [await money(d), await memoNow(cn)];
        const audit = () => h.prisma.auditLog.count({ where: { tenantId: d.s.tenantId } });
        const rows = await audit();
        const engine = (h.invoicesService as any).commissionEngine; // the last step of the Send's transaction
        engine.syncInvoiceCommissionSafe.mockRejectedValueOnce(new Error("stop here"));
        await expect(send(d)).rejects.toThrow("stop here");
        expect([[await money(d), await memoNow(cn)], await audit()]).toEqual([before, rows]);
      }, 120_000);

      it("commission 25.00 already paid out: payable again once after Send", async () => {
        const d = await sale({ paid: 500 });
        const { tenantId, customerId } = d.s;
        const engine: any = (((await returnsServices()).inline as any).creditNotes as any)
          .commissionEngine;
        const flag = engine.entitlements.hasFlag as jest.Mock;
        flag.mockResolvedValue(true);
        const fake = (h.invoicesService as any).commissionEngine;
        (h.invoicesService as any).commissionEngine = engine;
        try {
          const since = new Date("2020-01-01T00:00:00.000Z");
          const agent = await h.prisma.salesAgent.create({
            data: { name: "acme agent", tenantId },
          });
          await h.prisma.salesAgentRate.create({
            data: { agentId: agent.id, ratePct: 5, effectiveFrom: since, tenantId },
          });
          await h.prisma.agentAssignment.create({
            data: { customerId, agentId: agent.id, effectiveFrom: since, tenantId },
          });
          await h.prisma.order.update({
            where: { id: d.s.order.id },
            data: { orderDate: new Date() },
          });
          await as(d.s, () => engine.syncInvoiceCommission(d.id));
          // what the invoice pays the agent, and how much of it the next statement still owes
          const agentGets = async () => {
            const a = await h.prisma.commissionAccrual.findFirstOrThrow({
              where: { tenantId },
              include: { adjustments: true },
            });
            const moved = sum(a.adjustments.map((x) => x.amount));
            return [
              Number(a.payableAmount),
              Number(a.payableAmount) - Number(a.claimedAmount) - moved,
            ];
          };
          expect(await agentGets()).toEqual([25, 25]);
          await h.prisma.commissionAccrual.updateMany({
            where: { tenantId },
            data: { claimedAmount: 25 },
          });
          await voidSale(d);
          expect(await agentGets()).toEqual([0, 0]);
          await restore(d.s);
          for (const _again of [1, 2]) {
            await send(d); // eslint-disable-line no-await-in-loop
            expect(await agentGets()).toEqual([25, 25]); // eslint-disable-line no-await-in-loop
          }
        } finally {
          flag.mockResolvedValue(false);
          (h.invoicesService as any).commissionEngine = fake;
          for (const model of [
            "commissionAdjustment",
            "commissionAccrual",
            "agentAssignment",
            "salesAgentRate",
            "salesAgent",
          ])
            await (h.prisma as any)[model].deleteMany({ where: { tenantId } }); // eslint-disable-line no-await-in-loop
        }
      }, 120_000);

      describe("only what the void took goes back, and a newer choice wins", () => {
        const NO_MONEY = { goesBack: 0, usedElsewhere: 0, withEarlierCustomer: 0 };
        /** The order saved with A at another price, by the real order edit. */
        const orderEdit = (s: Seeded, unitPrice: number) =>
          as(s, () =>
            h.orders.updateOrderItems(
              s.order.id,
              { items: [{ id: s.lineA.id, productId: s.pA.id, qty: 10, unitPrice }] } as any,
              s.principal,
            ),
          );
        const back = async (d: Doc) => {
          await run(d.s, answer(d.s, "CAME_BACK"));
          return restore(d.s);
        };
        const memos = () => (h.invoicesService as any).creditNotes;
        const olderPaid = async () => {
          const d = await sale();
          await olderCredit(d, 500);
          await h.prisma.invoice.update({ where: { id: d.id }, data: { status: "PAID" } });
          await orderEdit(d.s, 40);
          expect(await money(d)).toEqual(["PAID", 0, 100, 1]);
          return d;
        };

        it("row 1: older credit, 100.00 given back by an order edit, raised again on the draft: 100.00 due", async () => {
          const d = await olderPaid();
          await back(d);
          await edit(d, { A: { unitPrice: 50 } });
          await send(d);
          expect(await money(d)).toEqual(["PARTIAL", 100, 100, 1]);
        }, 120_000);

        it("row 2: not raised, that 100.00 spent elsewhere before the void: Paid, nothing said of it", async () => {
          const d = await olderPaid();
          await spend(d.s, 100, 500);
          expect((await back(d)).credit).toMatchObject({ ...NO_MONEY, goesBack: 400 });
          await send(d);
          expect(await money(d)).toEqual(["PAID", 0, 0, 1]);
        }, 120_000);

        it("row 3: paid 500.00, cut to 400.00, raised again: 100.00 due; with no record of the void nothing goes back", async () => {
          for (const record of [true, false]) {
            /* eslint-disable no-await-in-loop -- two sales, one after the other */
            const d = await sale({ paid: 500 });
            await orderEdit(d.s, 40);
            expect(await money(d)).toEqual(["PAID", 0, 100, 1]);
            await voidSale(d);
            if (!record)
              await h.prisma.auditLog.updateMany({
                where: { entityId: d.s.order.id, action: "order.cancelled" },
                data: { meta: { fromStatus: "DELIVERED" } },
              });
            const out = await restore(d.s);
            expect(out.credit).toMatchObject({ ...NO_MONEY, goesBack: record ? 400 : 0 });
            if (!record) {
              await setStatus(d.s, "CONFIRMED");
              await setStatus(d.s, "DELIVERED");
            }
            await edit(d, { A: { unitPrice: 50 } });
            await send(d);
            expect([record, await money(d)]).toEqual([
              record,
              record ? ["PARTIAL", 100, 100, 1] : ["SENT", 500, 500, 0],
            ]);
            /* eslint-enable no-await-in-loop */
          }
        }, 180_000);

        it.each([
          ["billed after", false, 500, 400],
          ["cancelled before", true, 400, null],
        ])(
          "row 4: the freed memo chosen on order B, B %s A is sent",
          async (_n, cancelled, dueA, dueB) => {
            const d = await sale();
            const cn = await memoOf(d.s, {}, { on: d.id, amount: 100 });
            await back(d);
            const { tenantId, customerId } = d.s;
            const b = await h.prisma.order.create({
              data: {
                tenantId,
                customerId,
                status: "CONFIRMED",
                subtotal: 500,
                total: 500,
              },
            });
            await h.prisma.orderItem.create({
              data: {
                tenantId,
                orderId: b.id,
                productId: d.s.pA.id,
                qty: 10,
                unitPrice: 50,
                subtotal: 500,
              },
            });
            const onB = { ...d, s: { ...d.s, order: b } as unknown as Seeded };
            await as(d.s, () =>
              h.prisma.tenantTransaction((tx: any) =>
                memos().syncOrderCreditSelections(tx, b.id, customerId, [{ creditNoteId: cn }]),
              ),
            );
            if (cancelled) await setStatus(onB.s, "CANCELLED");
            await send(d);
            expect((await money(d))[1]).toBe(dueA);
            if (dueB === null) return;
            await as(d.s, () => h.invoicesService.createInvoiceFromOrder(b.id, undefined as any));
            await as(d.s, () =>
              h.prisma.tenantTransaction((tx: any) => memos().settleOrderCreditsInTx(tx, b.id)),
            );
            const bill = await h.prisma.invoice.findFirstOrThrow({ where: { orderId: b.id } });
            expect((await money({ s: d.s, id: bill.id }))[1]).toBe(dueB);
          },
          120_000,
        );

        it.each<[string, boolean, unknown[], unknown[]]>([
          ["after the void", false, ["SENT", 500, 0, 0], ["ISSUED", 100, 0]],
          ["before it, used here by hand", true, ["PARTIAL", 400, 0, 1], ["APPLIED", 100, 100]],
        ])(
          "row 5: a memo set to keep out of automatic credit %s",
          async (_n, before, right, memo) => {
            const d = await sale();
            const cn = await memoOf(d.s, {});
            const keepOut = () =>
              as(d.s, () => memos().setAutoApplyExcluded(cn, true, d.s.principal.sub));
            if (before) await keepOut();
            await applyMemo(d.s, cn, d.id, 100);
            await back(d);
            if (!before) await keepOut();
            await send(d);
            expect([await money(d), await memoNow(cn)]).toEqual([right, memo]);
          },
          120_000,
        );

        it.each<[string, boolean, unknown[]]>([
          ["while it was on A", true, ["PARTIAL", 400, 0, 1]],
          ["between the void and the Send", false, ["SENT", 500, 0, 0]],
        ])(
          "row 6: the memo expired %s",
          async (_n, before, right) => {
            const d = await sale();
            const cn = await memoOf(d.s, {}, { on: d.id, amount: 100 });
            const expire = () =>
              h.prisma.creditNote.update({
                where: { id: cn },
                data: { expiresAt: new Date(Date.now() - 86_400_000) },
              });
            if (before) await expire();
            await back(d);
            if (!before) await expire();
            await send(d);
            expect(await money(d)).toEqual(right);
          },
          120_000,
        );

        it("row 7: one credit of 100.00 paid A, then B, both voided and both sent: 900.00 due in all", async () => {
          const d = await sale();
          await olderCredit(d, 100);
          await run(d.s, answer(d.s, "CAME_BACK"));
          const b = await spend(d.s, 100, 100, 500);
          await voidPlain(b);
          await restore(d.s);
          await unvoidPlain(b);
          await send(d);
          await send(b);
          expect([await money(d), await money(b)]).toEqual([
            ["PARTIAL", 400, 0, 1],
            ["SENT", 500, 0, 0],
          ]);
        }, 120_000);

        it("row 8: the freed 100.00 paid out to the customer: 500.00 due", async () => {
          const d = await sale();
          await olderCredit(d, 100);
          await back(d);
          const { tenantId, customerId } = d.s;
          const credit = await h.prisma.advancePayment.findFirstOrThrow({ where: { tenantId } });
          await as(d.s, () =>
            recordRefund(h.prisma, {
              tenantId,
              customerId,
              sourceKind: "ADVANCE",
              sourceId: credit.id,
              amount: 100,
              tender: "CHECK",
              reference: "1042",
              reason: "Customer left the trade",
              registerKey: null,
              idempotencyKey: randomUUID(),
              requestedById: d.s.principal.sub,
              threshold: 0,
              selfApprove: true,
            }),
          );
          await send(d);
          expect(await money(d)).toEqual(["SENT", 500, 0, 0]);
          await h.prisma.customerRefund.deleteMany({ where: { tenantId } });
        }, 120_000);

        it("row 9: the customer merged into another between the void and the Send: 400.00 due on the kept one", async () => {
          const d = await sale();
          const cn = await memoOf(d.s, {}, { on: d.id, amount: 100 });
          await back(d);
          const kept = await newCustomer(d.s);
          const customers = Object.assign(Object.create(CustomersService.prototype), {
            prisma: h.prisma,
            logger: new Logger("w3998-merge"),
            policies: new PolicyService(h.prisma as never),
            entitlements: { hasFlag: async () => true },
          });
          await as(d.s, () => customers.mergeCustomers(kept.id, d.s.customerId));
          await send(d);
          const { customerId } = await h.prisma.invoice.findUniqueOrThrow({ where: { id: d.id } });
          expect([customerId, await money(d), await memoNow(cn)]).toEqual([
            kept.id,
            ["PARTIAL", 400, 0, 1],
            ["APPLIED", 100, 100],
          ]);
        }, 120_000);
      });

      describe("an invoice without an order: its own memo", () => {
        /** A sent invoice of 10 x 50.00 (and 0 or more of B at 50.00) with a 100.00 memo for 2 of A. */
        const plain = async (memo: object = {}, used?: "here" | "elsewhere") => {
          const s = await seed({ priceA: 50 });
          const line = (productId: string, description: string, qty: number) => ({
            tenantId: s.tenantId,
            productId,
            description,
            qty,
            unitPrice: 50,
            subtotal: qty * 50,
          });
          const invoice = await h.prisma.invoice.create({
            data: {
              tenantId: s.tenantId,
              customerId: s.customerId,
              invoiceNumber: `INV-P-${randomUUID().slice(0, 8)}`,
              status: "SENT",
              subtotal: 550,
              total: 550,
              items: { create: [line(s.pA.id, "A", 10), line(s.pB.id, "B", 1)] } as any,
            },
            include: { items: true },
          });
          const on = {
            here: invoice.id,
            elsewhere: used === "elsewhere" ? (await other(s)).id : "",
          };
          const cn = await memoOf(
            s,
            { invoiceId: invoice.id, ...memo },
            used && { on: on[used], amount: used === "here" ? 100 : 40 },
          );
          await h.prisma.creditNoteItem.create({
            data: {
              tenantId: s.tenantId,
              creditNoteId: cn,
              invoiceItemId: invoice.items.find((i) => i.productId === s.pA.id)!.id,
              qty: 2,
              amount: 100,
            } as any,
          });
          return { s, id: invoice.id, cn };
        };
        const COMES = "comes back when you send the invoice, unless you lower it first.";

        it.each<[string, "here" | "elsewhere" | undefined, unknown[], unknown[], string]>([
          ["unused", undefined, ["SENT", 550, 0, 0], ["ISSUED", 100, 0], "$100.00"],
          ["40.00 used elsewhere", "elsewhere", ["SENT", 550, 0, 0], ["ISSUED", 100, 40], "$60.00"],
          ["used here", "here", ["PARTIAL", 450, 0, 1], ["APPLIED", 100, 100], "$100.00"],
        ])(
          "%s: void on the draft, back at Send, twice round",
          async (_n, used, right, memo, amount) => {
            const d = await plain({}, used);
            const taken = used === "elsewhere" ? ["APPLIED", 40, 40] : ["VOID", 100, 0];
            for (const round of [1, 2]) {
              /* eslint-disable no-await-in-loop -- the second void starts where the first round ended */
              await voidPlain(d);
              expect(words(await unvoidPlain(d))).toBe(`${amount} of credit memos ${COMES}`);
              expect([round, await memoNow(d.cn)]).toEqual([round, taken]);
              await edit(d); // a plain Save
              expect([round, await memoNow(d.cn)]).toEqual([round, taken]);
              await send(d);
              expect([round, await money(d), await memoNow(d.cn)]).toEqual([round, right, memo]);
              await send(d);
              expect([round, await money(d), await memoNow(d.cn)]).toEqual([round, right, memo]);
              /* eslint-enable no-await-in-loop */
            }
          },
          180_000,
        );

        it("by Email: the PDF and the saved invoice show the same due", async () => {
          const d = await plain({}, "here");
          await voidPlain(d);
          await unvoidPlain(d);
          expect(await email(d)).toBe(450);
          expect([await money(d), await memoNow(d.cn)]).toEqual([
            ["PARTIAL", 450, 0, 1],
            ["APPLIED", 100, 100],
          ]);
        }, 120_000);

        it.each<[string, Parameters<typeof edit>[1], number]>([
          ["A 10 to 8", { A: { qty: 8 } }, 450],
          ["A 10 to 8 and 100.00 of B added", { A: { qty: 8 }, B: { qty: 3 } }, 550],
        ])(
          "%s: the same goods never come off twice, the memo stays void",
          async (_n, to, due) => {
            const d = await plain();
            await voidPlain(d);
            await unvoidPlain(d);
            await edit(d, to);
            await send(d);
            expect([await money(d), await memoNow(d.cn)]).toEqual([
              ["SENT", due, 0, 0],
              ["VOID", 100, 0],
            ]);
          },
          120_000,
        );

        it("void, Unvoid, void, Unvoid, Send: the memo is back; with A lowered between, it isn't", async () => {
          for (const lowered of [false, true]) {
            /* eslint-disable no-await-in-loop -- two invoices, one after the other */
            const d = await plain();
            await voidPlain(d);
            await unvoidPlain(d);
            if (lowered) await edit(d, { A: { qty: 8 } });
            await voidPlain(d);
            const said = words(await unvoidPlain(d));
            expect(said).toContain(lowered ? "didn't come back" : COMES);
            await send(d);
            expect([lowered, (await memoNow(d.cn))[0]]).toEqual([
              lowered,
              lowered ? "VOID" : "ISSUED",
            ]);
            /* eslint-enable no-await-in-loop */
          }
        }, 180_000);

        it("taken off by hand after Send, back to draft, Send: it stays off", async () => {
          const d = await plain({}, "here");
          await olderCredit(d, 200);
          await voidPlain(d);
          expect(words(await unvoidPlain(d))).toContain(
            "$200.00 of the customer's credit goes back",
          );
          await send(d);
          expect(await money(d)).toEqual(["PARTIAL", 250, 0, 2]);
          const { creditNotes } = h.invoicesService as any;
          await as(d.s, () => creditNotes.unapplyFromInvoice(d.cn, d.id, d.s.principal.sub));
          const row = await h.prisma.invoicePayment.findFirstOrThrow({
            where: { invoiceId: d.id, method: "ADVANCE", status: "PAID" },
          });
          const why = { reason: "wrong invoice" } as any;
          await as(d.s, () =>
            h.invoicesService.deletePayment(d.id, row.id, d.s.principal as any, why),
          );
          expect((await money(d)).slice(1, 3)).toEqual([550, 200]);
          await as(d.s, () => h.invoicesService.revertInvoiceToDraft(d.id, d.s.principal));
          await send(d);
          expect([await money(d), await memoNow(d.cn)]).toEqual([
            ["SENT", 550, 200, 0],
            ["ISSUED", 100, 0],
          ]);
        }, 120_000);

        it("unvoided before this change (no lines on its row): the memo stays void", async () => {
          const d = await plain();
          await voidPlain(d);
          await unvoidPlain(d);
          const row = await h.prisma.auditLog.findFirstOrThrow({
            where: { entityId: d.id, action: "invoice.unvoided" },
          });
          const { extra: _extra, ...meta } = row.meta as any;
          await h.prisma.auditLog.update({ where: { id: row.id }, data: { meta } });
          await send(d);
          expect(await memoNow(d.cn)).toEqual(["VOID", 100, 0]);
        }, 120_000);
      });

      it("a memo voided by hand on the sale's draft stays void at Send", async () => {
        const d = await sale();
        const cn = await memoOf(d.s, { invoiceId: d.id });
        await run(d.s, answer(d.s, "CAME_BACK"));
        await restore(d.s);
        const { creditNotes } = h.invoicesService as any;
        await as(d.s, () => creditNotes.voidWithReversal(cn, d.s.principal.sub, "typo"));
        await send(d);
        expect([await money(d), await memoNow(cn)]).toEqual([
          ["SENT", 500, 0, 0],
          ["VOID", 100, 0],
        ]);
      }, 120_000);

      it("a memo voided by hand between two voids: the second Unvoid says nothing of it", async () => {
        const d = await sale();
        const cn = await memoOf(d.s, { invoiceId: d.id });
        await run(d.s, answer(d.s, "CAME_BACK"));
        await restore(d.s);
        expect(await memoNow(cn)).toEqual(["ISSUED", 100, 0]);
        const { creditNotes } = h.invoicesService as any;
        await as(d.s, () => creditNotes.voidWithReversal(cn, d.s.principal.sub, "typo"));
        await send(d);
        await run(d.s, answer(d.s, "CAME_BACK"));
        const out = await restore(d.s);
        expect([out.credit, await memoNow(cn)]).toEqual([NONE, ["VOID", 100, 0]]);
      }, 120_000);

      const pickUp = (d: Doc, payment: object, key = randomUUID()): Promise<any> => {
        const pickup = new PickupCompleteService(h.orders, h.invoicesService, h.prisma, {
          get: async () => ({ methods: ["ROUTE", "SHIP", "PICKUP"], counter: "off" }),
        } as any);
        const body = { payment, emailInvoice: false } as any;
        return as(d.s, () => pickup.complete(d.s.order.id, body, d.s.principal, key));
      };

      // "Picked up" on an order not delivered yet: the box asked for what the draft shows as due, so what is taken is recorded
      it.each<[string, Parameters<typeof seed>[0], object, unknown[], unknown[]]>([
        [
          "a check 500.00 after 500.00 paid: recorded, the credit stays",
          CASH,
          { method: "CHECK", amount: 500, reference: "1042" },
          ["PAID", 0, 500, 1],
          [["CHECK", 500]],
        ],
        [
          "a card 500.00 after 500.00 paid: recorded, the credit stays",
          CASH,
          { method: "CARD", amount: 500 },
          ["PAID", 0, 500, 1],
          [["CREDIT_CARD", 500]],
        ],
        [
          "a check 500.00 after 200.00 paid: taken in full, the credit stays",
          { paid: 200 },
          { method: "CHECK", amount: 500, reference: "1042" },
          ["PAID", 0, 200, 1],
          [["CHECK", 500]],
        ],
        [
          "cash 500.00 after 500.00 paid: one payment, no change",
          CASH,
          { method: "CASH", amount: 500 },
          ["PAID", 0, 500, 1],
          [["CASH", 500]],
        ],
        [
          "cash 200.00 after 500.00 paid: 300.00 goes back, 200.00 stays credit",
          CASH,
          { method: "CASH", amount: 200 },
          ["PAID", 0, 200, 2],
          [
            ["ADVANCE", 300],
            ["CASH", 200],
          ],
        ],
        [
          "a check 40.01 after 500.00 paid: 459.99 goes back",
          CASH,
          { method: "CHECK", amount: 40.01, reference: "1043" },
          ["PAID", 0, 40.01, 3],
          [
            ["ADVANCE", 300],
            ["ADVANCE", 159.99],
            ["CHECK", 40.01],
          ],
        ],
        [
          "nothing taken: the money goes back",
          CASH,
          { method: "ON_ACCOUNT" },
          ["PAID", 0, 0, 2],
          [
            ["ADVANCE", 300],
            ["ADVANCE", 200],
          ],
        ],
      ])(
        "Picked up, %s; the same key twice changes nothing",
        async (_n, paid, payment, right, rows) => {
          const d = await sale({ ...paid, shipped: false });
          await run(d.s, await takeBack(d.s, null));
          await restore(d.s);
          const key = randomUUID();
          const answers: any[] = [];
          for (const round of [1, 2]) {
            /* eslint-disable no-await-in-loop -- the second press repeats the first */
            answers.push(await pickUp(d, payment, key));
            const live = await h.prisma.invoicePayment.findMany({
              where: { invoiceId: d.id, status: "PAID", amount: { gt: 0 } },
              orderBy: { amount: "desc" },
            });
            expect([round, await money(d), live.map((p) => [p.method, Number(p.amount)])]).toEqual([
              round,
              right,
              rows,
            ]);
            expect(answers.at(-1)).toMatchObject({ paymentRecorded: true, balanceDue: 0 });
            await ownStockAgrees(d.s);
            /* eslint-enable no-await-in-loop */
          }
          expect(answers.map((a) => a.change ?? 0)).toEqual([0, 0]);
        },
        120_000,
      );

      describe("exactly what the void freed, less what a person decided since", () => {
        const choose = ({ s }: Doc, list: object[], qtyA = 10) =>
          as(s, () =>
            h.orders.updateOrderItems(
              s.order.id,
              {
                items: [{ id: s.lineA.id, productId: s.pA.id, qty: qtyA, unitPrice: 50 }],
                appliedCreditNotes: list,
              } as any,
              s.principal,
            ),
          );
        const sync = (d: Doc, orderId: string, list: object[]) =>
          as(d.s, () =>
            h.prisma.tenantTransaction((tx: any) =>
              (h.invoicesService as any).creditNotes.syncOrderCreditSelections(
                tx,
                orderId,
                d.s.customerId,
                list,
              ),
            ),
          );
        const GOES = (n: string) =>
          `$${n} of the customer's credit goes back on the invoice when you send it, unless you take a payment or lower it first.`;

        it.each([["on the draft"], ["while the invoice is void"]])(
          "the memo unticked on the order %s: 500.00 due, the memo free; a second Send and a plain save change nothing",
          async (when) => {
            const d = await sale({ on: false });
            const cn = await memoOf(d.s, {});
            await choose(d, [{ creditNoteId: cn }]);
            expect(await money(d)).toEqual(["PARTIAL", 400, 0, 1]);
            await voidPlain(d);
            if (when !== "on the draft") await sync(d, d.s.order.id, []);
            const said = words(await unvoidPlain(d));
            expect(said).toBe(when === "on the draft" ? GOES("100.00") : "");
            if (when === "on the draft") await choose(d, []);
            for (const again of [1, 2, 3]) {
              /* eslint-disable no-await-in-loop -- one press after the other */
              if (again === 3) await saveMovesNothing(d.s);
              else await send(d);
              expect([again, await money(d), await memoNow(cn)]).toEqual([
                again,
                ["SENT", 500, 0, 0],
                ["ISSUED", 100, 0],
              ]);
              /* eslint-enable no-await-in-loop */
            }
          },
          180_000,
        );

        it("unticked, then ticked again while the invoice is void: 400.00 due", async () => {
          const d = await sale({ on: false });
          const cn = await memoOf(d.s, {});
          await choose(d, [{ creditNoteId: cn }]);
          await voidPlain(d);
          await sync(d, d.s.order.id, []);
          await sync(d, d.s.order.id, [{ creditNoteId: cn }]);
          expect(words(await unvoidPlain(d))).toBe(GOES("100.00"));
          await send(d);
          expect([await money(d), await memoNow(cn)]).toEqual([
            ["PARTIAL", 400, 0, 1],
            ["APPLIED", 100, 100],
          ]);
        }, 120_000);

        type Step = "lowered" | "raised" | "lowered while void" | "saved" | "cut and raised" | null;
        it.each<[string, number, number, Step, boolean, number, string]>([
          ["40.00 chosen, 60.00 by hand", 40, 60, null, false, 400, "100.00"],
          ["40.01 chosen, 59.99 by hand", 40.01, 59.99, null, false, 400, "100.00"],
          ["the same, Void sale (it drops the choice)", 40, 60, null, true, 400, "100.00"],
          ["the same, a plain save of the order between", 40, 60, "saved", false, 400, "100.00"],
          [
            "the same, cut to 20.00 and raised again between",
            40,
            60,
            "cut and raised",
            false,
            400,
            "100.00",
          ],
          ["the choice lowered to 20.00 on the draft", 40, 60, "lowered", false, 480, "100.00"],
          [
            "the choice lowered to 20.00 while void",
            40,
            60,
            "lowered while void",
            false,
            480,
            "20.00",
          ],
          ["the choice raised to 60.00 on the draft", 40, 60, "raised", false, 400, "100.00"],
        ])(
          "%s",
          async (_n, chosen, hand, step, whole, due, said) => {
            const d = await sale({ on: whole });
            const cn = await memoOf(d.s, {});
            await choose(d, [{ creditNoteId: cn, amount: chosen }]);
            await applyMemo(d.s, cn, d.id, hand);
            expect(await money(d)).toEqual(["PARTIAL", 400, 0, 2]);
            if (whole) await run(d.s, answer(d.s, "CAME_BACK"));
            else await voidPlain(d);
            if (step === "lowered while void")
              await sync(d, d.s.order.id, [{ creditNoteId: cn, amount: 20 }]);
            const out = whole ? await restore(d.s) : await unvoidPlain(d);
            expect(words(out)).toContain(GOES(said));
            if (step === "lowered") await choose(d, [{ creditNoteId: cn, amount: 20 }]);
            if (step === "raised") await choose(d, [{ creditNoteId: cn, amount: 60 }]);
            if (step === "saved") await choose(d, [{ creditNoteId: cn, amount: chosen }]);
            if (step === "cut and raised") {
              await choose(d, [{ creditNoteId: cn, amount: chosen }]);
              const cut = {
                items: [{ id: d.s.lineA.id, productId: d.s.pA.id, qty: 10, unitPrice: 2 }],
              };
              await as(d.s, () =>
                h.orders.updateOrderItems(d.s.order.id, cut as any, d.s.principal),
              );
              await choose(d, [{ creditNoteId: cn, amount: chosen }]);
            }
            for (const again of [1, 2]) {
              /* eslint-disable no-await-in-loop -- one Send after the other */
              await send(d);
              expect([again, (await money(d)).slice(0, 3), await memoNow(cn)]).toEqual([
                again,
                ["PARTIAL", due, 0],
                [due === 400 ? "APPLIED" : "ISSUED", 100, 500 - due],
              ]);
              /* eslint-enable no-await-in-loop */
            }
          },
          180_000,
        );

        it("30.00 of the freed memo chosen on order B: 430.00 due, 30.00 left for B", async () => {
          const d = await sale();
          const cn = await memoOf(d.s, {}, { on: d.id, amount: 100 });
          await run(d.s, answer(d.s, "CAME_BACK"));
          await restore(d.s);
          const { tenantId, customerId } = d.s;
          const b = await h.prisma.order.create({
            data: { tenantId, customerId, status: "CONFIRMED", subtotal: 500, total: 500 },
          });
          await sync(d, b.id, [{ creditNoteId: cn, amount: 30 }]);
          for (const again of [1, 2]) {
            /* eslint-disable no-await-in-loop -- one Send after the other */
            await send(d);
            expect([again, await money(d), await memoNow(cn)]).toEqual([
              again,
              ["PARTIAL", 430, 0, 1],
              ["ISSUED", 100, 70],
            ]);
            /* eslint-enable no-await-in-loop */
          }
        }, 120_000);

        it("Picked up, two drafts of 500.00 and 20.00 paid by older credit, cash 510.00: the cash counts down, oldest first", async () => {
          const d = await sale({ on: false, siblings: true, shipped: false });
          const b = await h.prisma.invoice.findFirstOrThrow({
            where: { orderId: d.s.order.id, id: { not: d.id } },
          });
          const other = { s: d.s, id: b.id };
          await olderCredit(d, 500);
          await olderCredit(other, 20);
          /* eslint-disable no-await-in-loop -- one invoice after the other */
          for (const x of [d, other]) await voidPlain(x);
          for (const x of [d, other]) await unvoidPlain(x);
          /* eslint-enable no-await-in-loop */
          await pickUp(d, { method: "CASH", amount: 510 });
          expect([await money(d), await money(other)]).toEqual([
            ["PAID", 0, 510, 1],
            ["PAID", 0, 510, 2],
          ]);
        }, 120_000);

        type Lines = { A?: number; B?: number; dropA?: true };
        it.each<[string, Lines, number, string]>([
          ["A 10 to 8, B raised, the same total", { A: 8, B: 30 }, 520, "VOID"],
          ["A 10 to 12", { A: 12 }, 620, "ISSUED"],
          ["only B raised", { B: 6 }, 524, "ISSUED"],
          ["A struck off, B raised, the same total", { dropA: true, B: 130 }, 520, "VOID"],
        ])(
          "the order page saved between Unvoid and Send, %s: the memo for 2 of A",
          async (_n, { A = 10, B = 5, dropA }, due, status) => {
            const d = await sale({ on: false, withB: true });
            const line = await h.prisma.invoiceItem.findFirstOrThrow({
              where: { invoiceId: d.id, productId: d.s.pA.id },
            });
            const cn = await memoOf(d.s, { invoiceId: d.id });
            await h.prisma.creditNoteItem.create({
              data: {
                tenantId: d.s.tenantId,
                creditNoteId: cn,
                invoiceItemId: line.id,
                qty: 2,
                amount: 100,
              } as any,
            });
            await voidPlain(d);
            await unvoidPlain(d);
            const a = { id: d.s.lineA.id, productId: d.s.pA.id };
            const items = [
              dropA
                ? { ...a, action: "CANCEL", deliveredTo: 0 }
                : { ...a, qty: A, unitPrice: 50, correctDelivered: true },
              { id: d.s.lineB!.id, productId: d.s.pB.id, qty: B, unitPrice: 4 },
            ];
            await as(d.s, () =>
              h.orders.updateOrderItems(d.s.order.id, { items } as any, d.s.principal),
            );
            await send(d);
            expect([await money(d), await memoNow(cn)]).toEqual([
              ["SENT", due, 0, 0],
              [status, 100, 0],
            ]);
          },
          120_000,
        );

        it.each([
          ["a check of 500.00", 500, 0, 500, 500],
          ["200.00 typed: the credit pays what is above it", 200, 1, 200, 200],
          ["no amount known to the page (an older page): all of it goes back", undefined, 2, 0, 0],
        ])(
          "Record payment, Issue and pay, %s: it lands on this invoice, nothing is left over",
          async (_n, typed, rows, due, free) => {
            const d = await sale({ ...CASH });
            await voidSale(d);
            await restore(d.s);
            const plans = new PaymentAllocationService(h.prisma);
            const door = new InvoicesController(
              h.invoicesService,
              ...([] as unknown as [any, any, any, any, any]),
            );
            const at = (await h.prisma.invoice.findUniqueOrThrow({ where: { id: d.id } }))
              .updatedAt;
            await as(d.s, () => door.send(d.id, d.s.principal, at.toISOString(), typed));
            expect((await money(d)).slice(1)).toEqual([due, free, rows]);
            if (!typed) return;
            const plan: any = await as(d.s, () =>
              plans.preview({
                customerId: d.s.customerId,
                totalAmount: typed,
                firstInvoiceId: d.id,
              } as any),
            );
            expect([plan.rows.map((r: any) => [r.invoiceId, r.amount]), plan.excess]).toEqual([
              [[d.id, typed]],
              0,
            ]);
          },
          120_000,
        );

        it("the sale's own memo used on it: one 100.00, said once", async () => {
          const d = await sale();
          await memoOf(d.s, { invoiceId: d.id }, { on: d.id, amount: 60 });
          await run(d.s, answer(d.s, "CAME_BACK"));
          expect(words(await restore(d.s))).toBe(
            `The sale is back, delivered as before. $40.00 credit is back. ${GOES("60.00")}`,
          );
        }, 120_000);
      });

      it("no order: the memo back at Send, voided by hand, void again: the second Unvoid says nothing of it", async () => {
        const s = (await sale()).s;
        const inv = await other(s, 500);
        const d = { s, id: inv.id };
        const cn = await memoOf(s, { invoiceId: d.id });
        await voidPlain(d);
        await unvoidPlain(d);
        await send(d);
        expect(await memoNow(cn)).toEqual(["ISSUED", 100, 0]);
        const { creditNotes } = h.invoicesService as any;
        await as(s, () => creditNotes.voidWithReversal(cn, s.principal.sub, "typo"));
        await voidPlain(d);
        const out = await unvoidPlain(d);
        expect([out.credit, await memoNow(cn)]).toEqual([NONE, ["VOID", 100, 0]]);
      }, 120_000);
    });
  });
});
