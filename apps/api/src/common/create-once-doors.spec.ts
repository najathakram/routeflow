/**
 * W-3715: the first answer is lost and the same thing is sent again under the same key. Each door below must hold one
 * record, answer the first one, and still save a second one that is wanted (a new key).
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: class {} }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: class {} }));

import { Test } from "@nestjs/testing";
import { InvoicesController } from "../invoices/invoices.controller";
import { InvoicesService } from "../invoices/invoices.service";
import { BookkeepingController } from "../bookkeeping/bookkeeping.controller";
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { EstimatesController } from "../estimates/estimates.controller";
import { EstimatesService } from "../estimates/estimates.service";
import { RecurringInvoicesController } from "../recurring-invoices/recurring-invoices.controller";
import { RecurringInvoicesService } from "../recurring-invoices/recurring-invoices.service";
import { CommissionStatementsController } from "../sales-agents/commission-statements.controller";
import { CommissionStatementsService } from "../sales-agents/commission-statements.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { NumberingService } from "../import/numbering.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { IdempotencyService } from "./idempotency.service";

const USER = { sub: "user-1", tenantId: "test-tenant", role: "TENANT_ADMIN" } as any;

/** The key table, in memory. */
function keyTable() {
  const rows = new Map<string, unknown>();
  const at = (key: string, tenantId: string | null, scope: string) => `${tenantId}|${scope}|${key}`;
  return {
    hashFor: at,
    acquireLock: async () => undefined,
    check: async (key: string, tenantId: string | null, scope: string) =>
      rows.get(at(key, tenantId, scope)) ?? null,
    save: async (key: string, tenantId: string | null, scope: string, value: unknown) => {
      rows.set(at(key, tenantId, scope), JSON.parse(JSON.stringify(value)));
    },
  };
}

const autoMock = () =>
  new Proxy({} as Record<string | symbol, jest.Mock>, {
    get: (t, k) =>
      k === "then" || typeof k === "symbol"
        ? undefined
        : (t[k] ??= jest.fn().mockResolvedValue(undefined)),
  });

type Row = Record<string, any>;

/** `model.create` keeps its rows, and a read by id finds them. */
function store(model: any, prefix: string, seed: Row[] = []) {
  const rows: Row[] = [...seed];
  const byId = async (a: any) =>
    rows.find(
      (r) => r.id === a.where?.id && !(a.where.status?.not && r.status === a.where.status.not),
    ) ?? null;
  model.create.mockImplementation(async (a: any) => {
    const row = { id: `${prefix}-${rows.length + 1}`, ...a.data };
    if (row.items?.create) row.items = row.items.create;
    rows.push(row);
    return row;
  });
  model.findUnique.mockImplementation(byId);
  model.findFirst.mockImplementation(byId);
  return rows;
}

async function build<S, C>(service: new (...a: any[]) => S, controller: new (...a: any[]) => C) {
  const prisma = createMockPrisma() as any;
  prisma.commissionStatement ??= {};
  const mod = await Test.createTestingModule({ controllers: [controller], providers: [service] })
    .useMocker((token) => {
      if (token === PrismaService) return prisma;
      if (token === IdempotencyService) return keyTable();
      if (token === NumberingService) return { reserveNext: jest.fn(async () => "N-0001") };
      if (token === EntitlementsService) return { hasFlag: jest.fn(async () => false) };
      if (token === CreditNotesService)
        return {
          settleOrderCreditsInTx: jest.fn(async () => ({ applied: 0, unapplied: 0 })),
          autoApplyOldestCreditsInTx: jest.fn(async () => ({ applied: 0, invoiceStatus: null })),
        };
      return autoMock();
    })
    .compile();
  return { prisma, service: mod.get(service) as any, door: mod.get(controller) as any };
}

