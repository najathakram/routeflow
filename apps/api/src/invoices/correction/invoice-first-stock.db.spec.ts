/**
 * IF-1S PR 3 (decision 2026-12-01, "Failing tests: PR 3 — translator"), real Postgres: an admin's line edit of an
 * invoice-led sale's one live invoice, sent through PATCH /invoices/:id, runs as ONE order edit. Stock is the order
 * engine's delta, the invoice is restated in that transaction with its token checked there, and the `invoice.revised` row
 * carries the before / after lines and the stock lines.
 *
 * Today every case below is 409 INVOICE_EDIT_REFUSED (reason ORDER_LINKED): an issued order-linked invoice edits only on
 * its order. The switch (`invoice_edit_moves_stock`) reads "on" only for the tenants a case seeds with it.
 *
 * Every write case ends with the per-order parity: Σ the order's SALE rows (`ORDER:<orderId>`) per product = -Σ pieces of
 * max(qty, deliveredQty) over its lines.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-if1s3-<run>-<n>` tenants approved by `assertTestTenant`;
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

import { Test } from "@nestjs/testing";
import { AuditService } from "../../audit/audit.service";
import { EntitlementsService } from "../../billing/entitlements.service";
import { PrismaService } from "../../prisma/prisma.service";
import { CommissionEngineService } from "../../sales-agents/commission-engine.service";
import { randomUUID } from "crypto";
import { AUDIT_ACTIONS } from "../../audit/audit-actions.constant";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { NSF_FEE_DESCRIPTION_PREFIX } from "@routeflow/pricing";
import { describeDb } from "../../common/testing/db-spec";
import { CreditNotesService } from "../../credit-notes/credit-notes.service";
import { OFFICE_MARKED_NOTE } from "../../orders/office-evidence-completion";
import { orderStockReference } from "../../orders/order-stock";
import * as lineStockRecord from "../../orders/line-stock-record";
import { STOCK_MARK } from "../../inventory/stock-mark";
import { applyStockMovements } from "../../inventory/stock-movements";
import { creditByLineOf } from "../invoice-edit-policy";
import { readInvoiceRevisions } from "../invoice-revisions";
import { recorderOf, SYSTEM_RECORDER } from "../payment-row-writer";
import { saleHeaderOf, saveSaleHeader } from "./sale-header-edit";
import { buildInvoiceLedHarness } from "./testing/invoice-led-db-harness";
import { Logger } from "@nestjs/common";
import { EncryptionService } from "../../common/encryption.service";
import { IdempotencyService } from "../../common/idempotency.service";
import { NumberingService } from "../../import/numbering.service";
import { RegulatedLedgerService } from "../../regulated/regulated-ledger.service";
import { InlineReturnsQuoteService } from "../../returns/inline-returns-quote.service";
import { InlineReturnsService } from "../../returns/inline-returns.service";
import { SystemConfigService } from "../../system-config/system-config.service";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("IF-1S PR 3: invoice-led sale edits through PATCH /invoices, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;

  /** Exactly the tenant's rows, in FK order (the tenant was approved by `assertTestTenant` when it was made). In the spec, as
   * orders/invoice-led-edit.db.spec.ts does: the delete-site and ledger-writer census walks never count a spec file. */
  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.regulatedFiling.deleteMany(w);
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.buyerPaymentRequest.deleteMany(w);
    await h.prisma.orderCreditNote.deleteMany({ where: { order: { tenantId } } });
    await h.prisma.creditNoteItem.deleteMany(w);
    await h.prisma.creditNote.deleteMany(w);
    await h.prisma.systemConfig.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.returnItem.deleteMany(w);
    await h.prisma.return.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.orderRevision.deleteMany(w);
    await h.prisma.orderItem.deleteMany(w);
    await h.prisma.advancePayment.deleteMany(w);
    await h.prisma.order.deleteMany(w);
    await h.prisma.customer.deleteMany(w);
    await h.prisma.product.deleteMany(w);
    await h.prisma.trackedCategory.deleteMany(w);
    await h.prisma.policyValue.deleteMany(w);
    await h.prisma.user.deleteMany(w);
    await h.prisma.tenant.delete({ where: { id: tenantId } });
  }
  const createdTenantIds: string[] = [];

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
  }, 120_000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined); // never masks a test's own result
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  /**
   * An office sale of 10 x A at $5 (and, with `withB`, 5 x B at $4), its create settle's SALE rows, and ONE SENT invoice
   * billing every line. Variants:
   *  - `on`: the switch (default on);
   *  - `shipped` (default true): DELIVERED with every line's delivered figure and an office row; false = CONFIRMED, nothing
   *    delivered;
   *  - `paid`: a CASH payment on the invoice;
   *  - `siblings`: A and B are billed on two invoices of the sale (one each), as a regulated split or a partial bill does;
   *  - `billA`: the invoice bills only this much of A (a partial bill: one live invoice that does not cover the sale);
   *  - `filedA`: A is regulated and its SALE ledger row sits in a LOCKED filing period; "late": the row is also booked on
   *    the invoice and the period is locked only by `lockFiling()` (B1593 S11b: after the order door's pre-lock check);
   *  - `correctIssued` (default on): IF-2a's `invoices.correctIssued`, the pair the switch gate requires (B1593).
   */
  async function seed(
    opts: {
      on?: boolean;
      shipped?: boolean;
      withB?: boolean;
      paid?: number;
      siblings?: boolean;
      billA?: number;
      filedA?: boolean | "late";
      correctIssued?: boolean;
    } = {},
  ) {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-if1s3-${RUN}-${tenantSeq}`, "invoice-first-stock.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `if1s3 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    if (opts.on !== false) h.switchOn.add(tenantId);
    // IF-2a: absent means on, so an "off" tenant stores the explicit "false".
    await prisma.systemConfig.create({
      data: {
        tenantId,
        key: "invoices.correctIssued",
        value: opts.correctIssued === false ? "false" : "true",
      },
    });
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
    const users = {
      TENANT_ADMIN: await user("a", "TENANT_ADMIN"),
      OPERATOR: await user("o", "OPERATOR"),
    };
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const category = opts.filedA
      ? await prisma.trackedCategory.create({
          data: {
            tenantId,
            name: `Excise ${slug}`,
            taxType: "EXCISE_PER_UNIT",
            rate: 0,
            priceIncludesTax: false,
          } as any,
        })
      : null;
    const product = (tag: string, price: number, regulated = false) =>
      prisma.product.create({
        data: {
          name: `${tag} ${slug}`,
          unit: "ea",
          pricePerUnit: price,
          currentStock: 100,
          tenantId,
          ...(regulated && category ? { trackedCategoryId: category.id } : {}),
        },
      });
    const pA = await product("A", 5, !!opts.filedA);
    const pB = await product("B", 4);
    const pC = await product("C", 5);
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
      const billed = l.product.id === pA.id && opts.billA != null ? opts.billA : l.qty;
      const li = await prisma.orderItem.create({
        data: {
          tenantId,
          orderId: order.id,
          productId: l.product.id,
          status: shipped ? "DELIVERED" : "CONFIRMED",
          qty: l.qty,
          deliveredQty: shipped ? l.qty : 0,
          invoicedQty: billed,
          unitPrice: l.price,
          subtotal: l.qty * l.price,
        },
      });
      items.push(li);
      if (shipped)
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
          invoiceNumber: `INV-IF1S3-${RUN}-${tenantSeq}-${n}`,
          status: opts.paid ? "PARTIAL" : "SENT", // a confirmed part payment is stored PARTIAL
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
    let invoice;
    let sibling: Awaited<ReturnType<typeof invoiceOf>> | null = null;
    if (opts.siblings) {
      invoice = await invoiceOf(1, [lines[0]], [items[0].id]);
      sibling = await invoiceOf(2, [lines[1]], [items[1].id]);
    } else {
      const billed = lines.map((l) =>
        l.product.id === pA.id && opts.billA != null ? { ...l, qty: opts.billA } : l,
      );
      invoice = await invoiceOf(
        1,
        billed,
        items.map((i) => i.id),
      );
    }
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
    if (opts.filedA && category) {
      await prisma.regulatedSalesLedger.create({
        data: {
          tenantId,
          trackedCategoryId: category.id,
          entryType: "SALE",
          orderId: order.id,
          orderItemId: items[0].id,
          ...(opts.filedA === "late" ? { invoiceId: invoice.id } : {}),
          qty: 10,
          unitBasisQty: 10,
          netSales: 50,
          categoryTax: 0,
          soldAt: new Date("2026-09-10T00:00:00Z"),
          periodBucket: "2026-09",
        } as any,
      });
    }
    const lockFiling = async () =>
      category &&
      prisma.regulatedFiling.create({
        data: {
          tenantId,
          trackedCategoryId: category.id,
          reportTemplate: "GENERIC",
          cadence: "MONTHLY",
          periodKey: "2026-09",
          periodStart: new Date("2026-09-01T00:00:00Z"),
          periodEnd: new Date("2026-10-01T00:00:00Z"),
          status: "LOCKED",
          generatedAt: new Date("2026-10-02T00:00:00Z"),
          lockedAt: new Date("2026-10-03T00:00:00Z"),
          rows: [],
          csvKey: "k.csv",
          totalCategoryTax: 0,
        } as any,
      });
    if (opts.filedA === true) await lockFiling();
    const principal = (role: keyof typeof users): JwtPayload =>
      ({
        sub: users[role],
        username: `${role.toLowerCase()}-${slug}`,
        role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId,
        tenantSlug: slug,
      }) as JwtPayload;
    const baseline = await prisma.stockMovement.count({ where: { tenantId } });
    return {
      tenantId,
      order,
      lineA: items[0],
      lineB: items[1],
      invoice,
      sibling,
      pA,
      pB,
      pC,
      users,
      principal,
      baseline,
      lockFiling,
    };
  }
  type Seeded = Awaited<ReturnType<typeof seed>>;

  /** The invoice's stored lines as the edit screen sends them back (with their ids), `change` applied per product. */
  async function linesOf(
    s: Seeded,
    change: Record<
      string,
      | {
          qty?: number;
          unitPrice?: number;
          boxes?: number;
          pieces?: number;
          notes?: string;
          overrideReason?: string;
        }
      | "REMOVE"
    > = {},
    invoiceId = s.invoice.id,
  ) {
    const rows = await h.prisma.invoiceItem.findMany({
      where: { invoiceId },
      orderBy: { id: "asc" },
    });
    return rows
      .filter((r) => change[r.productId ?? ""] !== "REMOVE")
      .map((r) => {
        const c = change[r.productId ?? ""];
        return {
          id: r.id,
          productId: r.productId,
          description: r.description,
          qty: Number(r.qty),
          unitPrice: Number(r.unitPrice),
          ...(r.notes ? { notes: r.notes } : {}), // as the edit page sends a line's note back
          ...(c && c !== "REMOVE" ? c : {}),
        };
      });
  }
  const tokenOf = async (invoiceId: string) =>
    (
      await h.prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })
    ).updatedAt.toISOString();
  const patch = (
    s: Seeded,
    dto: Record<string, unknown>,
    role: "TENANT_ADMIN" | "OPERATOR" = "TENANT_ADMIN",
    invoiceId = s.invoice.id,
  ) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.invoicesService.update(invoiceId, dto as any, s.principal(role)),
    );
  /** Every stock row written since the seed (the create settle's rows excluded). */
  const newRows = async (s: Seeded) =>
    (
      await h.prisma.stockMovement.findMany({
        where: { tenantId: s.tenantId },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      })
    ).slice(s.baseline);
  const onHand = async (productId: string) =>
    Number((await h.prisma.product.findUniqueOrThrow({ where: { id: productId } })).currentStock);
  const lineOf = (id: string) => h.prisma.orderItem.findUniqueOrThrow({ where: { id } });
  const invoiceOf = (id: string) =>
    h.prisma.invoice.findUniqueOrThrow({ where: { id }, include: { items: true } });
  const invoiceQtyOf = async (s: Seeded, productId: string) =>
    (await h.prisma.invoiceItem.findMany({ where: { invoiceId: s.invoice.id, productId } })).reduce(
      (sum, it) => sum + Number(it.qty),
      0,
    );
  const revisedRows = (s: Seeded) =>
    h.prisma.auditLog.findMany({
      where: {
        tenantId: s.tenantId,
        action: AUDIT_ACTIONS.INVOICE_REVISED,
        entityId: s.invoice.id,
      },
    });

  /** Σ SALE rows of `ORDER:<orderId>` per product = -Σ max(qty, deliveredQty) over the order's lines (pieces: no packs). */
  async function expectParity(s: Seeded) {
    const lines = await h.prisma.orderItem.findMany({ where: { orderId: s.order.id } });
    const sales = await h.prisma.stockMovement.findMany({
      where: { tenantId: s.tenantId, reference: orderStockReference(s.order.id), type: "SALE" },
    });
    const products = new Set([...lines.map((l) => l.productId!), ...sales.map((m) => m.productId)]);
    for (const p of products) {
      const booked = lines
        .filter((l) => l.productId === p)
        .reduce((sum, l) => sum + Math.max(Number(l.qty), Number(l.deliveredQty ?? 0)), 0);
      const sold = sales
        .filter((m) => m.productId === p)
        .reduce((sum, m) => sum + Number(m.quantity), 0);
      expect({ product: p, sold }).toEqual({ product: p, sold: 0 - booked }); // 0 - 0 is 0, never -0
    }
  }
  const coded = (status: number, code: string, more: Record<string, unknown> = {}) =>
    expect.objectContaining({
      status,
      response: expect.objectContaining({ code, ...more }),
    });
  const refused = (reason: string) => coded(409, "INVOICE_EDIT_REFUSED", { reason });

  // --- E4 / E5: the two shapes the owner named -------------------------------------------------------------------------

  it("REG-B1593 S8 (E4, the seed now pairs correctIssued on) issued 10 to 12 through PATCH /invoices: 200, SALE total -12, on-hand start - 12, payment kept, number unchanged, invoice.revised stock -2", async () => {
    const s = await seed({ paid: 20 });
    const before = await invoiceOf(s.invoice.id);
    const out: any = await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 12 } }),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    }); // today: 409 INVOICE_EDIT_REFUSED / ORDER_LINKED
    expect(out?.id).toBe(s.invoice.id);
    expect(await onHand(s.pA.id)).toBe(88);
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 12, d: 12 });
    const after = await invoiceOf(s.invoice.id);
    expect({
      number: after.invoiceNumber,
      status: after.status,
      total: Number(after.total),
      qty: await invoiceQtyOf(s, s.pA.id),
    }).toEqual({ number: before.invoiceNumber, status: "PARTIAL", total: 60, qty: 12 }); // 20 of 60 paid
    const payments = await h.prisma.invoicePayment.findMany({ where: { invoiceId: s.invoice.id } });
    expect(payments.map((p) => Number(p.amount))).toEqual([20]);
    const revised = await revisedRows(s);
    expect(revised).toHaveLength(1);
    expect((revised[0].meta as any).stock).toEqual([{ productId: s.pA.id, pieces: -2 }]);
    await expectParity(s);
  }, 90_000);

  // The saves that write such rows come with the design's step 2b; here the stock step of the save writes them instead.
  it.each([
    ["only a pair that cancels out", 0, []],
    ["a pair, and 2 pieces that really go out", -2, [-2]],
  ])(
    "W-3429: %s: preview, invoice.revised and stock say the same",
    async (_name, real, said) => {
      const s = await seed();
      const reference = orderStockReference(s.order.id);
      jest.spyOn(h.orders as any, "settleStockForEdit").mockImplementation(async (tx: any) => {
        const row = (type: string, quantity: number, notes: string | null = null) => ({
          productId: s.pA.id,
          type,
          quantity,
          average: "keep",
          reference,
          notes,
        });
        await applyStockMovements(tx, s.tenantId, [
          row("SALE", -3, `${STOCK_MARK}a count didn't find these 3`),
          row("ADJUSTMENT", 3, `${STOCK_MARK}a count didn't find these 3`),
          ...(real ? [row("SALE", real)] : []),
        ] as never);
      });
      const items = await linesOf(s, { [s.pA.id]: { qty: 12 } });
      const stock = said.map((pieces) => ({ productId: s.pA.id, pieces }));
      expect((await previewOf(s, { items })).saleEdit?.byAnswer.CAME_BACK.stock).toEqual(stock); // wrong: 3 more out
      await patch(s, { items, expectedUpdatedAt: await tokenOf(s.invoice.id) });
      expect(((await revisedRows(s))[0].meta as any).stock).toEqual(stock);
      expect(await onHand(s.pA.id)).toBe(90 + real);
    },
    90_000,
  );

  it("E5 not shipped, 10 to 8: one +2 row, on-hand start - 8, the invoice restated in place (still SENT)", async () => {
    const s = await seed({ shipped: false });
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    }); // today: 409 ORDER_LINKED
    const rows = await newRows(s);
    expect(rows.map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) }))).toEqual([
      { p: s.pA.id, type: "SALE", q: 2 },
    ]);
    expect(await onHand(s.pA.id)).toBe(92);
    const inv = await invoiceOf(s.invoice.id);
    expect({
      status: inv.status,
      total: Number(inv.total),
      qty: await invoiceQtyOf(s, s.pA.id),
    }).toEqual({
      status: "SENT",
      total: 40,
      qty: 8,
    }); // wrong value: DRAFT (the order edit's revert of a SENT invoice)
    await expectParity(s);
  }, 90_000);

  // --- E6: shipped lines, kept / came back, sent as invoice lines (PR 2's two results) -----------------------------------

  it("E6 shipped 10, bill 8, kept: 200, 0 stock rows, qty 8, delivered 10, on-hand 90", async () => {
    const s = await seed();
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    expect(await newRows(s)).toEqual([]);
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 8, d: 10 });
    expect(await onHand(s.pA.id)).toBe(90);
    const inv = await invoiceOf(s.invoice.id);
    expect({ status: inv.status, total: Number(inv.total) }).toEqual({ status: "SENT", total: 40 });
    await expectParity(s);
  }, 90_000);

  it("E6 shipped 10, bill 8, came back: one SALE row of +2, delivered 8, on-hand 92", async () => {
    const s = await seed();
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      shippedLines: [{ orderItemId: s.lineA.id, answer: "CAME_BACK" }],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    const rows = await newRows(s);
    expect(rows.map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) }))).toEqual([
      { p: s.pA.id, type: "SALE", q: 2 },
    ]);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(8);
    expect(await onHand(s.pA.id)).toBe(92);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(8);
    await expectParity(s);
  }, 90_000);

  // --- IF-1S.4 PR 4a: the read-only answer of a sale edit, by the order engine's own dry run ------------------------------

  const previewOf = (s: Seeded, dto: Record<string, unknown>) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.invoicesService.previewEdit(s.invoice.id, dto as any, s.principal("TENANT_ADMIN")),
    );

  it("IF-1S.4 4a: shipped 10, bill 8: real figures and both stock answers, and nothing is written", async () => {
    const s = await seed();
    const out = await previewOf(s, { items: await linesOf(s, { [s.pA.id]: { qty: 8 } }) });
    expect(out).toMatchObject({
      route: "in_place",
      totalBefore: 50,
      totalAfter: 40,
      subtotalAfter: 40,
    });
    expect(out.saleEdit?.shippedCuts).toEqual([
      expect.objectContaining({
        orderItemId: s.lineA.id,
        delivered: 10,
        qtyBefore: 10,
        qtyAfter: 8,
      }),
    ]);
    expect(out.saleEdit?.byAnswer.KEPT).toMatchObject({
      route: "in_place",
      wouldRefuse: null,
      taxDifference: expect.any(Number),
      stock: [],
    });
    expect(out.saleEdit?.byAnswer.CAME_BACK).toMatchObject({
      route: "in_place",
      wouldRefuse: null,
      taxDifference: expect.any(Number),
      stock: [{ productId: s.pA.id, pieces: 2 }],
    });
    expect(await newRows(s)).toEqual([]);
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 10, d: 10 });
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(50);
    expect(await revisedRows(s)).toHaveLength(0);
    expect(await onHand(s.pA.id)).toBe(90);
    await expectParity(s);
  }, 90_000);

  it("IF-1S.4 4a: the preview names what the save would answer (20 paid, A cut 10 to 3), nothing written", async () => {
    const s = await seed({ shipped: false, paid: 20 });
    const out = await previewOf(s, { items: await linesOf(s, { [s.pA.id]: { qty: 3 } }) });
    // W-1900: the preview answers what the save does now: accepted, the 5.00 excess kept as credit (was a refusal)
    expect(out).toMatchObject({ route: "in_place", totalAfter: 15 });
    for (const a of ["KEPT", "CAME_BACK"] as const)
      expect(out.saleEdit?.byAnswer[a]).toMatchObject({ wouldRefuse: null, creditCreated: 5 });
    await expectUntouched(s);
  }, 90_000);

  it("W-1900 dry run: the sale edit's preview returns the credit as figures and writes nothing", async () => {
    const s = await seed({ shipped: false, paid: 20 });
    const rowsBefore = await h.prisma.invoicePayment.findMany({
      where: { invoiceId: s.invoice.id },
    });
    const out = await previewOf(s, { items: await linesOf(s, { [s.pA.id]: { qty: 3 } }) }); // total 50.00 to 15.00, 20.00 paid
    for (const a of ["KEPT", "CAME_BACK"] as const)
      expect(out.saleEdit?.byAnswer[a]).toMatchObject({
        route: "in_place",
        wouldRefuse: null, // wrong value before W-1900: "ORDER_EDIT_WOULD_OVERPAY"
        statusAfter: "PAID",
        totalAfter: 15,
        creditCreated: 5,
      });
    // nothing written: the payment row is still 20.00, no advance, the invoice still 50.00
    const rowsAfter = await h.prisma.invoicePayment.findMany({
      where: { invoiceId: s.invoice.id },
    });
    expect(rowsAfter.map((r) => [r.id, Number(r.amount)])).toEqual(
      rowsBefore.map((r) => [r.id, Number(r.amount)]),
    );
    expect(
      await h.prisma.advancePayment.count({ where: { sourcePaymentId: rowsBefore[0].id } }),
    ).toBe(0);
    await expectUntouched(s);
  }, 90_000);

  it("W-2591: lower, then raise: each preview gives the figures its save then writes", async () => {
    const s = await seed({ shipped: false, paid: 50 });
    const own = () =>
      h.prisma.advancePayment.findMany({
        where: { customerId: s.order.customerId },
        select: { balance: true },
      });
    // A is 5.00 each: 10 bill 50.00, 6 bill 30.00, 9 bill 45.00
    for (const [qty, total, moved, left] of [
      [6, 30, { creditCreated: 20 }, [20]],
      [9, 45, { creditUsed: 15 }, [5]],
    ] as const) {
      const dto = { items: await linesOf(s, { [s.pA.id]: { qty } }) };
      const { byAnswer } = (await previewOf(s, dto)).saleEdit!;
      expect(byAnswer.KEPT).toMatchObject({
        wouldRefuse: null,
        statusAfter: "PAID",
        totalAfter: total,
        balanceAfter: 0,
        ...moved,
      });
      const saved: any = await patch(s, {
        ...dto,
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      });
      expect(saved.id).toBe(s.invoice.id);
      expect(saved.invoicesRestated).toEqual([
        expect.objectContaining({ invoiceId: s.invoice.id, totalAfter: total, ...moved }),
      ]);
      const inv = await invoiceOf(s.invoice.id);
      expect([Number(inv.total), inv.status]).toEqual([total, "PAID"]);
      expect((await own()).map((a) => Number(a.balance))).toEqual(left);
    }
  }, 90_000);

  describe("W-2591: a line save with a credit memo picked on the order: the preview shows what the save leaves", () => {
    let real: CreditNotesService;
    let double: unknown;
    beforeAll(() => {
      // the real settle: the harness doubles it
      const noop: any = new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : jest.fn()) });
      const commission: any = { syncInvoiceCommissionSafe: async () => undefined };
      real = new CreditNotesService(h.prisma, noop, noop, commission, noop);
      double = h.orders.creditNotes;
      h.orders.creditNotes = real;
    });
    afterAll(() => {
      h.orders.creditNotes = double;
    });

    /** A memo picked on the order (a new one, or one another order picked too), settled once as the order page does. */
    async function pickMemo(s: Seeded, amount: number, existingId?: string) {
      const memo = existingId
        ? { id: existingId }
        : await h.prisma.creditNote.create({
            data: {
              tenantId: s.tenantId,
              customerId: s.order.customerId,
              creditNoteNumber: `CN-${s.invoice.invoiceNumber}`,
              amount,
              status: "ISSUED",
            } as any,
          });
      await h.prisma.orderCreditNote.create({
        data: { tenantId: s.tenantId, orderId: s.order.id, creditNoteId: memo.id },
      });
      await h.tenantCtx.run(s.tenantId, () =>
        h.prisma.tenantTransaction((tx: any) =>
          real.settleOrderCreditsInTx(tx, s.order.id, SYSTEM_RECORDER, s.tenantId),
        ),
      );
      return memo.id;
    }
    /** A second unshipped sale of the same customer: `qty` of A at 5.00, one SENT invoice. */
    async function secondSale(s: Seeded, qty: number): Promise<Seeded> {
      const { tenantId } = s;
      const total = qty * 5;
      const line = { tenantId, productId: s.pA.id, qty, unitPrice: 5, subtotal: total };
      const order = await h.prisma.order.create({
        data: {
          customerId: s.order.customerId,
          status: "CONFIRMED",
          subtotal: total,
          total,
          tenantId,
        },
      });
      const lineA = await h.prisma.orderItem.create({
        data: {
          ...line,
          orderId: order.id,
          status: "CONFIRMED",
          deliveredQty: 0,
          invoicedQty: qty,
        },
      });
      await h.bookSale(tenantId, order.id, [{ productId: s.pA.id, qty }]);
      const invoice = await h.prisma.invoice.create({
        data: {
          tenantId,
          customerId: s.order.customerId,
          orderId: order.id,
          invoiceNumber: `${s.invoice.invoiceNumber}-b`,
          status: "SENT",
          subtotal: total,
          total,
          items: { create: [{ ...line, orderItemId: lineA.id, description: s.pA.name }] } as any,
        },
      });
      return { ...s, order, lineA, invoice };
    }
    const setQty = async (s: Seeded, qty: number): Promise<any> =>
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { qty } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      });
    /** Preview the new quantity, save it, and hold the two to the same figures. */
    async function change(s: Seeded, qty: number, want: Record<string, unknown>) {
      const { balance, status, total, ...moved } = want as any;
      const dto = { items: await linesOf(s, { [s.pA.id]: { qty } }) };
      const { byAnswer } = (await previewOf(s, dto)).saleEdit!;
      expect(byAnswer.KEPT).toMatchObject({
        wouldRefuse: null,
        statusAfter: status,
        totalAfter: total,
        balanceAfter: balance,
        ...moved,
      });
      const saved = await setQty(s, qty);
      const inv = await h.prisma.invoice.findUniqueOrThrow({
        where: { id: s.invoice.id },
        include: { payments: true },
      });
      const live = inv.payments.filter((p) => p.status !== "VOID");
      const paid = live.reduce((t, p) => t + Number(p.amount), 0);
      expect([Number(inv.total), inv.status, Number(inv.total) - paid]).toEqual([
        total,
        status,
        balance,
      ]);
      expect(saved.invoicesRestated).toEqual([
        expect.objectContaining({ toStatus: status, totalAfter: total, ...moved }),
      ]);
      return live.map((p) => [p.method, Number(p.amount)]).sort();
    }
    const usedOf = async (id: string) =>
      Number((await h.prisma.creditNote.findUniqueOrThrow({ where: { id } })).amountUsed);

    it("a 100.00 memo paid the 60.00 invoice; raised to 90.00: Paid, 0.00 due, 30.00 more of the memo, both ways", async () => {
      const s = await seed({ shipped: false });
      await setQty(s, 12);
      const memo = await pickMemo(s, 100);
      expect((await invoiceOf(s.invoice.id)).status).toBe("PAID");
      const rows = await change(s, 18, { total: 90, status: "PAID", balance: 0, memoUsed: 30 });
      expect(rows).toEqual([
        ["CREDIT_NOTE", 30],
        ["CREDIT_NOTE", 60],
      ]);
      expect(await usedOf(memo)).toBe(90);
      // and cut again to 40.00: the money goes back to the memo, never into new customer credit
      const cut = { total: 40, status: "PAID", balance: 0, creditReturned: 50 };
      expect(await change(s, 8, cut)).toEqual([["CREDIT_NOTE", 40]]);
      expect(await usedOf(memo)).toBe(40);
      expect(await h.prisma.advancePayment.count({ where: { tenantId: s.tenantId } })).toBe(0);
    }, 90_000);

    it("the check beside the memo bounced, then the invoice is corrected down: the memo pays what is due, both ways", async () => {
      const s = await seed({ shipped: false });
      await setQty(s, 20); // 100.00
      const check = await h.prisma.invoicePayment.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.invoice.id,
          amount: 60,
          method: "CHECK",
          status: "PAID",
          reference: "1001",
        } as any,
      });
      const memo = await pickMemo(s, 100);
      expect(await usedOf(memo)).toBe(40);
      await h.tenantCtx.run(s.tenantId, () =>
        h.invoicesService.setCheckStatus(
          s.invoice.id,
          check.id,
          { status: "BOUNCED", nsfFeeAmount: 0 } as any,
          s.principal("TENANT_ADMIN"),
        ),
      );
      const rows = await change(s, 18, { total: 90, status: "PAID", balance: 0, memoUsed: 50 });
      expect(rows).toEqual([
        ["CREDIT_NOTE", 40],
        ["CREDIT_NOTE", 50],
      ]);
      expect(await usedOf(memo)).toBe(90);
    }, 90_000);

    it("one memo picked on two orders: what a cut of the first gives back pays the second when it is cut", async () => {
      const s1 = await seed({ shipped: false });
      await setQty(s1, 16); // 80.00
      const s2 = await secondSale(s1, 12); // 60.00
      const memo = await pickMemo(s1, 100);
      await pickMemo(s2, 100, memo);
      expect(await usedOf(memo)).toBe(100);
      await change(s1, 10, { total: 50, status: "PAID", balance: 0, creditReturned: 30 });
      const rows = await change(s2, 10, { total: 50, status: "PAID", balance: 0, memoUsed: 30 });
      expect(rows).toEqual([
        ["CREDIT_NOTE", 20],
        ["CREDIT_NOTE", 30],
      ]);
      expect(await usedOf(memo)).toBe(100);
    }, 90_000);

    it("own credit first, the memo for the rest, never past the total", async () => {
      const s = await seed({ shipped: false, paid: 50 });
      await setQty(s, 6); // 30.00: 20.00 of the cash is this invoice's credit
      const memo = await pickMemo(s, 100);
      const rows = await change(s, 14, {
        total: 70,
        status: "PAID",
        balance: 0,
        creditUsed: 20,
        memoUsed: 20,
      });
      expect(rows).toEqual([
        ["ADVANCE", 20],
        ["CASH", 30],
        ["CREDIT_NOTE", 20],
      ]);
      expect(await usedOf(memo)).toBe(20);
    }, 90_000);

    it("a memo that covers only part: the rest is due, both ways", async () => {
      const s = await seed({ shipped: false, paid: 50 });
      const memo = await pickMemo(s, 5);
      await change(s, 12, { total: 60, status: "PARTIAL", balance: 5, memoUsed: 5 });
      expect(await usedOf(memo)).toBe(5);
    }, 90_000);
  });

  it("W-2583: a preview from before someone else's save, one line re-created and one kept, is 409 INVOICE_STALE, nothing written", async () => {
    const s = await seed({ shipped: false, withB: true });
    const opened = await tokenOf(s.invoice.id);
    const items = await linesOf(s, { [s.pB.id]: { qty: 4 } });
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      expectedUpdatedAt: opened,
    });
    const saved = await invoiceOf(s.invoice.id);
    const kept = (productId: string) =>
      saved.items.some((i) => i.id === items.find((o) => o.productId === productId)!.id);
    expect([kept(s.pA.id), kept(s.pB.id)]).toEqual([false, true]); // A's line has a new id, B's keeps its own
    const rows = await newRows(s);
    await expect(previewOf(s, { items, expectedUpdatedAt: opened })).rejects.toEqual(
      coded(409, "INVOICE_STALE"),
    );
    expect(await newRows(s)).toEqual(rows);
    expect(await invoiceOf(s.invoice.id)).toEqual(saved);
  }, 90_000);

  it("IF-1S.4 4a: switch off keeps today's order-linked answer (no saleEdit), the engine never called", async () => {
    const s = await seed({ on: false, shipped: false });
    const update = jest.spyOn(h.orders, "updateOrderItems");
    const out = await previewOf(s, { items: await linesOf(s, { [s.pA.id]: { qty: 8 } }) });
    expect(out).toMatchObject({ route: "through_order", totalAfter: null });
    expect(out.saleEdit).toBeUndefined();
    expect(update).toHaveBeenCalledTimes(0);
  }, 90_000);

  it("REG-B1590 T13: E6 kept 2 then came back 2, sent as invoice lines: one SALE row of +2, delivered 8, qty 6, on-hand 92", async () => {
    const s = await seed();
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 6 } }),
      shippedLines: [{ orderItemId: s.lineA.id, answer: "CAME_BACK" }],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    const rows = await newRows(s);
    // wrong value before B1590: +4 (the came-back cut also restocked the 2 kept pieces), delivered 6, on-hand 94
    expect(rows.map((r) => ({ p: r.productId, type: r.type, q: Number(r.quantity) }))).toEqual([
      { p: s.pA.id, type: "SALE", q: 2 },
    ]);
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 6, d: 8 });
    expect(await onHand(s.pA.id)).toBe(92);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(6);
    await expectParity(s);
  }, 90_000);

  it("E6 shipped line removed from the invoice, kept: 0 rows, the sale line stays live at 0 with delivered 10", async () => {
    const kept = jest.spyOn(lineStockRecord, "markGoodsKept");
    const s = await seed({ withB: true });
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: "REMOVE" }),
      shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    expect(kept.mock.calls.flatMap(([ids]) => [...ids])).toContain(s.lineA.id); // W-3345
    expect(await newRows(s)).toEqual([]);
    const a = await lineOf(s.lineA.id);
    expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 0, d: 10 });
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(0);
    await expectParity(s);
  }, 90_000);

  it("E6 shipped line removed from the invoice, came back: one +10 row, delivered 0, on-hand 100", async () => {
    const s = await seed({ withB: true });
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: "REMOVE" }),
      shippedLines: [{ orderItemId: s.lineA.id, answer: "CAME_BACK" }],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    expect((await newRows(s)).map((r) => ({ p: r.productId, q: Number(r.quantity) }))).toEqual([
      { p: s.pA.id, q: 10 },
    ]);
    expect(Number((await lineOf(s.lineA.id)).deliveredQty)).toBe(0);
    expect(await onHand(s.pA.id)).toBe(100);
    await expectParity(s);
  }, 90_000);

  // --- W-2581: one answer per line, an earlier "kept" stands, and the preview says why a save is held ------------------

  const answerFor = (line: { id: string }, answer: "KEPT" | "CAME_BACK") => ({
    orderItemId: line.id,
    answer,
  });
  const stockRows = async (s: Seeded) =>
    (await newRows(s)).map((r) => ({ productId: r.productId, pieces: Number(r.quantity) }));

  it("W-2581: A came back and B was kept, in one preview: one dry run, and the save gives the same figures", async () => {
    const s = await seed({ withB: true });
    const run = jest.spyOn(h.orders, "updateOrderItems");
    const dto = {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 }, [s.pB.id]: { qty: 3 } }),
      shippedLines: [answerFor(s.lineA, "CAME_BACK"), answerFor(s.lineB, "KEPT")],
    };
    const out = await previewOf(s, dto);
    expect(run).toHaveBeenCalledTimes(1); // wrong value: 2 (one answer for every line, both ways)
    const said = { route: "in_place", totalAfter: 52, stock: [{ productId: s.pA.id, pieces: 2 }] };
    expect(out).toMatchObject({ route: "in_place", totalAfter: 52 });
    expect(out.saleEdit?.byAnswer).toMatchObject({ KEPT: said, CAME_BACK: said }); // wrong value: [] and both products
    expect(await newRows(s)).toEqual([]);
    await patch(s, { ...dto, expectedUpdatedAt: await tokenOf(s.invoice.id) });
    expect(await stockRows(s)).toEqual(said.stock);
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(52);
    await expectParity(s);
  }, 90_000);

  it("W-2581: a preview with one of two lines answered names the save's own 409", async () => {
    const s = await seed({ withB: true });
    const dto = {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 }, [s.pB.id]: { qty: 3 } }),
      shippedLines: [answerFor(s.lineA, "CAME_BACK")],
    };
    const out = await previewOf(s, dto);
    expect(out.saleEdit?.byAnswer.KEPT.wouldRefuse).toBe("LINE_ALREADY_DELIVERED");
    await expect(
      patch(s, { ...dto, expectedUpdatedAt: await tokenOf(s.invoice.id) }),
    ).rejects.toEqual(coded(409, "LINE_ALREADY_DELIVERED"));
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  it("W-2581: a line answered twice is a 400 on the save and the preview, nothing written", async () => {
    const s = await seed();
    const dto = {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      shippedLines: [answerFor(s.lineA, "KEPT"), answerFor(s.lineA, "CAME_BACK")],
    };
    await expect(previewOf(s, dto)).rejects.toMatchObject({ status: 400 });
    await expect(
      patch(s, { ...dto, expectedUpdatedAt: await tokenOf(s.invoice.id) }),
    ).rejects.toMatchObject({ status: 400 }); // wrong value: 200, the last answer wins
    await expectUntouched(s);
  }, 90_000);

  it.each([
    ["taken off", "REMOVE"],
    ["swapped for another product", "SWAP"],
  ])(
    "W-2581: 10 sold, cut to 8 kept, then %s, came back: 8 return, the 2 the customer kept stay out",
    async (_what, how) => {
      const s = await seed({ withB: true });
      await patch(s, {
        items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
        shippedLines: [answerFor(s.lineA, "KEPT")],
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      });
      const items = await linesOf(s, how === "REMOVE" ? { [s.pA.id]: "REMOVE" } : {});
      const dto = {
        items: items.map((it) =>
          it.productId === s.pA.id
            ? { ...it, productId: s.pC.id, description: undefined, qty: 1 }
            : it,
        ),
        shippedLines: [answerFor(s.lineA, "CAME_BACK")],
      };
      const out = await previewOf(s, dto);
      expect(out.saleEdit?.byAnswer.CAME_BACK.stock).toContainEqual({
        productId: s.pA.id,
        pieces: 8, // wrong value: 10
      });
      await patch(s, { ...dto, expectedUpdatedAt: await tokenOf(s.invoice.id) });
      expect((await stockRows(s)).filter((r) => r.productId === s.pA.id)).toEqual([
        { productId: s.pA.id, pieces: 8 },
      ]);
      expect(await onHand(s.pA.id)).toBe(98); // wrong value: 100
      const a = await lineOf(s.lineA.id);
      expect({ qty: Number(a.qty), d: Number(a.deliveredQty) }).toEqual({ qty: 0, d: 2 });
      expect(await invoiceQtyOf(s, s.pA.id)).toBe(0);
      await expectParity(s);
    },
    90_000,
  );

  it("W-2581: the preview says why a cut of a paid sale is held (20.00 of cash beside a 20.00 check still to clear, cut to 5.00), as the save does", async () => {
    const s = await seed({ paid: 20 });
    await h.prisma.invoicePayment.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        amount: "20.00",
        method: "CHECK",
        status: "PENDING", // W-2591: two PAID payments now give together, so only uncleared money holds this cut
      } as any,
    });
    const items = await linesOf(s, { [s.pA.id]: { qty: 1 } });
    const held = { wouldRefuse: "ORDER_EDIT_WOULD_OVERPAY", heldBy: "UNCONFIRMED" };
    const out = await previewOf(s, { items });
    expect(out.saleEdit?.byAnswer).toMatchObject({ KEPT: held, CAME_BACK: held }); // wrong value: heldBy undefined
    await expect(
      patch(s, {
        items,
        shippedLines: [answerFor(s.lineA, "CAME_BACK")],
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(coded(409, held.wouldRefuse, { heldBy: held.heldBy }));
    await expectUntouched(s);
  }, 90_000);

  it("W-2581: the preview gives the edit policy's reason (paid invoices can't be corrected here), as the save does", async () => {
    const s = await seed({ paid: 20, correctIssued: false });
    const items = await linesOf(s, { [s.pA.id]: { qty: 12 } });
    const out = await previewOf(s, { items });
    const said = { wouldRefuse: "INVOICE_EDIT_REFUSED", reason: "PAID" };
    expect(out.saleEdit?.byAnswer.KEPT).toMatchObject(said); // wrong value: reason undefined
    await expect(
      patch(s, { items, expectedUpdatedAt: await tokenOf(s.invoice.id) }),
    ).rejects.toEqual(refused("PAID"));
    await expectUntouched(s);
  }, 90_000);

  it("guard: a shipped line cut with no answer is PR 2's 409 LINE_ALREADY_DELIVERED, 0 rows (an old client never restocks)", async () => {
    const s = await seed();
    await expect(
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(coded(409, "LINE_ALREADY_DELIVERED"));
    expect(await newRows(s)).toEqual([]);
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(50);
  }, 90_000);

  it("a line added on the invoice: one -3 row for the new product, a sale line of its own", async () => {
    const s = await seed({ shipped: false });
    await patch(s, {
      items: [
        ...(await linesOf(s)),
        { productId: s.pC.id, description: "C", qty: 3, unitPrice: 5 },
      ],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    expect((await newRows(s)).map((r) => ({ p: r.productId, q: Number(r.quantity) }))).toEqual([
      { p: s.pC.id, q: -3 },
    ]);
    expect(
      await h.prisma.orderItem.count({ where: { orderId: s.order.id, productId: s.pC.id } }),
    ).toBe(1);
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(65);
    await expectParity(s);
  }, 90_000);

  // --- siblings: one-click route to the sale editor ----------------------------------------------------------------------

  it("sale with two sibling invoices: 409 INVOICE_SALE_HAS_SIBLINGS with the sale editor path, 0 rows, no recompute", async () => {
    const s = await seed({ siblings: true, shipped: false });
    const recompute = jest.spyOn(h.invoicesService, "recomputeOrderFromInvoices");
    const update = jest.spyOn(h.orders, "updateOrderItems");
    await expect(
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(
      coded(409, "INVOICE_SALE_HAS_SIBLINGS", {
        orderId: s.order.id,
        path: `/orders/${s.order.id}`,
      }),
    ); // today: 409 ORDER_LINKED
    expect(await newRows(s)).toEqual([]);
    expect(recompute).toHaveBeenCalledTimes(0);
    expect(update).toHaveBeenCalledTimes(0);
    expect(Number((await lineOf(s.lineA.id)).qty)).toBe(10);
  }, 90_000);

  it("partial bill (one live invoice billing 6 of the sale's 10): 409 PART_OF_ORDER, 0 rows", async () => {
    const s = await seed({ shipped: false, billA: 6 });
    const update = jest.spyOn(h.orders, "updateOrderItems");
    await expect(
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { qty: 5 } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(refused("PART_OF_ORDER")); // wrong value: the sale cut to 5 (the restatement bills the full sale)
    expect(update).toHaveBeenCalledTimes(0);
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  // --- the token: checked in the edit transaction, under the invoice lock -------------------------------------------------

  it("two edits from the same base token: first 200, second 409 INVOICE_STALE, ledger moved once", async () => {
    const s = await seed({ shipped: false });
    const token = await tokenOf(s.invoice.id);
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      expectedUpdatedAt: token,
    });
    await expect(
      patch(s, { items: await linesOf(s, { [s.pA.id]: { qty: 7 } }), expectedUpdatedAt: token }),
    ).rejects.toEqual(coded(409, "INVOICE_STALE"));
    expect((await newRows(s)).map((r) => Number(r.quantity))).toEqual([2]);
    expect(Number((await lineOf(s.lineA.id)).qty)).toBe(8);
    await expectParity(s);
  }, 90_000);

  it("two edits from the same base token, at the same time: one lands, the other is a 409, ledger moved once", async () => {
    const s = await seed({ shipped: false });
    const token = await tokenOf(s.invoice.id);
    const [p8, p7] = [
      await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      await linesOf(s, { [s.pA.id]: { qty: 7 } }),
    ];
    const out = await Promise.allSettled([
      patch(s, { items: p8, expectedUpdatedAt: token }),
      patch(s, { items: p7, expectedUpdatedAt: token }),
    ]);
    expect(out.map((o) => o.status).sort()).toEqual(["fulfilled", "rejected"]);
    const lost = out.find((o) => o.status === "rejected") as PromiseRejectedResult;
    expect(lost.reason).toEqual(expect.objectContaining({ status: 409 }));
    expect(await newRows(s)).toHaveLength(1);
    await expectParity(s);
  }, 90_000);

  it("same request replayed after a lost response: exactly one stock row in total, the replay is 409 INVOICE_STALE", async () => {
    const s = await seed({ shipped: false });
    const dto = {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    };
    await patch(s, dto);
    await expect(patch(s, dto)).rejects.toEqual(coded(409, "INVOICE_STALE"));
    expect(await newRows(s)).toHaveLength(1);
    await expectParity(s);
  }, 90_000);

  it("guard: no token on a sale edit is 409 INVOICE_STALE before any write", async () => {
    const s = await seed({ shipped: false });
    await expect(patch(s, { items: await linesOf(s, { [s.pA.id]: { qty: 8 } }) })).rejects.toEqual(
      coded(409, "INVOICE_STALE"),
    );
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  // --- the invoice.revised row -----------------------------------------------------------------------------------------

  it("invoice.revised row: before / after lines, the stock lines, the user, a null reason accepted", async () => {
    const s = await seed({ shipped: false });
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    const rows = await revisedRows(s);
    expect(rows).toHaveLength(1); // today: none
    expect(rows[0].userId).toBe(s.users.TENANT_ADMIN);
    expect(rows[0].meta).toEqual(
      expect.objectContaining({
        source: "sale-edit",
        reason: null,
        totalBefore: 50,
        totalAfter: 40,
        // IF-2b: before / after are the full revision figures (every line and header value), not the sale's narrower copy.
        before: expect.objectContaining({
          lines: [expect.objectContaining({ productId: s.pA.id, qty: 10, subtotal: 50 })],
          total: 50,
        }),
        after: expect.objectContaining({
          lines: [expect.objectContaining({ productId: s.pA.id, qty: 8, subtotal: 40 })],
          total: 40,
        }),
        stock: [{ productId: s.pA.id, pieces: 2 }],
      }),
    );
  }, 90_000);

  it("invoice.revised row keeps the reason the admin gave", async () => {
    const s = await seed({ shipped: false });
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      revisionReason: "Short on the truck",
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    const rows = await revisedRows(s);
    expect((rows[0]?.meta as any)?.reason).toBe("Short on the truck");
    // B1611 T3: the revisions read, over the tenant client, lists it as a sale edit with the reason.
    const revisions = await h.tenantCtx.run(s.tenantId, () =>
      readInvoiceRevisions(h.prisma.forTenant(), s.invoice.id),
    );
    // eslint-disable-next-line no-console
    console.log("B1611 T3 revisions:", JSON.stringify(revisions.map((r) => [r.source, r.reason])));
    expect(revisions).toHaveLength(1);
    expect(revisions[0]).toMatchObject({ source: "sale-edit", reason: "Short on the truck" });
  }, 90_000);

  // --- what stays today's answer ----------------------------------------------------------------------------------------

  it("guard: order-less invoice edited: 0 stock rows, the translator never reaches the order engine", async () => {
    const s = await seed({ shipped: false });
    const orderless = await h.prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.order.customerId,
        invoiceNumber: `INV-IF1S3-${RUN}-OL-${tenantSeq}`,
        status: "SENT",
        subtotal: 50,
        total: 50,
        items: {
          create: [
            {
              tenantId: s.tenantId,
              productId: s.pA.id,
              description: "A",
              qty: 10,
              unitPrice: 5,
              subtotal: 50,
            },
          ],
        } as any,
      },
      include: { items: true },
    });
    const update = jest.spyOn(h.orders, "updateOrderItems");
    await patch(
      s,
      {
        items: [
          { id: orderless.items[0].id, productId: s.pA.id, description: "A", qty: 8, unitPrice: 5 },
        ],
        expectedUpdatedAt: orderless.updatedAt.toISOString(),
      },
      "TENANT_ADMIN",
      orderless.id,
    ).catch(() => undefined); // master's in-place answer, whatever it is
    expect(update).toHaveBeenCalledTimes(0);
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  it("switch off: today's 409 ORDER_LINKED, 0 rows, the order engine never called", async () => {
    const s = await seed({ on: false, shipped: false });
    const update = jest.spyOn(h.orders, "updateOrderItems");
    await expect(
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(refused("ORDER_LINKED"));
    expect(update).toHaveBeenCalledTimes(0);
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  it("guard: a caller who is not an admin gets NOT_ADMIN, 0 rows", async () => {
    const s = await seed({ shipped: false });
    await expect(
      patch(
        s,
        {
          items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
          expectedUpdatedAt: await tokenOf(s.invoice.id),
        },
        "OPERATOR",
      ),
    ).rejects.toEqual(refused("NOT_ADMIN"));
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  // --- W-2580: the invoice's own details (notes, terms, Reference, Subject, due date) save with the lines, or alone -------

  const HEADER = {
    notes: "Leave at the back door",
    terms: "Goods stay ours until paid",
    paymentTermsLabel: "Net 60",
    referenceNumber: "PO-77",
    subject: "Acme restock",
    dueDate: "2027-05-01",
  };
  const headerOf = async (id: string) => {
    const i = await invoiceOf(id);
    return {
      notes: i.notes,
      terms: i.terms,
      paymentTermsLabel: i.paymentTermsLabel,
      referenceNumber: i.referenceNumber,
      subject: i.subject,
      dueDate: i.dueDate?.toISOString().slice(0, 10) ?? null,
    };
  };
  const BLANK = {
    notes: null,
    terms: null,
    paymentTermsLabel: null,
    referenceNumber: null,
    subject: null,
    dueDate: null,
  };
  const moneyOf = async (id: string) => {
    const i = await h.prisma.invoice.findUniqueOrThrow({
      where: { id },
      include: { payments: true },
    });
    return {
      total: Number(i.total),
      paid: i.payments.reduce((sum, p) => sum + Number(p.amount), 0),
      status: String(i.status),
    };
  };
  const termsRows = (s: Seeded) =>
    h.prisma.auditLog.findMany({
      where: { tenantId: s.tenantId, action: "invoice.terms-changed", entityId: s.invoice.id },
    });
  const preview = (s: Seeded, dto: Record<string, unknown>, invoiceId = s.invoice.id) =>
    h.tenantCtx.run(s.tenantId, () =>
      h.invoicesService.previewEdit(invoiceId, dto as any, s.principal("TENANT_ADMIN")),
    );

  it("a quantity and the notes in one save: 200, one stock row, every header field stored, one revised row with both", async () => {
    const s = await seed({ shipped: false });
    await patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
      ...HEADER,
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    }); // before: 400 "Save the line changes on their own."
    expect((await newRows(s)).map((r) => Number(r.quantity))).toEqual([2]);
    expect(await headerOf(s.invoice.id)).toEqual(HEADER);
    expect(await moneyOf(s.invoice.id)).toEqual({ total: 40, paid: 0, status: "SENT" });
    const revised = await revisedRows(s);
    expect(revised).toHaveLength(1);
    expect(JSON.stringify(revised[0])).toContain(HEADER.notes);
    expect(await termsRows(s)).toHaveLength(1);
    await expectParity(s);
  }, 90_000);

  it.each([
    ["unpaid", {}, { total: 50, paid: 0, status: "SENT" }],
    ["part-paid", { paid: 20 }, { total: 50, paid: 20, status: "PARTIAL" }],
    ["paid", { paid: 50 }, { total: 50, paid: 50, status: "PAID" }],
  ])(
    "only the notes on %s sale: 200, 0 stock rows, total and paid unchanged, with or without the lines sent back",
    async (_name, opts, money) => {
      const s = await seed(opts);
      const update = jest.spyOn(h.orders, "updateOrderItems");
      await patch(s, { notes: "one", expectedUpdatedAt: await tokenOf(s.invoice.id) }); // before: 409 ORDER_LINKED
      expect((await headerOf(s.invoice.id)).notes).toBe("one");
      await patch(s, {
        items: await linesOf(s),
        notes: "two",
        discount: 0,
        shippingFee: 0,
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      });
      expect(await headerOf(s.invoice.id)).toEqual({ ...BLANK, notes: "two" });
      expect(await moneyOf(s.invoice.id)).toEqual(money);
      expect(await newRows(s)).toEqual([]);
      expect(update).toHaveBeenCalledTimes(0);
      expect(await revisedRows(s)).toHaveLength(2);
      expect(await termsRows(s)).toEqual([]); // the notes are not the payment terms
    },
    90_000,
  );

  it("a due date in the past, alone and with a line: OVERDUE both ways, and the preview says so first", async () => {
    const s = await seed({ shipped: false });
    const alone = { items: await linesOf(s), dueDate: "2026-01-05" };
    const seen = await preview(s, alone);
    expect(seen).toMatchObject({ statusAfter: "OVERDUE", totalAfter: 50 });
    expect(await headerOf(s.invoice.id)).toEqual(BLANK); // the preview writes nothing
    expect(await revisedRows(s)).toEqual([]);
    await patch(s, { ...alone, expectedUpdatedAt: await tokenOf(s.invoice.id) });
    expect(await moneyOf(s.invoice.id)).toMatchObject({ total: 50, status: "OVERDUE" });

    const t = await seed({ shipped: false });
    const both = {
      items: await linesOf(t, { [t.pA.id]: { qty: 8 } }),
      dueDate: "2026-01-05",
      notes: "late",
    };
    expect(await preview(t, both)).toMatchObject({ statusAfter: "OVERDUE", totalAfter: 40 });
    expect(await headerOf(t.invoice.id)).toEqual(BLANK);
    expect(await newRows(t)).toEqual([]);
    await patch(t, { ...both, expectedUpdatedAt: await tokenOf(t.invoice.id) });
    expect(await moneyOf(t.invoice.id)).toMatchObject({ total: 40, status: "OVERDUE" });
  }, 90_000);

  it("a new payment term with no due date moves the due date by its days, as the terms edit does", async () => {
    const s = await seed({ shipped: false });
    await patch(s, {
      paymentTermsLabel: "Net 30",
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    const i = await invoiceOf(s.invoice.id);
    const days = (i.dueDate!.getTime() - i.issueDate!.getTime()) / 86_400_000;
    expect(Math.round(days)).toBeGreaterThanOrEqual(29);
    expect(Math.round(days)).toBeLessThanOrEqual(30);
    expect(await termsRows(s)).toHaveLength(1);
  }, 90_000);

  it("a save that changes nothing: 200, nothing written, the token still good", async () => {
    const s = await seed({ shipped: false });
    const token = await tokenOf(s.invoice.id);
    await patch(s, {
      items: await linesOf(s),
      notes: "",
      terms: "",
      paymentTermsLabel: "",
      referenceNumber: "",
      subject: "",
      discount: 0,
      shippingFee: 0,
      expectedUpdatedAt: token,
    });
    expect(await tokenOf(s.invoice.id)).toBe(token);
    expect(await revisedRows(s)).toEqual([]);
  }, 90_000);

  it("a refused line leaves the notes unsaved: one transaction", async () => {
    const s = await seed({ shipped: false, filedA: true });
    await expect(
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
        notes: "lost with the line",
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(coded(409, "FILED_PERIOD_LOCKED"));
    expect(await headerOf(s.invoice.id)).toEqual(BLANK);
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  it("a stale or missing token with only the notes: 409 INVOICE_STALE, nothing written", async () => {
    const s = await seed({ shipped: false });
    const old = await tokenOf(s.invoice.id);
    await patch(s, { notes: "first editor", expectedUpdatedAt: old });
    for (const expectedUpdatedAt of [old, undefined])
      // eslint-disable-next-line no-await-in-loop
      await expect(patch(s, { notes: "second editor", expectedUpdatedAt })).rejects.toEqual(
        coded(409, "INVOICE_STALE"),
      );
    expect((await headerOf(s.invoice.id)).notes).toBe("first editor");
  }, 90_000);

  it.each([
    ["discount", { discount: 5 }],
    ["shipping", { shippingFee: 5 }],
    ["tracking number", { shippingTrackingNumber: "1Z-ACME" }],
  ])(
    "guard: a changed %s is still a 400, alone and with a line, notes included",
    async (_name, change) => {
      const s = await seed({ shipped: false });
      for (const items of [undefined, await linesOf(s, { [s.pA.id]: { qty: 8 } })])
        // eslint-disable-next-line no-await-in-loop
        await expect(
          patch(s, {
            items,
            notes: "not saved",
            ...change,
            expectedUpdatedAt: await tokenOf(s.invoice.id),
          }),
        ).rejects.toMatchObject({ status: 400 });
      expect(await headerOf(s.invoice.id)).toEqual(BLANK);
      expect(await newRows(s)).toEqual([]);
    },
    90_000,
  );

  it("the notes alone on one of two sibling invoices: that one only", async () => {
    const s = await seed({ siblings: true });
    await patch(s, { notes: "this one", expectedUpdatedAt: await tokenOf(s.invoice.id) });
    expect((await headerOf(s.invoice.id)).notes).toBe("this one");
    expect(await headerOf(s.sibling!.id)).toEqual(BLANK);
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  it("who may change the terms is who may edit the invoice: a Finance operator when the tenant allows it, both doors", async () => {
    const s = await seed({ shipped: false });
    const viaTerms = (dto: Record<string, unknown>) =>
      h.tenantCtx.run(s.tenantId, () =>
        h.invoicesService.updateTerms(s.invoice.id, dto as any, s.principal("OPERATOR")),
      );
    await expect(viaTerms({ dueDate: "2027-05-01" })).rejects.toMatchObject({ status: 403 });
    expect(await headerOf(s.invoice.id)).toEqual(BLANK);
    await h.prisma.policyValue.create({
      data: {
        tenantId: s.tenantId,
        key: "invoicing.issuedEditBy",
        scopeType: "TENANT",
        value: "admins-and-finance",
        reason: "W-2580 spec",
      },
    });
    await viaTerms({ dueDate: "2027-05-01" }); // before: 403 INVOICE_TERMS_ADMIN_ONLY
    expect((await headerOf(s.invoice.id)).dueDate).toBe("2027-05-01");
    await patch(
      s,
      { ...HEADER, dueDate: "2027-06-01", expectedUpdatedAt: await tokenOf(s.invoice.id) },
      "OPERATOR",
    );
    expect(await headerOf(s.invoice.id)).toEqual({ ...HEADER, dueDate: "2027-06-01" });
    const rows = await termsRows(s);
    expect(rows.map((r) => r.userId)).toEqual([s.users.OPERATOR, s.users.OPERATOR]);
    // W-2581: the tenant still allows Finance, this operator's Finance is off
    await h.prisma.user.update({
      where: { id: s.users.OPERATOR },
      data: { deniedPermissionGroups: ["FINANCE"] as any },
    });
    await expect(viaTerms({ dueDate: "2027-07-01" })).rejects.toMatchObject({ status: 403 });
    await expect(
      patch(
        s,
        { dueDate: "2027-07-01", expectedUpdatedAt: await tokenOf(s.invoice.id) },
        "OPERATOR",
      ),
    ).rejects.toEqual(refused("NOT_ADMIN"));
    expect((await headerOf(s.invoice.id)).dueDate).toBe("2027-06-01");
    expect(await termsRows(s)).toHaveLength(2);
  }, 90_000);

  it("guard: the notes alone with the switch off keep 409 ORDER_LINKED; a caller who may not edit gets NOT_ADMIN", async () => {
    const off = await seed({ on: false, shipped: false });
    await expect(
      patch(off, { notes: "no", expectedUpdatedAt: await tokenOf(off.invoice.id) }),
    ).rejects.toEqual(refused("ORDER_LINKED"));
    const s = await seed({ shipped: false });
    await expect(
      patch(s, { notes: "no", expectedUpdatedAt: await tokenOf(s.invoice.id) }, "OPERATOR"),
    ).rejects.toEqual(refused("NOT_ADMIN"));
    expect(await headerOf(s.invoice.id)).toEqual(BLANK);
  }, 90_000);

  // --- W-2581: a line's own note and the reason for a price ride with the line -------------------------------------------

  type LineChange = NonNullable<Parameters<typeof linesOf>[1]>[string];
  /** Both rows of line A: the sale's line and its invoice line. */
  const lineAOf = async (s: Seeded) => {
    const line = await lineOf(s.lineA.id);
    const row = (await invoiceOf(s.invoice.id)).items.find((i) => i.orderItemId === s.lineA.id)!;
    return { line, row };
  };
  const notesOfA = async (s: Seeded) => {
    const { line, row } = await lineAOf(s);
    return { order: line.notes, invoice: row.notes };
  };
  const saveA = async (s: Seeded, change: LineChange, more: Record<string, unknown> = {}) =>
    patch(s, {
      items: await linesOf(s, { [s.pA.id]: change }),
      ...more,
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });

  it.each([true, false])(
    "a line's own note alone (shipped %s): saved with the line, 0 stock rows, same total; cleared the same way",
    async (shipped) => {
      const s = await seed({ shipped, paid: 20 });
      const money = await moneyOf(s.invoice.id);
      const body = { items: await linesOf(s, { [s.pA.id]: { notes: "Blue ones" } }) };
      expect((await preview(s, body)).saleEdit?.byAnswer.KEPT).toMatchObject({
        wouldRefuse: null,
        totalAfter: 50,
        stock: [],
      });
      expect(await notesOfA(s)).toEqual({ order: null, invoice: null }); // the preview writes nothing
      await saveA(s, { notes: "Blue ones" }); // before: 409 ORDER_LINKED
      expect(await notesOfA(s)).toEqual({ order: "Blue ones", invoice: "Blue ones" });
      await saveA(s, { notes: undefined }); // the edit page leaves an emptied note out
      expect(await notesOfA(s)).toEqual({ order: null, invoice: null });
      expect(await newRows(s)).toEqual([]);
      expect(await moneyOf(s.invoice.id)).toEqual(money);
      expect(await revisedRows(s)).toHaveLength(2);
      await expectParity(s);
    },
    90_000,
  );

  it.each([
    ["KEPT", []],
    ["CAME_BACK", [2]],
  ] as const)(
    "a line's note beside its own cut, %s: both saved, the invoice's notes too",
    async (answer, rows) => {
      const s = await seed();
      await saveA(
        s,
        { qty: 8, notes: "Two were broken" },
        { notes: "Call first", shippedLines: [{ orderItemId: s.lineA.id, answer }] },
      ); // before: 200 and the line's note was gone
      expect(await notesOfA(s)).toEqual({ order: "Two were broken", invoice: "Two were broken" });
      expect((await headerOf(s.invoice.id)).notes).toBe("Call first");
      expect((await newRows(s)).map((r) => Number(r.quantity))).toEqual(rows);
      expect(await invoiceQtyOf(s, s.pA.id)).toBe(8);
      await expectParity(s);
    },
    90_000,
  );

  it("a note on one line while another line is cut, and on a line added in the same save", async () => {
    const s = await seed({ shipped: false, withB: true });
    const items = await linesOf(s, { [s.pA.id]: { notes: "Blue ones" }, [s.pB.id]: { qty: 4 } });
    await patch(s, {
      items: [
        ...items,
        { productId: s.pC.id, description: "C", qty: 1, unitPrice: 5, notes: "New here" },
      ],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    expect(await notesOfA(s)).toEqual({ order: "Blue ones", invoice: "Blue ones" });
    const added = (await invoiceOf(s.invoice.id)).items.find((i) => i.productId === s.pC.id);
    expect(added?.notes).toBe("New here");
    await expectParity(s);
  }, 90_000);

  it("a note only the invoice line holds (typed on an old draft) stays when another line is cut", async () => {
    const s = await seed({ shipped: false, withB: true });
    const { row } = await lineAOf(s);
    await h.prisma.invoiceItem.update({ where: { id: row.id }, data: { notes: "From the draft" } });
    await patch(s, {
      items: await linesOf(s, { [s.pB.id]: { qty: 4 } }),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    expect((await notesOfA(s)).invoice).toBe("From the draft");
  }, 90_000);

  it.each([
    ["note", { notes: "Waived" }],
    ["wording", { description: "Late charge" }],
  ])(
    "a changed %s on a line that is not on the sale (a fee) is refused in words, never dropped",
    async (_what, change) => {
      const s = await seed({ shipped: false });
      const fee = await h.prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.invoice.id,
          description: "Fee",
          systemKind: "NSF_FEE",
          qty: 1,
          unitPrice: 0,
          subtotal: 0,
        },
      });
      const items = (await linesOf(s, { [s.pA.id]: { qty: 8 } })).map((it) =>
        it.id === fee.id ? { ...it, ...change } : it,
      );
      const expectedUpdatedAt = await tokenOf(s.invoice.id);
      for (const ask of [preview, patch])
        // eslint-disable-next-line no-await-in-loop
        await expect(ask(s, { items, expectedUpdatedAt })).rejects.toMatchObject({
          status: 400,
          message: "This line is not part of the sale and can't change here.",
        });
      await expectUntouched(s);
    },
    90_000,
  );

  describe("W-2614: a returned-check fee line stored with an old tax rate", () => {
    /** The 50.00 sale with a 25.00 fee stored at 7%, its 1.75 in the invoice's tax, paid in full: 76.75. */
    async function withTaxedFee(systemKind: "NSF_FEE" | null) {
      const s = await seed({ shipped: false, paid: 76.75 });
      const fee = await h.prisma.invoiceItem.create({
        data: {
          tenantId: s.tenantId,
          invoiceId: s.invoice.id,
          description: `${NSF_FEE_DESCRIPTION_PREFIX} check 1001`,
          systemKind,
          qty: 1,
          unitPrice: 25,
          subtotal: 25,
          taxRate: 0.07,
        },
      });
      await h.prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { subtotal: 75, taxAmount: 1.75, total: 76.75, status: "PAID" },
      });
      /** The lines as the edit page sends them: the fee always at rate 0. */
      const sent = async (qty: number) =>
        (await linesOf(s, { [s.pA.id]: { qty } })).map((it) =>
          it.id === fee.id ? { ...it, taxRate: 0 } : it,
        );
      const feeRow = async () => {
        const f = await h.prisma.invoiceItem.findUniqueOrThrow({ where: { id: fee.id } });
        return [Number(f.subtotal), Number(f.taxRate)];
      };
      const figures = async () => {
        const i = await h.prisma.invoice.findUniqueOrThrow({ where: { id: s.invoice.id } });
        return [Number(i.subtotal), Number(i.taxAmount), Number(i.total), i.status];
      };
      return { s, sent, feeRow, figures };
    }

    it.each([
      ["stamped", "NSF_FEE" as const],
      ["an old row with no systemKind", null],
    ])(
      "%s: a quantity change saves; the fee stays, its old tax leaves the total and becomes credit, as the preview said",
      async (_what, systemKind) => {
        const { s, sent, feeRow, figures } = await withTaxedFee(systemKind);
        const { byAnswer } = (await previewOf(s, { items: await sent(8) })).saleEdit!;
        expect(byAnswer.KEPT).toMatchObject({
          wouldRefuse: null,
          totalAfter: 65,
          creditCreated: 11.75,
        });
        expect(await feeRow()).toEqual([25, 0.07]); // a preview writes nothing
        await patch(s, { items: await sent(8), expectedUpdatedAt: await tokenOf(s.invoice.id) });
        expect(await figures()).toEqual([65, 0, 65, "PAID"]);
        expect(await feeRow()).toEqual([25, 0]);
        const credit = await h.prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });
        expect(credit.map((c) => Number(c.balance))).toEqual([11.75]);
        await patch(s, { items: await sent(6), expectedUpdatedAt: await tokenOf(s.invoice.id) });
        expect(await figures()).toEqual([55, 0, 55, "PAID"]);
      },
      90_000,
    );

    it("only the due date changes: saved, no line and no money moves", async () => {
      const { s, sent, feeRow, figures } = await withTaxedFee("NSF_FEE");
      await patch(s, {
        items: await sent(10),
        dueDate: "2026-12-31",
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      });
      expect(await figures()).toEqual([75, 1.75, 76.75, "PAID"]);
      expect(await feeRow()).toEqual([25, 0.07]);
      expect(await h.prisma.advancePayment.count({ where: { tenantId: s.tenantId } })).toBe(0);
    }, 90_000);
  });

  it("W-2854: a new price for a special-price customer saves with no reason; a reason alone then changes only the text", async () => {
    const s = await seed({ shipped: false });
    await h.prisma.customer.update({
      where: { id: s.order.customerId },
      data: { pricingTier: 3 },
    });
    await h.prisma.product.update({ where: { id: s.pA.id }, data: { priceTier3: "4.00" } });
    await saveA(s, { unitPrice: 4.5 });
    expect((await lineAOf(s)).line).toMatchObject({
      overrideReason: null,
      overriddenBy: s.users.TENANT_ADMIN,
    });
    await saveA(s, { unitPrice: 4.5, overrideReason: " Agreed by phone " });
    const { line, row } = await lineAOf(s);
    for (const l of [line, row])
      expect({ ...l, unitPrice: Number(l.unitPrice) }).toMatchObject({
        unitPrice: 4.5,
        overrideReason: "Agreed by phone",
        overriddenBy: s.users.TENANT_ADMIN,
      });
    expect((await moneyOf(s.invoice.id)).total).toBe(45);
    expect(await newRows(s)).toEqual([]);
  }, 90_000);

  it("a reason sent beside an unchanged price changes nothing about it (its author stays)", async () => {
    const s = await seed({ shipped: false });
    await saveA(s, { qty: 8, overrideReason: "Not a new price" });
    expect((await lineAOf(s)).line).toMatchObject({ overrideReason: null, overriddenBy: null });
  }, 90_000);

  it.each([
    ["with its box size", 5],
    ["with no box size on the row", null],
  ])(
    "an old boxed line stored with 2 boxes and no pieces, %s, only the invoice's notes changed: 0 stock rows, same total",
    async (_what, unitsPerBox) => {
      const s = await seed();
      await h.prisma.product.update({
        where: { id: s.pA.id },
        data: { unitsPerBox: 5, pricePerUnit: 25 },
      });
      const boxed = { boxes: 2, pieces: null, unitsPerBox, unitPrice: 25 }; // 2 boxes of 5 at $25 = the same $50
      await h.prisma.orderItem.update({ where: { id: s.lineA.id }, data: boxed });
      const { row } = await lineAOf(s);
      await h.prisma.invoiceItem.update({ where: { id: row.id }, data: boxed });
      const money = await moneyOf(s.invoice.id);
      // the edit page posts a boxed line's split, a missing count of pieces as 0
      await saveA(s, { boxes: 2, pieces: 0 }, { notes: "Leave at the back door" });
      expect((await headerOf(s.invoice.id)).notes).toBe("Leave at the back door");
      expect(await newRows(s)).toEqual([]);
      expect(await moneyOf(s.invoice.id)).toEqual(money);
      expect(await invoiceQtyOf(s, s.pA.id)).toBe(10);
      await expectParity(s);
    },
    90_000,
  );

  // --- W-2581: an emptied due date, the lock's own token check, and the words of a refused detail -------------------------

  it("an emptied due date (null): cleared with its terms label, alone and with a line; an OVERDUE invoice is SENT again", async () => {
    for (const change of [{}, { qty: 8 }]) {
      const s = await seed({ shipped: false });
      await h.prisma.invoice.update({
        where: { id: s.invoice.id },
        data: { dueDate: new Date("2026-01-05"), paymentTermsLabel: "Net 30", status: "OVERDUE" },
      });
      const body = { items: await linesOf(s, { [s.pA.id]: change }), dueDate: null };
      const seen = await preview(s, body);
      expect(seen.statusAfter).toBe("SENT");
      expect(seen.balanceAfter).toBe(seen.totalAfter); // W-2591: nothing is paid, so all of it is due
      await patch(s, { ...body, expectedUpdatedAt: await tokenOf(s.invoice.id) }); // before: 200, the old date stayed
      expect(await headerOf(s.invoice.id)).toEqual(BLANK);
      expect((await moneyOf(s.invoice.id)).status).toBe("SENT");
      expect(await termsRows(s)).toHaveLength(1);
    }
  }, 90_000);

  it("a preview that changes nothing still says what is due (W-2591)", async () => {
    const s = await seed({ shipped: false });
    const seen = await preview(s, { items: await linesOf(s, {}) });
    expect(seen.totalAfter).toBeGreaterThan(0);
    expect(seen.balanceAfter).toBe(seen.totalAfter);
  }, 90_000);

  it("an old token straight into saveSaleHeader: the check under the lock refuses it, nothing written", async () => {
    const s = await seed({ shipped: false });
    const old = await tokenOf(s.invoice.id);
    await patch(s, { notes: "first editor", expectedUpdatedAt: old });
    const dto = { notes: "second editor" } as any;
    const header = saleHeaderOf(await invoiceOf(s.invoice.id), dto, s.principal("TENANT_ADMIN"))!;
    await expect(
      h.tenantCtx.run(s.tenantId, () =>
        saveSaleHeader(h.prisma as any, s.invoice.id, dto, header, { expectedUpdatedAt: old }),
      ),
    ).rejects.toEqual(coded(409, "INVOICE_STALE"));
    expect((await headerOf(s.invoice.id)).notes).toBe("first editor");
    expect(await revisedRows(s)).toHaveLength(1);
  }, 90_000);

  it.each([
    [
      "one detail",
      { discount: 5 },
      "The discount can't change on a sent sale. Put it back, then save your other changes.",
    ],
    [
      "two",
      { discount: 5, shippingFee: 5 },
      "The discount and shipping can't change on a sent sale. Put them back, then save your other changes.",
    ],
    [
      "three",
      { discount: 5, shippingFee: 5, depositPercent: 50 },
      "The discount, shipping, and deposit can't change on a sent sale. Put them back, then save your other changes.",
    ],
    [
      "the tracking",
      { shippingTrackingNumber: "1Z-ACME" },
      "Tracking is changed in the Shipment card on the order. Put it back, then save your other changes.",
    ],
    [
      "the tracking and a detail",
      { shippingTrackingNumber: "1Z-ACME", discount: 5 },
      "The discount can't change on a sent sale. Tracking is changed in the Shipment card on the order. Put them back, then save your other changes.",
    ],
  ])("the words for %s that can't change here", async (_what, change, message) => {
    const s = await seed({ shipped: false });
    await expect(
      patch(s, { ...change, expectedUpdatedAt: await tokenOf(s.invoice.id) }),
    ).rejects.toMatchObject({ status: 400, message });
  });

  // --- filed month: characterise master's order-edit answer first --------------------------------------------------------

  it("all-regulated sale in a filed month: master's order edit refuses (FILED_PERIOD_LOCKED), and so does the invoice edit, 0 rows", async () => {
    const s = await seed({ shipped: false, filedA: true });
    // Characterisation: the order editor's own answer on master. If this is ever a 200, stop and report HIGH.
    await expect(
      h.tenantCtx.run(s.tenantId, () =>
        h.orders.updateOrderItems(
          s.order.id,
          { replaceAll: false, items: [{ id: s.lineA.id, qty: 8 }] },
          s.principal("TENANT_ADMIN"),
        ),
      ),
    ).rejects.toEqual(coded(409, "FILED_PERIOD_LOCKED"));
    await expect(
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(coded(409, "FILED_PERIOD_LOCKED")); // today: 409 ORDER_LINKED
    expect(await newRows(s)).toEqual([]);
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(50);
  }, 90_000);

  // --- B1593: the sale edit's money refusals (decision 2026-12-02, PR 2 as shrunk by the sequencing addendum) ------------

  /** A live (ISSUED) credit note on the sale invoice: one item of 4 units / $20, citing line A's invoice line or no line. */
  async function creditA(s: Seeded, cited = true, qty = 4, amount = 20) {
    const invLineA = await h.prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id, orderItemId: s.lineA.id },
    });
    const cn = await h.prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.order.customerId,
        invoiceId: s.invoice.id,
        creditNoteNumber: `CN-B1593-${RUN}-${tenantSeq}-${randomUUID().slice(0, 4)}`,
        amount,
        status: "ISSUED",
        items: {
          create: [
            { tenantId: s.tenantId, invoiceItemId: cited ? invLineA.id : null, qty, amount },
          ],
        },
      } as any,
      include: { items: true },
    });
    return { cn, invLineA };
  }
  const cutA = async (s: Seeded, qty: number, shipped = true) =>
    patch(s, {
      items: await linesOf(s, { [s.pA.id]: { qty } }),
      ...(shipped ? { shippedLines: [{ orderItemId: s.lineA.id, answer: "KEPT" }] } : {}),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
  /** Nothing written: no stock row, A still 10 on the sale, the invoice still 50.00. */
  async function expectUntouched(s: Seeded) {
    expect(await newRows(s)).toEqual([]);
    expect(Number((await lineOf(s.lineA.id)).qty)).toBe(10);
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(50);
  }
  const belowCredit = (invLineAId: string, qty: number) =>
    coded(409, "ORDER_EDIT_BELOW_CREDIT", {
      invoiceId: expect.any(String),
      invoiceItemId: invLineAId,
      credited: expect.objectContaining({ qty: 4, amount: 20 }),
      next: { qty, subtotal: qty * 5 },
    });

  it("REG-B1593 S1 (W-1900): not shipped, 20 paid, A cut 10 to 3 through PATCH /invoices: 200, the row lowered to 15.00 and 5.00 kept as credit", async () => {
    const s = await seed({ shipped: false, paid: 20 });
    await cutA(s, 3, false); // wrong value before W-1900: 409 ORDER_EDIT_WOULD_OVERPAY {paid 20, projectedTotal 15, excess 5}
    const inv = await invoiceOf(s.invoice.id);
    expect({ status: inv.status, total: Number(inv.total) }).toEqual({ status: "PAID", total: 15 });
    const payments = await h.prisma.invoicePayment.findMany({ where: { invoiceId: s.invoice.id } });
    expect(payments.map((p) => Number(p.amount))).toEqual([15]);
    const adv = await h.prisma.advancePayment.findMany({
      where: { sourcePaymentId: payments[0].id },
    });
    expect(adv.map((a) => Number(a.amount))).toEqual([5]);
  }, 90_000);

  it("REG-B1593 S2 guard: not shipped, 20 paid, A cut 10 to 4 (total 20): 200, status PAID", async () => {
    const s = await seed({ shipped: false, paid: 20 });
    await cutA(s, 4, false);
    const inv = await invoiceOf(s.invoice.id);
    expect({ status: inv.status, total: Number(inv.total) }).toEqual({ status: "PAID", total: 20 });
    await expectParity(s);
  }, 90_000);

  it.each([true, false])(
    "REG-B1593 S3 (shipped %s): a credit note cites 4 of line A, the sale edit cuts A to 2: 409 ORDER_EDIT_BELOW_CREDIT naming line A, 0 rows, invoice unchanged",
    async (shipped) => {
      const s = await seed({ shipped });
      const { cn, invLineA } = await creditA(s);
      // shipped: green with B1595 in the base (guard). Not shipped (F2): red pre-R4, 200 with A rebuilt to 2 (total 10).
      await expect(cutA(s, 2, shipped)).rejects.toEqual(belowCredit(invLineA.id, 2));
      await expectUntouched(s);
      const item = await h.prisma.creditNoteItem.findUniqueOrThrow({
        where: { id: cn.items[0].id },
      });
      expect(await h.prisma.invoiceItem.count({ where: { id: item.invoiceItemId! } })).toBe(1);
    },
    90_000,
  );

  // --- W-2579 (B1626): a staff edit never lowers a line with a live credit memo ----------------------------------------

  /** Every row a sale edit can write, for this tenant. */
  async function everyRow(s: Seeded) {
    const w = { where: { tenantId: s.tenantId }, orderBy: { id: "asc" as const } };
    const p = h.prisma;
    return Promise.all(
      [
        p.order,
        p.orderItem,
        p.orderRevision,
        p.invoice,
        p.invoiceItem,
        p.invoicePayment,
        p.advancePayment,
        p.creditNote,
        p.creditNoteItem,
        p.return,
        p.returnItem,
        p.stockMovement,
        p.deliveryMutation,
        p.product,
        p.auditLog,
        p.regulatedSalesLedger,
      ].map((model: any) => model.findMany(w)),
    );
  }

  it("REG-B1626: a line of 10 with 2 credited can't be cut to 8: 409, 0 rows", async () => {
    const s = await seed();
    const { invLineA } = await creditA(s, true, 2, 10);
    const before = await everyRow(s);
    // Today: saves (8 is above the 2 credited), the invoice reads 40.00 with 10.00 also credited.
    await expect(cutA(s, 8)).rejects.toEqual(
      coded(409, "ORDER_EDIT_BELOW_CREDIT", { invoiceItemId: invLineA.id, by: "lowered" }),
    );
    expect(await everyRow(s)).toEqual(before);
    // W-2582: the preview hands the screen the same refusal, with the line's name and its memo.
    const out = await previewOf(s, { items: await linesOf(s, { [s.pA.id]: { qty: 8 } }) });
    const floor = {
      by: "lowered",
      productName: expect.any(String),
      creditNoteId: expect.any(String),
    };
    expect(out.saleEdit?.byAnswer.KEPT).toMatchObject(floor);
    expect(out.creditedBefore).toBe(10);
  }, 90_000);

  it("REG-B1626: an amount-only cut of the credited line is 409, 0 rows", async () => {
    const s = await seed();
    await creditA(s, true, 2, 10);
    const before = await everyRow(s);
    await expect(
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { unitPrice: 4 } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(coded(409, "ORDER_EDIT_BELOW_CREDIT", { by: "lowered" }));
    expect(await everyRow(s)).toEqual(before);
  }, 90_000);

  it("REG-B1626 guard: the credited line raised 10 to 12 passes", async () => {
    const s = await seed();
    await creditA(s, true, 2, 10);
    await cutA(s, 12);
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(60);
  }, 90_000);

  it("REG-B1626 guard: cutting another, uncredited line passes", async () => {
    const s = await seed({ withB: true });
    await creditA(s, true, 2, 10);
    await patch(s, {
      items: await linesOf(s, { [s.pB.id]: { qty: 3 } }),
      shippedLines: [{ orderItemId: s.lineB.id, answer: "KEPT" }],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(62);
  }, 90_000);

  it("REG-B1626 guard: a voided credit memo is not live, so the line can go down", async () => {
    const s = await seed();
    const { cn } = await creditA(s, true, 2, 10);
    await h.prisma.creditNote.update({ where: { id: cn.id }, data: { status: "VOID" } });
    await cutA(s, 8);
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(40);
  }, 90_000);

  it("REG-B1593 S5: a credit-note item citing no line refuses a cut of A 10 to 8, and an increase of A 10 to 12 still passes", async () => {
    const s = await seed();
    await creditA(s, false);
    // Guard with B1595 in the base (pre-B1595: 200 and 200).
    await expect(cutA(s, 8)).rejects.toEqual(
      coded(409, "ORDER_EDIT_BELOW_CREDIT", { uncited: true }),
    );
    await expectUntouched(s);
    await cutA(s, 12);
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(60);
    await expectParity(s);
  }, 90_000);

  it("REG-B1593 S6 Race A: a credit note citing 4 of A commits after the translator's read and before the engine: 409 ORDER_EDIT_BELOW_CREDIT, 0 rows", async () => {
    const s = await seed();
    const invLineA = await h.prisma.invoiceItem.findFirstOrThrow({
      where: { invoiceId: s.invoice.id, orderItemId: s.lineA.id },
    });
    const real = h.orders.updateOrderItems.bind(h.orders) as (...a: any[]) => Promise<any>;
    jest.spyOn(h.orders, "updateOrderItems").mockImplementation((async (...args: any[]) => {
      await creditA(s); // committed on its own, before the edit transaction opens
      return real(...args);
    }) as any);
    // Guard with B1595 in the base (the floor reads the credit under the billing lock); any pre-lock design is 200 here.
    await expect(cutA(s, 2)).rejects.toEqual(belowCredit(invLineA.id, 2));
    await expectUntouched(s);
  }, 90_000);

  it("REG-B1593 S7: correctIssued off, a PARTIAL sale invoice (20 paid) raised 10 to 12: 409 INVOICE_EDIT_REFUSED PAID, 0 rows", async () => {
    const s = await seed({ paid: 20, correctIssued: false });
    // Red (pre-R3): 200, PARTIAL, total 60 (the sale door ignored the tenant's IF-2a switch).
    await expect(cutA(s, 12)).rejects.toEqual(refused("PAID"));
    await expectUntouched(s);
    expect(await revisedRows(s)).toHaveLength(0);
  }, 90_000);

  it("REG-B1593 S9: every price on the sale set to 0: 409 INVOICE_EDIT_REFUSED ZERO_TOTAL, 0 rows", async () => {
    const s = await seed({ shipped: false });
    // Red (pre-R3): 200, total 0.00.
    await expect(
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { unitPrice: 0 } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(refused("ZERO_TOTAL"));
    await expectUntouched(s);
    expect(Number((await lineOf(s.lineA.id)).unitPrice)).toBe(5);
  }, 90_000);

  it("REG-B1593 S10 guard: an open CARD request for the customer does not refuse the sale edit (A raised 10 to 12): 200", async () => {
    const s = await seed();
    await h.prisma.buyerPaymentRequest.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.order.customerId,
        invoiceId: s.invoice.id,
        kind: "CARD",
        status: "PENDING",
        amount: 50,
      },
    });
    await cutA(s, 12); // R1: no open-request refusal on the sale door
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(60);
    await expectParity(s);
  }, 90_000);

  it("REG-B1593 S11 guard: a price-only sale edit of A in a filed month: 409 FILED_PERIOD_LOCKED, 0 rows", async () => {
    const s = await seed({ filedA: true });
    await expect(
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { unitPrice: 4 } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(coded(409, "FILED_PERIOD_LOCKED"));
    await expectUntouched(s);
  }, 90_000);

  it("REG-B1593 C2: the same cut below credit from PATCH /invoices/:id (switch on) and from the order edit gets the same 409", async () => {
    const s = await seed();
    const { invLineA } = await creditA(s);
    const body = (e: any) => {
      const r = e?.response ?? {};
      return {
        status: e?.status,
        code: r.code,
        invoiceId: r.invoiceId,
        invoiceItemId: r.invoiceItemId,
        orderItemId: r.orderItemId,
        by: r.by,
        credited: r.credited,
        next: r.next,
      };
    };
    const viaInvoice = body(await cutA(s, 2).catch((e) => e));
    const viaOrder = body(
      await h.tenantCtx
        .run(s.tenantId, () =>
          h.orders.updateOrderItems(
            s.order.id,
            {
              replaceAll: false,
              items: [{ id: s.lineA.id, qty: 2, unitPrice: 5, billOnly: true }],
            } as any,
            s.principal("TENANT_ADMIN"),
          ),
        )
        .catch((e) => e),
    );
    expect(viaInvoice).toEqual(viaOrder);
    expect(viaInvoice).toMatchObject({
      status: 409,
      code: "ORDER_EDIT_BELOW_CREDIT",
      invoiceId: s.invoice.id,
      invoiceItemId: invLineA.id,
      orderItemId: s.lineA.id,
    });
    await expectUntouched(s);
  }, 90_000);

  it("REG-B1593 S12: a void that commits after the translator's read refuses the sale edit 409 INVOICE_STALE, 0 rows", async () => {
    const s = await seed({ shipped: false });
    const real = h.orders.updateOrderItems.bind(h.orders) as (...a: any[]) => Promise<any>;
    jest.spyOn(h.orders, "updateOrderItems").mockImplementation((async (...args: any[]) => {
      await h.prisma.invoice.update({ where: { id: s.invoice.id }, data: { status: "VOID" } });
      return real(...args); // the void is committed before the edit transaction opens
    }) as any);
    await expect(cutA(s, 8, false)).rejects.toEqual(coded(409, "INVOICE_STALE"));
    expect(await newRows(s)).toEqual([]);
    expect(Number((await lineOf(s.lineA.id)).qty)).toBe(10);
  }, 90_000);

  it("REG-B1593 S11b: a filing locked after the order door's pre-lock check, A's SALE row booked on the invoice: the seam refuses 409 FILED_PERIOD_LOCKED in the transaction, 0 rows", async () => {
    const s = await seed({ filedA: "late" });
    const real = h.invoicesService.resyncOrderInvoicesForEdit.bind(h.invoicesService) as (
      ...a: any[]
    ) => Promise<any>;
    const resync = jest
      .spyOn(h.invoicesService, "resyncOrderInvoicesForEdit")
      .mockImplementation((async (...args: any[]) => {
        await s.lockFiling(); // committed on its own, inside the edit, before the restatement
        return real(...args);
      }) as any);
    // Red without the seam's `assertSalesNotLockedForEdit` (reading): nothing in the transaction asks the filing lock
    // before the rows are rewritten, so the answer is a 200 or the ledger guard's LEDGER_PERIOD_LOCKED, never this code.
    await expect(
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { unitPrice: 4 } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      }),
    ).rejects.toEqual(coded(409, "FILED_PERIOD_LOCKED"));
    expect(resync).toHaveBeenCalledTimes(1);
    await expectUntouched(s);
  }, 90_000);

  // W-2604: Undo is this pair of saves. Nothing may be left over, or the screen's button would promise what it can't do.
  it.each([
    ["a raise", 12, 10],
    ["a lower that came back", 8, 10],
  ])(
    "W-2604 %s, then the save back to 10: stock, totals, status and order quantities equal the start",
    async (_what, to, back) => {
      const s = await seed({});
      const state = async () => {
        const inv = await invoiceOf(s.invoice.id);
        const line = await lineOf(s.lineA.id);
        return {
          onHand: await onHand(s.pA.id),
          total: Number(inv.total),
          tax: Number(inv.taxAmount),
          status: inv.status,
          billed: await invoiceQtyOf(s, s.pA.id),
          ordered: Number(line.qty),
          delivered: Number(line.deliveredQty),
        };
      };
      const start = await state();
      for (const qty of [to, back]) {
        await patch(s, {
          items: await linesOf(s, { [s.pA.id]: { qty } }),
          expectedUpdatedAt: await tokenOf(s.invoice.id),
          ...(qty < (await state()).billed
            ? { shippedLines: [{ orderItemId: s.lineA.id, answer: "CAME_BACK" }] }
            : {}),
        });
      }
      expect(await state()).toEqual(start);
      await expectParity(s);
    },
    90_000,
  );

  // --- W-2601 (M6): a return or a credit memo on one line holds that line only -----------------------------------------

  /** The Credit memo screen's own capture (goods back): a RECEIVED return citing the invoice line, and its credit. */
  async function memoWithGoodsBack(s: Seeded, productId: string, pieces: number) {
    const prisma = h.prisma as any;
    const systemConfig = new SystemConfigService(
      prisma,
      new EncryptionService({ get: () => undefined } as any),
    );
    const numbering = new NumberingService(prisma);
    const ledger = new RegulatedLedgerService(prisma);
    const gateway = { emitCreditNoteCreated: jest.fn() };
    const creditNotes = Object.assign(Object.create(CreditNotesService.prototype), {
      prisma,
      gateway,
      ledger,
      numbering,
      commissionEngine: {
        syncInvoiceCommissionSafe: async () => undefined,
        syncOrderInvoices: async () => undefined,
        removeInvoiceCommission: async () => undefined,
      },
      logger: new Logger("w2601-credit"),
    });
    const inline: any = Object.assign(Object.create(InlineReturnsService.prototype), {
      prisma,
      gateway,
      ledger,
      creditNotes,
      numbering,
      addonService: { hasAddon: async () => false },
      quoteService: new (InlineReturnsQuoteService as any)(prisma, systemConfig, undefined, {
        getEffectiveMode: async () => "ship",
      }),
      idempotency: new IdempotencyService(),
    });
    await h.tenantCtx.run(s.tenantId, () =>
      inline.capture(
        {
          customerId: s.order.customerId,
          orderId: s.order.id,
          returnKey: `w2601-${randomUUID()}`,
          resolution: "STORE_CREDIT",
          items: [{ productId, boxes: 0, pieces, restock: true }],
        },
        s.principal("OPERATOR"),
        "credit-memo",
      ),
    );
    s.baseline = await h.prisma.stockMovement.count({ where: { tenantId: s.tenantId } });
  }
  const creditRows = async (s: Seeded) => ({
    returns: await h.prisma.returnItem.findMany({
      where: { tenantId: s.tenantId },
      select: { qty: true, sourceInvoiceItemId: true, return: { select: { status: true } } },
    }),
    memos: await h.prisma.creditNote.findMany({
      where: { tenantId: s.tenantId },
      select: { amount: true, status: true },
    }),
  });
  /** A return row written by hand: tied to `sourceInvoiceItemId`, or (null) to no line, as the order page's return is. */
  const returnRow = (s: Seeded, sourceInvoiceItemId: string | null, status = "RECEIVED") =>
    h.prisma.return.create({
      data: {
        tenantId: s.tenantId,
        returnNumber: `RET-W2601-${randomUUID().slice(0, 8)}`,
        orderId: s.order.id,
        customerId: s.order.customerId,
        reason: "DAMAGED",
        status: status as any,
        items: {
          create: [{ tenantId: s.tenantId, productId: s.pA.id, qty: 2, sourceInvoiceItemId }],
        },
      } as any,
    });
  const invLineOf = (s: Seeded, orderItemId: string) =>
    h.prisma.invoiceItem.findFirstOrThrow({ where: { invoiceId: s.invoice.id, orderItemId } });
  const locked = coded(409, "LINE_ALREADY_DELIVERED");
  const cutB4 = async (s: Seeded) =>
    patch(s, {
      items: await linesOf(s, { [s.pB.id]: { qty: 4 } }),
      shippedLines: [{ orderItemId: s.lineB.id, answer: "KEPT" }],
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });

  it("REG-W2601: 2 of 10 came back on a credit memo, A raised to 12: shelf 90, invoice bills 12, the memo stays; a second save changes nothing", async () => {
    const s = await seed();
    await memoWithGoodsBack(s, s.pA.id, 2);
    expect(await onHand(s.pA.id)).toBe(92);
    const cited = (await invLineOf(s, s.lineA.id)).id;
    expect((await creditByLineOf(h.prisma, s.invoice.id, [cited])).creditByLine?.[cited]).toEqual({
      qty: 2,
      amount: 10, // 2 x $5 once: the return item's subtotal, no credit memo item beside it
      items: 0,
    });
    const before = await creditRows(s);
    expect(before.returns).toEqual([
      expect.objectContaining({ sourceInvoiceItemId: (await invLineOf(s, s.lineA.id)).id }),
    ]);
    const raise = async () =>
      patch(s, {
        items: await linesOf(s, { [s.pA.id]: { qty: 12 } }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      });
    await raise(); // saved on the base too (a locked line accepts a raise); the pins are stock and the memo
    expect(await onHand(s.pA.id)).toBe(90);
    expect(await invoiceQtyOf(s, s.pA.id)).toBe(12);
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(60);
    // the restatement may rewrite the invoice line: the return follows it, qty and memo as they were
    const line = (await invLineOf(s, s.lineA.id)).id;
    expect(await creditRows(s)).toEqual({
      memos: before.memos,
      returns: before.returns.map((r) => ({ ...r, sourceInvoiceItemId: line })),
    });
    await expectParity(s);
    const rows = await newRows(s);
    await raise();
    expect(await newRows(s)).toEqual(rows);
    expect(await onHand(s.pA.id)).toBe(90);
  }, 120_000);

  it("REG-W2601: the memo is on A, B is cut 5 to 4 with came back: shelf and money right, once", async () => {
    const s = await seed({ withB: true });
    await memoWithGoodsBack(s, s.pA.id, 2);
    const cutB = async () =>
      patch(s, {
        items: await linesOf(s, { [s.pB.id]: { qty: 4 } }),
        shippedLines: [{ orderItemId: s.lineB.id, answer: "CAME_BACK" }],
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      });
    await cutB();
    expect(await onHand(s.pB.id)).toBe(96);
    expect(await onHand(s.pA.id)).toBe(92);
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(66);
    await expectParity(s);
    const rows = await newRows(s);
    await patch(s, {
      items: await linesOf(s),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    expect(await newRows(s)).toEqual(rows);
  }, 120_000);

  it("REG-W2601: the returned line itself can't go down: 409 lowered, nothing written", async () => {
    const s = await seed();
    await memoWithGoodsBack(s, s.pA.id, 2);
    await expect(cutA(s, 9)).rejects.toEqual(
      coded(409, "ORDER_EDIT_BELOW_CREDIT", { by: "lowered" }),
    );
    await expectUntouched(s);
  }, 120_000);

  it("W-2601 guard: a return that names no line keeps the lock on every delivered line; cancelled, the lines open again", async () => {
    const s = await seed({ withB: true });
    const ret = await returnRow(s, null);
    await expect(cutB4(s)).rejects.toEqual(locked);
    expect(await newRows(s)).toEqual([]);
    await h.prisma.return.update({ where: { id: ret.id }, data: { status: "CANCELLED" } });
    await cutB4(s);
    expect(await onHand(s.pB.id)).toBe(95); // KEPT: nothing back on the shelf
    expect(Number((await invoiceOf(s.invoice.id)).total)).toBe(66);
  }, 120_000);

  it("W-2601 guard: a return naming a line of a voided invoice, or one of two returns naming none, keeps the lock", async () => {
    const s = await seed({ withB: true });
    await returnRow(s, (await invLineOf(s, s.lineA.id)).id);
    const dead = await h.prisma.invoice.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.order.customerId,
        orderId: s.order.id,
        invoiceNumber: `INV-W2601-${randomUUID().slice(0, 8)}`,
        status: "VOID",
        subtotal: 10,
        total: 10,
        items: {
          create: [
            { tenantId: s.tenantId, description: "old", qty: 2, unitPrice: 5, subtotal: 10 },
          ],
        },
      } as any,
      include: { items: true },
    });
    await returnRow(s, (dead as any).items[0].id);
    await expect(cutB4(s)).rejects.toEqual(locked);
    expect(await newRows(s)).toEqual([]);
  }, 120_000);
  /** A credit memo of `qty`/`amount` citing the invoice line of one order line. */
  const creditLine = async (s: Seeded, orderItemId: string, qty: number, amount: number) =>
    h.prisma.creditNote.create({
      data: {
        tenantId: s.tenantId,
        customerId: s.order.customerId,
        invoiceId: s.invoice.id,
        creditNoteNumber: `CN-W2601-${RUN}-${tenantSeq}-${randomUUID().slice(0, 4)}`,
        amount,
        status: "ISSUED",
        items: {
          create: [
            {
              tenantId: s.tenantId,
              invoiceItemId: (await invLineOf(s, orderItemId)).id,
              qty,
              amount,
            },
          ],
        },
      } as any,
    });
  /** The sale's invoice lines as the screen sends them back, with `qty` changed by invoice line id. */
  const screenOf = async (s: Seeded, qty: Record<string, number> = {}) =>
    (await linesOf(s)).map((l) => (l.id in qty ? { ...l, qty: qty[l.id] } : l));

  it("REG-W2601: a stored 10.00 where 3 x 3.33 is 9.99, sent back unchanged, is not a lowered line", async () => {
    const s = await seed({ withB: true, shipped: false });
    await h.prisma.orderItem.update({
      where: { id: s.lineB.id },
      data: { qty: 3, invoicedQty: 3, unitPrice: 3.33, subtotal: 10 },
    });
    await h.prisma.invoiceItem.update({
      where: { id: (await invLineOf(s, s.lineB.id)).id },
      data: { qty: 3, unitPrice: 3.33, subtotal: 10 },
    });
    await h.prisma.order.update({ where: { id: s.order.id }, data: { subtotal: 60, total: 60 } });
    await h.prisma.invoice.update({
      where: { id: s.invoice.id },
      data: { subtotal: 60, total: 60 },
    });
    await creditLine(s, s.lineB.id, 3, 10);
    const a = (await invLineOf(s, s.lineA.id)).id;
    await patch(s, {
      items: await screenOf(s, { [a]: 11 }),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    expect(Number((await lineOf(s.lineA.id)).qty)).toBe(11);
    expect(Number((await lineOf(s.lineB.id)).qty)).toBe(3);
  }, 90_000);

  /** Two lines of A on one sale, 10 @ $5 each; the older one holds the 4 free units (buy 4, get 1). */
  async function promoSale() {
    const s = await seed({ shipped: false });
    const prisma = h.prisma as any;
    const second = await prisma.orderItem.create({
      data: {
        tenantId: s.tenantId,
        orderId: s.order.id,
        productId: s.pA.id,
        status: "CONFIRMED",
        qty: 10,
        invoicedQty: 10,
        unitPrice: 5,
        subtotal: 50,
        priceType: "STANDARD",
        createdAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId: s.tenantId,
        invoiceId: s.invoice.id,
        orderItemId: second.id,
        productId: s.pA.id,
        description: "A again",
        qty: 10,
        unitPrice: 5,
        subtotal: 50,
      },
    });
    await h.bookSale(s.tenantId, s.order.id, [{ productId: s.pA.id, qty: 10 }]);
    // the older line holds the 4 free units 20 units earned (buy 4, get 1)
    await prisma.orderItem.update({
      where: { id: s.lineA.id },
      data: { priceType: "STANDARD", promoFreeUnits: 4, subtotal: 30 },
    });
    await prisma.invoiceItem.update({
      where: { id: (await invLineOf(s, s.lineA.id)).id },
      data: { promoFreeUnits: 4, subtotal: 30 },
    });
    await prisma.order.update({ where: { id: s.order.id }, data: { subtotal: 80, total: 80 } });
    await prisma.invoice.update({ where: { id: s.invoice.id }, data: { subtotal: 80, total: 80 } });
    return { s, second };
  }
  /** The older line cut to 1, so a free unit has to move onto the second line. */
  async function cutOlder(s: Seeded) {
    const orders = h.orders as any;
    const real = orders.promotionsService;
    orders.promotionsService = {
      activeForCatalog: async () => [
        { id: "promo", type: "BUY_N_GET_M", value: 1, minQty: 4, scope: "ALL" },
      ],
    };
    try {
      const older = (await invLineOf(s, s.lineA.id)).id;
      await patch(s, {
        items: await screenOf(s, { [older]: 1 }),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      });
    } finally {
      orders.promotionsService = real;
    }
  }

  it("REG-W2601: a promotion's free unit moving onto a credited sibling line is not a lowered line", async () => {
    const { s, second } = await promoSale();
    await creditLine(s, second.id, 5, 25);
    await cutOlder(s);
    const after = await lineOf(second.id);
    // the free unit did move: without it this test proves nothing
    expect([Number(after.qty), Number(after.promoFreeUnits), Number(after.subtotal)]).toEqual([
      10, 1, 45,
    ]);
  }, 90_000);

  it("REG-W2601: every unit of that sibling line came back ($50): the free unit can't take it to $45", async () => {
    const { s, second } = await promoSale();
    const ret = await returnRow(s, (await invLineOf(s, second.id)).id);
    await h.prisma.returnItem.updateMany({
      where: { returnId: ret.id },
      data: { qty: 10, subtotal: 50 },
    });
    await expect(cutOlder(s)).rejects.toEqual(coded(409, "ORDER_EDIT_BELOW_CREDIT"));
    expect(Number((await lineOf(second.id)).subtotal)).toBe(50);
  }, 90_000);

  it.each([
    ["one tied item and one untied item", 1],
    ["no items", 0],
  ])(
    "W-2601 guard: a return with %s keeps the lock",
    async (_name, tied) => {
      const s = await seed({ withB: true });
      const ret = await returnRow(s, (await invLineOf(s, s.lineA.id)).id);
      if (tied)
        await h.prisma.returnItem.create({
          data: { tenantId: s.tenantId, returnId: ret.id, productId: s.pA.id, qty: 1 },
        });
      else await h.prisma.returnItem.deleteMany({ where: { returnId: ret.id } });
      await expect(cutB4(s)).rejects.toEqual(locked);
      expect(await newRows(s)).toEqual([]);
    },
    90_000,
  );

  it("W-3286 T9: a price change on one line of a sent invoice keeps the other line's wording", async () => {
    const s = await seed({ withB: true });
    await h.prisma.product.update({ where: { id: s.pA.id }, data: { name: "Acme Cola" } });
    await h.prisma.invoiceItem.updateMany({
      where: { invoiceId: s.invoice.id, productId: s.pA.id },
      data: { description: "Acme Cola 2024" },
    });
    await patch(s, {
      items: await linesOf(s, { [s.pB.id]: { unitPrice: 3 } }),
      expectedUpdatedAt: await tokenOf(s.invoice.id),
    });
    const inv = await invoiceOf(s.invoice.id);
    expect(Number(inv.total)).toBe(65);
    expect(inv.items.find((i) => i.productId === s.pA.id)?.description).toBe("Acme Cola 2024");
  }, 90_000);

  describe("W-3294 / W-3286: a line stored as the bare variant name, its product in a family", () => {
    /** A sent delivered sale whose A line stores "Classic"; A then belongs to the family "Acme Cola". */
    async function familySale(family = "Acme Cola") {
      const s = await seed({ withB: true });
      const parent = await h.prisma.product.create({
        data: { name: family, unit: "ea", pricePerUnit: 5, currentStock: 0, tenantId: s.tenantId },
      });
      await h.prisma.product.update({
        where: { id: s.pA.id },
        data: { name: "Classic", variantName: "Classic", parentProductId: parent.id },
      });
      await h.prisma.invoiceItem.updateMany({
        where: { invoiceId: s.invoice.id, productId: s.pA.id },
        data: { description: "Classic" },
      });
      return { ...s, parent };
    }
    type Family = Awaited<ReturnType<typeof familySale>>;
    const cutOnOrder = (s: Family) =>
      h.tenantCtx.run(s.tenantId, () =>
        h.orders.updateOrderItems(
          s.order.id,
          { replaceAll: false, items: [{ id: s.lineA.id, qty: 8, billOnly: true }] } as any,
          s.principal("TENANT_ADMIN"),
        ),
      );
    /** The edit page's save: each line as the page shows it (`shown` for A), B's price 4 to 3. */
    const priceB = async (s: Family, shown: string) => {
      const items = await linesOf(s, { [s.pB.id]: { unitPrice: 3 } });
      return patch(s, {
        items: items.map((i) => (i.productId === s.pA.id ? { ...i, description: shown } : i)),
        expectedUpdatedAt: await tokenOf(s.invoice.id),
      });
    };
    const after = async (s: Family) => {
      const inv = await invoiceOf(s.invoice.id);
      return [Number(inv.total), inv.items.find((i) => i.productId === s.pA.id)?.description];
    };

    it("no order save first: the page's family name is not a change", async () => {
      const s = await familySale();
      await priceB(s, "Acme Cola - Classic");
      expect(await after(s)).toEqual([65, "Classic"]);
    }, 90_000);

    it("after the line is cut on the order: the price on the invoice still saves", async () => {
      const s = await familySale();
      await cutOnOrder(s);
      await priceB(s, "Acme Cola - Classic");
      expect(await after(s)).toEqual([55, "Acme Cola - Classic"]);
    }, 90_000);

    it.each([false, true])(
      "the family renamed after sending (order save first: %s): saves",
      async (orderSave) => {
        const s = await familySale();
        await h.prisma.product.update({ where: { id: s.parent.id }, data: { name: "Acme Fizz" } });
        if (orderSave) await cutOnOrder(s);
        await priceB(s, "Acme Fizz - Classic");
        expect(await after(s)).toEqual(orderSave ? [55, "Acme Fizz - Classic"] : [65, "Classic"]);
      },
      90_000,
    );

    it.each([
      ["the family is renamed", { family: { name: "Acme Fizz" } }],
      ["the variant is renamed", { variant: { name: "Ruby", variantName: "Ruby" } }],
      ["the product leaves its family", { variant: { parentProductId: null, variantName: null } }],
    ])(
      "after an order cut, %s while the edit page is open: saves, the full name stays",
      async (_n, change: { family?: object; variant?: object }) => {
        const s = await familySale();
        await cutOnOrder(s);
        if (change.family)
          await h.prisma.product.update({ where: { id: s.parent.id }, data: change.family });
        if (change.variant)
          await h.prisma.product.update({ where: { id: s.pA.id }, data: change.variant });
        await priceB(s, "Acme Cola - Classic");
        expect(await after(s)).toEqual([55, "Acme Cola - Classic"]);
        // the invoice page and the PDF both read the line through `withFamilyNames`
        const shown: any = await h.tenantCtx.run(s.tenantId, () =>
          h.invoicesService.findOne(s.invoice.id),
        );
        expect(shown.items.find((i: any) => i.productId === s.pA.id).description).toBe(
          "Acme Cola - Classic",
        );
      },
      90_000,
    );

    it("guard: a real change of the text is refused as before", async () => {
      const s = await familySale();
      await expect(priceB(s, "Acme Cola - Cherry")).rejects.toEqual(
        coded(400, "INVOICE_SALE_LINE_REFUSED"),
      );
      expect(await after(s)).toEqual([70, "Classic"]);
    }, 90_000);
  });

  // --- W-3148: the invoice date of a sent sale --------------------------------------------------------------------------

  describe("W-3148: the invoice date changes on a sent sale", () => {
    const day = (d: Date | null) => d?.toISOString().slice(0, 10) ?? null;
    const dated = async (
      s: Seeded,
      issue: string,
      due: string | null,
      paymentTermsLabel: string | null = null,
    ) => {
      await h.prisma.invoice.update({
        where: { id: s.invoice.id },
        data: {
          issueDate: new Date(issue.length > 10 ? issue : `${issue}T00:00:00Z`),
          dueDate: due ? new Date(`${due}T00:00:00Z`) : null,
          paymentTermsLabel,
        },
      });
    };
    const read = async (id: string) => {
      const i = await invoiceOf(id);
      return { issue: day(i.issueDate), due: day(i.dueDate), status: i.status };
    };
    const save = async (s: Seeded, dto: Record<string, unknown>) =>
      patch(s, { ...dto, expectedUpdatedAt: await tokenOf(s.invoice.id) });

    it("the due date follows the term, the status follows the due date, and back again; the preview agrees; no money or stock moves", async () => {
      const s = await seed({ shipped: false });
      await dated(s, "2099-12-20", "2099-12-27", "Net 7");
      const money = await moneyOf(s.invoice.id);
      const seen = await preview(s, { items: await linesOf(s), issueDate: "2020-12-10" });
      expect(seen).toMatchObject({
        statusAfter: "OVERDUE",
        totalAfter: 50,
      });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2099-12-20" });
      await save(s, { issueDate: "2020-12-10" });
      expect(await read(s.invoice.id)).toEqual({
        issue: "2020-12-10",
        due: "2020-12-17",
        status: "OVERDUE",
      });
      await save(s, { issueDate: "2099-12-20" });
      expect(await read(s.invoice.id)).toEqual({
        issue: "2099-12-20",
        due: "2099-12-27",
        status: "SENT",
      });
      expect(await moneyOf(s.invoice.id)).toEqual({ ...money, status: "SENT" });
      expect(await newRows(s)).toEqual([]);
      expect(await revisedRows(s)).toHaveLength(2);
    }, 90_000);

    it("a due date typed by hand stays; one sent in the same save wins; no terms and no due date: the date alone", async () => {
      const s = await seed({ shipped: false });
      await dated(s, "2099-12-10", "2099-12-31", "Net 15");
      await save(s, { issueDate: "2099-12-05" });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2099-12-05", due: "2099-12-31" });
      await save(s, { issueDate: "2099-12-06", dueDate: "2099-12-09" });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2099-12-06", due: "2099-12-09" });
      await dated(s, "2099-12-10", null);
      await save(s, { issueDate: "2099-12-05" });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2099-12-05", due: null });
    }, 90_000);

    it("part paid and paid: payments, balance and paid date untouched", async () => {
      for (const paid of [30, 50]) {
        const s = await seed({ shipped: false, paid });
        await dated(s, "2099-12-10", "2099-12-25", "Net 15");
        if (paid === 50)
          await h.prisma.invoice.update({
            where: { id: s.invoice.id },
            data: { status: "PAID", paidAt: new Date("2026-01-02T00:00:00Z") },
          });
        const before = await invoiceOf(s.invoice.id);
        await save(s, { issueDate: "2099-12-05" });
        const after = await invoiceOf(s.invoice.id);
        expect(day(after.dueDate)).toBe("2099-12-20");
        expect([after.status, after.paidAt, Number(after.total)]).toEqual([
          before.status,
          before.paidAt,
          Number(before.total),
        ]);
        expect(await h.prisma.invoicePayment.count({ where: { invoiceId: s.invoice.id } })).toBe(1);
      }
    }, 90_000);

    it("with a line cut in one save: one revised row, the date on it, the preview's status is the saved one", async () => {
      const s = await seed({ shipped: false });
      await dated(s, "2099-12-10", "2099-12-25", "Net 15");
      const dto = {
        items: await linesOf(s, { [s.pA.id]: { qty: 8 } }),
        issueDate: "2020-12-05",
      };
      expect(await preview(s, dto)).toMatchObject({ statusAfter: "OVERDUE", totalAfter: 40 });
      await save(s, dto);
      expect(await read(s.invoice.id)).toEqual({
        issue: "2020-12-05",
        due: "2020-12-20",
        status: "OVERDUE",
      });
      const rows = await revisedRows(s);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows[0].meta)).toContain("2020-12-05");
    }, 90_000);

    it("the same day again writes nothing, also where the row stores a time of day", async () => {
      const s = await seed({ shipped: false });
      await dated(s, "2026-12-10T22:41:07Z", "2099-12-25");
      const token = await tokenOf(s.invoice.id);
      await patch(s, { issueDate: "2026-12-10", expectedUpdatedAt: token });
      expect(await tokenOf(s.invoice.id)).toBe(token);
      expect(await revisedRows(s)).toEqual([]);
    }, 90_000);

    it("two invoices of one sale: only the open one moves; an operator who may not edit is refused as before", async () => {
      const s = await seed({ siblings: true });
      const other = await read(s.sibling!.id);
      await save(s, { issueDate: "2020-12-05" });
      expect(await read(s.sibling!.id)).toEqual(other);
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2020-12-05" });
      await expect(
        patch(
          s,
          { issueDate: "2020-12-04", expectedUpdatedAt: await tokenOf(s.invoice.id) },
          "OPERATOR",
        ),
      ).rejects.toMatchObject({ status: expect.any(Number) });
    }, 90_000);

    it("regulated goods move within their month only, also when it is filed; then notes and a payment go through", async () => {
      const s = await seed({ shipped: false, filedA: "late" });
      await dated(s, "2026-09-10", "2099-12-25");
      await s.lockFiling();
      const ledger = () =>
        h.prisma.regulatedSalesLedger.findMany({
          where: { tenantId: s.tenantId },
          orderBy: { id: "asc" },
        });
      const rows = await ledger();
      await expect(save(s, { issueDate: "2026-08-28" })).rejects.toMatchObject({
        response: {
          code: "INVOICE_SALE_DETAIL_REFUSED",
          message:
            "This sale has regulated goods already counted in September 2026. The invoice date can move within that month.",
        },
      });
      await expect(
        preview(s, { items: await linesOf(s), issueDate: "2026-08-28" }),
      ).rejects.toMatchObject({ status: 400 });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2026-09-10" });
      expect(await revisedRows(s)).toEqual([]);
      await save(s, { issueDate: "2026-09-05" });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2026-09-05" });
      expect(await ledger()).toEqual(rows);
      await save(s, { notes: "second plain save" });
      await h.tenantCtx.run(s.tenantId, () =>
        h.invoicesService.recordPayment(s.invoice.id, { amount: 10, method: "CASH" } as any, {
          by: recorderOf(s.principal("TENANT_ADMIN"), "STAFF"),
        }),
      );
    }, 90_000);

    it("after a moved date: a second save, a line change, a return, a payment and a void go through", async () => {
      const s = await seed();
      await save(s, { issueDate: "2020-03-05" });
      await save(s, { notes: "second plain save" });
      await save(s, { items: await linesOf(s, { [s.pA.id]: { unitPrice: 6 } }) });
      await memoWithGoodsBack(s, s.pA.id, 1);
      await h.tenantCtx.run(s.tenantId, () =>
        h.invoicesService.recordPayment(s.invoice.id, { amount: 10, method: "CASH" } as any, {
          by: recorderOf(s.principal("TENANT_ADMIN"), "STAFF"),
        }),
      );
      const t = await seed({ shipped: false });
      await save(t, { issueDate: "2020-03-05" });
      await h.tenantCtx.run(t.tenantId, () =>
        h.invoicesService.voidInvoice(t.invoice.id, t.principal("TENANT_ADMIN") as any),
      );
      expect((await invoiceOf(t.invoice.id)).status).toBe("VOID");
    }, 90_000);

    it("a sent due date wins over the follow; a new term counts from the new date", async () => {
      const s = await seed({ shipped: false });
      await dated(s, "2099-12-10", "2099-12-25", "Net 15");
      await save(s, { issueDate: "2099-12-05", dueDate: "2099-12-09" });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2099-12-05", due: "2099-12-09" });
      await dated(s, "2099-12-10", "2099-12-25", "Net 15");
      await save(s, { issueDate: "2099-12-01", paymentTermsLabel: "Net 30" });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2099-12-01", due: "2099-12-31" });
    }, 90_000);

    it("the deposit due day follows when it is the invoice date, and stays when typed", async () => {
      const s = await seed({ shipped: false });
      const deposit = async (on: string) => {
        await dated(s, "2099-12-10", null);
        await h.prisma.invoice.update({
          where: { id: s.invoice.id },
          data: { depositPercent: 50, depositDueDate: new Date(`${on}T00:00:00Z`) },
        });
        await save(s, { issueDate: "2099-12-05" });
        return day((await invoiceOf(s.invoice.id)).depositDueDate);
      };
      expect(await deposit("2099-12-10")).toBe("2099-12-05");
      expect(await deposit("2099-12-12")).toBe("2099-12-12");
    }, 90_000);

    it("history: a followed due date is no terms change, also when the page sends it", async () => {
      const s = await seed({ shipped: false });
      await dated(s, "2099-12-10", "2099-12-25", "Net 15");
      const termRows = () =>
        h.prisma.auditLog.count({
          where: { tenantId: s.tenantId, action: "invoice.terms-changed" },
        });
      await save(s, { issueDate: "2099-12-05", dueDate: "2099-12-20" });
      await save(s, { issueDate: "2099-12-04" });
      expect(await termRows()).toBe(0);
      await save(s, { dueDate: "2099-12-30" });
      expect(await termRows()).toBe(1);
    }, 90_000);

    it("regulated goods booked in a later month than the invoice: that month saves and is the one named", async () => {
      const s = await seed({ shipped: false, filedA: "late" });
      await dated(s, "2026-09-10", "2099-12-25");
      await h.prisma.regulatedSalesLedger.updateMany({
        where: { invoiceId: s.invoice.id },
        data: { periodBucket: "2026-12", soldAt: new Date("2026-12-02T00:00:00Z") },
      });
      await expect(save(s, { issueDate: "2026-10-05" })).rejects.toMatchObject({
        response: {
          message:
            "This sale has regulated goods already counted in December 2026. The invoice date can move within that month.",
        },
      });
      await save(s, { issueDate: "2026-12-05" });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2026-12-05" });
    }, 90_000);

    it("regulated rows in two months: a re-priced sale stays in its invoice's month", async () => {
      const s = await seed({ shipped: false, filedA: "late" });
      await dated(s, "2026-09-10", "2099-12-25");
      const [row] = await h.prisma.regulatedSalesLedger.findMany({
        where: { invoiceId: s.invoice.id },
      });
      const { id: _id, ...copy } = row;
      await h.prisma.regulatedSalesLedger.create({
        data: { ...copy, periodBucket: "2026-12", soldAt: new Date("2026-12-02T00:00:00Z") } as any,
      });
      // 10 pieces dated Sep 10, re-priced in December: the monthly tobacco report counts by invoice date.
      await expect(save(s, { issueDate: "2026-12-05" })).rejects.toMatchObject({
        response: {
          message:
            "This sale has regulated goods already counted in September 2026 and December 2026. The invoice date can move within September 2026.",
        },
      });
      await save(s, { issueDate: "2026-09-05" });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2026-09-05" });
    }, 90_000);

    it("a regulated row on the sale's other invoice does not hold this one", async () => {
      const s = await seed({ siblings: true, filedA: "late" });
      await h.prisma.regulatedSalesLedger.updateMany({
        where: { tenantId: s.tenantId },
        data: { invoiceId: s.sibling!.id },
      });
      await save(s, { issueDate: "2020-12-05" });
      expect(await read(s.invoice.id)).toMatchObject({ issue: "2020-12-05" });
    }, 90_000);

    it("commission follows the new day of the sale right after the save", async () => {
      const engine = (
        await Test.createTestingModule({
          providers: [
            CommissionEngineService,
            { provide: PrismaService, useValue: h.prisma },
            { provide: EntitlementsService, useValue: { hasFlag: async () => true } },
            { provide: AuditService, useValue: { log: async () => undefined } },
          ],
        }).compile()
      ).get(CommissionEngineService);
      const s = await seed({ shipped: false, paid: 50 });
      const { tenantId } = s;
      await dated(s, "2026-12-10", null);
      const agent = async (name: string, ratePct: number, from: string, to: string | null) => {
        const a = await h.prisma.salesAgent.create({ data: { name, status: "ACTIVE", tenantId } });
        await h.prisma.salesAgentRate.create({
          data: { tenantId, agentId: a.id, ratePct, effectiveFrom: new Date("2020-01-01") },
        });
        await h.prisma.agentAssignment.create({
          data: {
            tenantId,
            customerId: (await invoiceOf(s.invoice.id)).customerId,
            agentId: a.id,
            effectiveFrom: new Date(from),
            effectiveTo: to ? new Date(to) : null,
          },
        });
        return a.id;
      };
      const before = await agent("Old agent", 10, "2020-01-01", "2026-12-01");
      const after = await agent("New agent", 4, "2026-12-01", null);
      const owed = async () =>
        (await h.prisma.commissionAccrual.findMany({ where: { invoiceId: s.invoice.id } })).map(
          (r) => [r.agentId, Number(r.payableAmount)],
        );
      const mocked = h.orders.commissionEngine;
      h.orders.commissionEngine = engine;
      try {
        await h.tenantCtx.run(tenantId, () => engine.syncInvoiceCommission(s.invoice.id));
        expect(await owed()).toEqual([[after, 2]]);
        await save(s, { issueDate: "2026-11-28" });
        expect(await owed()).toEqual([[before, 5]]);
      } finally {
        h.orders.commissionEngine = mocked;
        for (const model of [
          "commissionAdjustment",
          "commissionAccrual",
          "agentAssignment",
          "salesAgentRate",
          "salesAgent",
        ] as const)
          await (h.prisma as any)[model].deleteMany(
            model === "commissionAdjustment"
              ? { where: { accrual: { tenantId } } }
              : { where: { tenantId } },
          );
      }
    }, 90_000);
  });
});