describe("Split into invoice (POST /invoices/from-order/:orderId/partial)", () => {
  async function split(line: Row = {}) {
    const t = await build(InvoicesService, InvoicesController);
    const invoices = store(t.prisma.invoice, "inv");
    t.prisma.invoice.aggregate.mockResolvedValue({ _sum: { shippingFee: 0 } });
    t.prisma.customer.findUnique.mockResolvedValue({ isTaxExempt: false });
    const li: Row = {
      id: "oi-1",
      productId: "p-1",
      qty: 10,
      invoicedQty: 0,
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      unitPrice: 10,
      subtotal: 100,
      status: "PENDING",
      promoFreeUnits: null,
      categoryTaxAmount: 0,
      categoryTaxType: null,
      categoryTaxRate: null,
      categoryPriceIncludesTax: null,
      unitLabel: null,
      originalPrice: null,
      overrideReason: null,
      overriddenBy: null,
      priceType: "STANDARD",
      name: null,
      notes: null,
      trackedCategoryId: null,
      trackedSubcategoryId: null,
      product: { name: "Widget", unitsPerBox: 1 },
      ...line,
    };
    t.prisma.order.findUnique.mockImplementation(async () => ({
      id: "ord-1",
      customerId: "cust-1",
      orderNumber: "ORD-1",
      subtotal: 100,
      tax: 0,
      shippingFee: 0,
      lineItems: [{ ...li }],
    }));
    t.prisma.orderItem.updateMany.mockImplementation(async (a: any) => {
      li.invoicedQty += a.data.invoicedQty?.increment ?? 0;
      return { count: 1 };
    });
    const send = jest.spyOn(t.service, "send").mockImplementation(async (id: any) => {
      const row = invoices.find((i) => i.id === id)!;
      row.status = "SENT";
      return row;
    });
    const press = (qty: number, key?: string, more: Row = {}) =>
      t.door.createPartialFromOrder(
        "ord-1",
        { items: [{ orderItemId: "oi-1", qty }], ...more },
        key,
      );
    return { ...t, invoices, li, send, press };
  }

  it("4 of 10, the answer is lost, again: one invoice, 4 billed", async () => {
    const t = await split();
    const first = await t.press(4, "k1");
    const again = await t.press(4, "k1");
    expect(t.invoices).toHaveLength(1);
    expect(t.li.invoicedQty).toBe(4);
    expect(again).toMatchObject({ id: first.id, replayed: true });
  });

  it("all 10, again: the same invoice, never 'more than is left'", async () => {
    const t = await split();
    const first = await t.press(10, "k1");
    await expect(t.press(10, "k1")).resolves.toMatchObject({ id: first.id });
    expect(t.invoices).toHaveLength(1);
  });

  it("a wanted second split, under a new key, is a second invoice", async () => {
    const t = await split();
    await t.press(4, "k1");
    await t.press(4, "k2");
    expect(t.invoices).toHaveLength(2);
    expect(t.li.invoicedQty).toBe(8);
  });

  it("the same key for another quantity: 409 names the saved invoice, nothing more is billed", async () => {
    const t = await split();
    const first = await t.press(4, "k1");
    await expect(t.press(6, "k1")).rejects.toMatchObject({
      response: { code: "INVOICE_CREATE_KEY_CONFLICT", savedInvoiceId: first.id },
    });
    expect(t.li.invoicedQty).toBe(4);
  });

  it("create and send: a first try that stopped after its save is sent by the retry, once", async () => {
    const t = await split();
    t.send.mockRejectedValueOnce(new Error("connection lost"));
    await expect(t.press(4, "k1", { send: true })).rejects.toThrow();
    await expect(t.press(4, "k1", { send: true })).resolves.toMatchObject({ status: "SENT" });
    await t.press(4, "k1", { send: true });
    expect(t.invoices).toHaveLength(1);
    expect(t.send).toHaveBeenCalledTimes(2); // the one that failed, and its retry
  });

  it("the invoice was voided since: 410, so the form asks under a new key", async () => {
    const t = await split();
    await t.press(4, "k1");
    t.invoices[0].status = "VOID";
    await expect(t.press(4, "k1")).rejects.toMatchObject({
      response: { code: "INVOICE_REPLAY_TARGET_REMOVED" },
    });
  });
});

describe("Duplicate (POST /invoices/:id/duplicate)", () => {
  it("the answer is lost, again (and again with the restriction dialog's answer): one copy", async () => {
    const t = await build(InvoicesService, InvoicesController);
    const source = {
      id: "inv-src",
      orderId: null,
      customerId: "cust-1",
      invoiceNumber: "INV-0001",
      status: "SENT",
      subtotal: 50,
      taxAmount: 0,
      discount: 0,
      shippingFee: 0,
      total: 50,
      lineGrouping: null,
      items: [
        {
          id: "li-1",
          description: "Delivery",
          productId: null,
          qty: 1,
          unitPrice: 50,
          discount: 0,
          taxRate: 0,
          subtotal: 50,
          categoryTaxAmount: 0,
        },
      ],
    };
    const invoices = store(t.prisma.invoice, "inv", [source]);
    t.prisma.customer.findFirst.mockResolvedValue({ isTaxExempt: false });
    const copy = await t.door.duplicate("inv-src", {}, USER, "k1");
    const again = await t.door.duplicate("inv-src", {}, USER, "k1");
    const acked = await t.door.duplicate(
      "inv-src",
      { acknowledgeRestrictions: true, restrictionReason: "ok" },
      USER,
      "k1",
    );
    expect(invoices).toHaveLength(2); // the source and one copy
    expect([again.id, acked.id]).toEqual([copy.id, copy.id]);
    await t.door.duplicate("inv-src", {}, USER, "k2");
    expect(invoices).toHaveLength(3);
  });
});

describe("Estimates", () => {
  it("create: the answer is lost, again: one estimate, and one number", async () => {
    const t = await build(EstimatesService, EstimatesController);
    const rows = store(t.prisma.estimate, "est");
    t.service.priceEstimate = jest.fn(async () => ({
      subtotal: 50,
      tax: 0,
      discount: 0,
      total: 50,
      itemsData: [],
    }));
    const dto = { customerId: "cust-1", items: [] };
    const first = await t.door.create(dto, USER, "k1");
    const again = await t.door.create(dto, USER, "k1");
    expect(rows).toHaveLength(1);
    expect(again).toMatchObject({ id: first.id, replayed: true });
    expect(t.service.numbering.reserveNext).toHaveBeenCalledTimes(1);
    await expect(t.door.create({ ...dto, notes: "x" }, USER, "k1")).rejects.toMatchObject({
      response: { code: "CREATE_KEY_CONFLICT", savedEstimateId: first.id },
    });
    await t.door.create(dto, USER, "k2");
    expect(rows).toHaveLength(2);
  });

  it.each(["convert", "convertToInvoice"])(
    "%s: again gives the invoice and its tax note, not 'Only ACCEPTED estimates'",
    async (door) => {
      const t = await build(EstimatesService, EstimatesController);
      const invoices = store(t.prisma.invoice, "inv");
      const est: Row = {
        id: "est-1",
        estimateNumber: "EST-2026-0001",
        status: "ACCEPTED",
        updatedAt: new Date("2026-11-20T15:00:00Z"),
        customerId: "cust-1",
        customer: { isTaxExempt: false },
        subtotal: 20,
        taxAmount: 0,
        discount: 0,
        total: 20,
        items: [
          {
            id: "el-1",
            description: "Delivery",
            productId: null,
            qty: 2,
            unitPrice: 10,
            subtotal: 20,
            boxes: null,
            pieces: null,
            unitLabel: null,
            unitsPerBox: null,
          },
        ],
      };
      t.prisma.estimate.findUnique.mockImplementation(async () => ({ ...est }));
      t.prisma.estimate.updateMany.mockImplementation(async (a: any) => {
        if (a.data.status) est.status = a.data.status;
        return { count: 1 };
      });
      t.prisma.systemConfig.findFirst.mockResolvedValue({ value: "10" });
      t.prisma.customer.findFirst.mockResolvedValue({ pricingTier: 1 });
      const first = await t.door[door]("est-1", {}, USER, "k1");
      const again = await t.door[door]("est-1", {}, USER, "k1");
      expect(invoices).toHaveLength(1);
      expect(again.id).toBe(first.id);
      expect(first.taxBasis).toMatchObject({ currentTax: 2 });
      expect(again.taxBasis).toEqual(first.taxBasis);
      expect(first).not.toHaveProperty("more");
    },
  );
});

describe("Repeating invoice (POST /recurring-invoices)", () => {
  it("the answer is lost, again: one template", async () => {
    const t = await build(RecurringInvoicesService, RecurringInvoicesController);
    const rows = store(t.prisma.recurringInvoice, "ri");
    t.prisma.customer.findUnique.mockResolvedValue({ id: "cust-1" });
    t.service.assertAuthoredPricesAllowed = jest.fn(async () => undefined);
    const dto = {
      customerId: "cust-1",
      frequency: "MONTHLY",
      nextRunAt: "2027-01-01",
      items: [{ description: "Delivery", qty: 1, unitPrice: 10 }],
    };
    const first = await t.door.create(dto, USER, "k1");
    const again = await t.door.create(dto, USER, "k1");
    expect(rows).toHaveLength(1);
    expect(again).toMatchObject({ id: first.id, replayed: true });
    await t.door.create(dto, USER, "k2");
    expect(rows).toHaveLength(2);
  });
});

describe("Agent payout (POST /commission-statements/:id/payouts)", () => {
  async function agent() {
    const t = await build(CommissionStatementsService, CommissionStatementsController);
    const payouts: Row[] = [];
    const statement: Row = {
      id: "s1",
      status: "APPROVED",
      totalAmount: 100,
      statementNumber: "CST-2026-0001",
      agent: { name: "Acme Agent" },
    };
    const models = {
      ...t.prisma.forTenant(),
      commissionStatement: {
        findUnique: jest.fn(async () => ({ ...statement })),
        update: jest.fn(async (a: any) => Object.assign(statement, a.data)),
      },
      commissionPayout: {
        findMany: jest.fn(async () => payouts),
        findUnique: jest.fn(async (a: any) => payouts.find((p) => p.id === a.where.id) ?? null),
        create: jest.fn(async (a: any) => {
          payouts.push({ id: `pay-${payouts.length + 1}`, ...a.data });
          return payouts.at(-1);
        }),
      },
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn(async () => []),
    };
    models.expenseCategory.findFirst.mockResolvedValue({
      id: "cat-1",
      code: "COMMISSIONS_AND_FEES",
    });
    models.expense.create.mockResolvedValue({ id: "exp-1" });
    t.prisma.forTenant.mockReturnValue(models);
    t.prisma.tenantTransaction.mockImplementation((fn: any) => fn(models));
    const pay = (amount: number, key?: string) =>
      t.door.recordPayout("s1", { amount, method: "CASH" }, key);
    return { payouts, statement, models, pay };
  }

  it("40 of 100, the answer is lost, again: 40 is paid, not 80", async () => {
    const t = await agent();
    await t.pay(40, "k1");
    await t.pay(40, "k1");
    expect(t.payouts.map((p) => p.amount)).toEqual([40]);
    expect(t.models.expense.create).toHaveBeenCalledTimes(1);
  });

  it("the whole 100, again: the same payout, not 'requires an APPROVED statement'", async () => {
    const t = await agent();
    const first = await t.pay(100, "k1");
    expect(t.statement.status).toBe("PAID");
    await expect(t.pay(100, "k1")).resolves.toMatchObject({ id: first.id });
  });

  it("a wanted second payout of the same amount, under a new key, is paid", async () => {
    const t = await agent();
    await t.pay(40, "k1");
    await t.pay(40, "k2");
    expect(t.payouts).toHaveLength(2);
  });
});

describe("Add several expenses (POST /bookkeeping/expenses/bulk)", () => {
  async function bulk() {
    const t = await build(BookkeepingService, BookkeepingController);
    const rows = store(t.prisma.expense, "exp");
    const row = (rowKey: string | undefined, amount: number) => ({
      rowKey,
      amount,
      date: "2026-12-01",
      paymentMethod: "CASH",
    });
    const save = (...expenses: object[]) => t.door.bulkCreateExpenses({ expenses }, USER);
    return { ...t, rows, row, save };
  }

  it("three rows, the answer is lost, row 1 is removed, again: 3 stored", async () => {
    const t = await bulk();
    const [a, b, c] = [t.row("ra", 10), t.row("rb", 20), t.row("rc", 30)];
    await t.save(a, b, c);
    const again = await t.save(b, c);
    expect(t.rows.map((r) => r.amount)).toEqual([10, 20, 30]);
    expect(again).toMatchObject({ created: 2, failed: [] });
  });

  it("one bad row, mended, again: the good rows are not saved twice, and the answer names the bad one", async () => {
    const t = await bulk();
    const { create } = t.prisma.expense;
    const real = create.getMockImplementation();
    create.mockImplementation(async (x: any) => {
      if (x.data.amount === 20) throw new Error("bad row");
      return real(x);
    });
    const [a, b, c] = [t.row("ra", 10), t.row("rb", 20), t.row("rc", 30)];
    const first = await t.save(a, b, c);
    await t.save(a, { ...b, amount: 25 }, c);
    expect(t.rows.map((r) => r.amount).sort()).toEqual([10, 25, 30]);
    expect(first).toEqual({
      created: 2,
      errors: ["bad row"],
      failed: [{ rowKey: "rb", code: undefined }],
    });
  });

  it("two equal rows stay two expenses", async () => {
    const t = await bulk();
    await t.save(t.row("ra", 10), t.row("rb", 10));
    expect(t.rows).toHaveLength(2);
  });

  it("a page opened before this release sends no row key: every row is saved, as before", async () => {
    const t = await bulk();
    await expect(t.save(t.row(undefined, 10), t.row(undefined, 10))).resolves.toMatchObject({
      created: 2,
    });
  });

  it("50 rows never hold more than one connection at a time", async () => {
    const t = await bulk();
    let open = 0;
    let most = 0;
    const run = t.prisma.tenantTransaction.getMockImplementation();
    t.prisma.tenantTransaction.mockImplementation(async (fn: any) => {
      most = Math.max(most, ++open);
      await new Promise((r) => setImmediate(r));
      try {
        return await run(fn);
      } finally {
        open--;
      }
    });
    await t.save(...Array.from({ length: 50 }, (_, i) => t.row(`r${i}`, 10)));
    expect(most).toBe(1);
    expect(t.rows).toHaveLength(50);
  });
});
