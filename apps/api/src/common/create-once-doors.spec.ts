/**
 * W-3715: the first answer is lost and the same thing is sent again under the same key. Each door below must hold one
 * record, answer the first one with `replayed`, and still save a second one that is wanted (a new key).
 */
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: class {} }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("./db-locks", () => ({
  ...jest.requireActual("./db-locks"),
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
}));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: class {} }));

import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { Test } from "@nestjs/testing";
import { InvoicesController } from "../invoices/invoices.controller";
import { InvoicesService } from "../invoices/invoices.service";
import { BookkeepingController } from "../bookkeeping/bookkeeping.controller";
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { BulkCreateExpenseDto } from "../bookkeeping/dto/create-expense.dto";
import { EstimatesController } from "../estimates/estimates.controller";
import { EstimatesService } from "../estimates/estimates.service";
import { RecurringInvoicesController } from "../recurring-invoices/recurring-invoices.controller";
import { RecurringInvoicesService } from "../recurring-invoices/recurring-invoices.service";
import { CommissionStatementsController } from "../sales-agents/commission-statements.controller";
import { CommissionStatementsService } from "../sales-agents/commission-statements.service";
import { CreditNotesController } from "../credit-notes/credit-notes.controller";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { InventoryController } from "../inventory/inventory.controller";
import { InventoryService } from "../inventory/inventory.service";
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
  const save = async (key: string, tenantId: string | null, scope: string, value: unknown) => {
    rows.set(at(key, tenantId, scope), JSON.parse(JSON.stringify(value)));
  };
  return {
    hashFor: at,
    acquireLock: async () => undefined,
    check: jest.fn(
      async (key: string, tenantId: string | null, scope: string): Promise<unknown> =>
        rows.get(at(key, tenantId, scope)) ?? null,
    ),
    save,
    saveOrThrow: save,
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
  const keys = keyTable();
  const mod = await Test.createTestingModule({ controllers: [controller], providers: [service] })
    .useMocker((token) => {
      if (token === PrismaService) return prisma;
      if (token === IdempotencyService) return keys;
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
  return { prisma, keys, service: mod.get(service) as any, door: mod.get(controller) as any };
}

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
    t.door.createPartialFromOrder("ord-1", { items: [{ orderItemId: "oi-1", qty }], ...more }, key);
  return { ...t, invoices, li, send, press };
}

async function duplicate() {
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
  const press = (key?: string, ack: Row = {}) => t.door.duplicate("inv-src", ack, USER, key);
  return { ...t, rows: invoices, press };
}

async function estimate() {
  const t = await build(EstimatesService, EstimatesController);
  const rows = store(t.prisma.estimate, "est");
  t.service.priceEstimate = jest.fn(async () => ({
    subtotal: 50,
    tax: 0,
    discount: 0,
    total: 50,
    itemsData: [],
  }));
  const press = (key?: string, more: Row = {}) =>
    t.door.create({ customerId: "cust-1", items: [], ...more }, USER, key);
  return { ...t, rows, press };
}

async function convert(door: "convert" | "convertToInvoice") {
  const t = await build(EstimatesService, EstimatesController);
  const rows = store(t.prisma.invoice, "inv");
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
  return { ...t, rows, press: (key?: string) => t.door[door]("est-1", {}, USER, key) };
}

async function template() {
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
  return { ...t, rows, press: (key?: string) => t.door.create(dto, USER, key) };
}

async function payout() {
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
  models.expenseCategory.findFirst.mockResolvedValue({ id: "cat-1", code: "COMMISSIONS_AND_FEES" });
  models.expense.create.mockResolvedValue({ id: "exp-1" });
  t.prisma.forTenant.mockReturnValue(models);
  t.prisma.tenantTransaction.mockImplementation((fn: any) => fn(models));
  const press = (key?: string, amount = 40) =>
    t.door.recordPayout("s1", { amount, method: "CASH" }, key);
  return { keys: t.keys, rows: payouts, statement, models, press };
}

async function bulk() {
  const t = await build(BookkeepingService, BookkeepingController);
  const rows = store(t.prisma.expense, "exp");
  const row = (rowKey: string | undefined, amount: number) => ({
    ...(rowKey && { rowKey }),
    amount,
    date: "2026-12-01",
    paymentMethod: "CASH",
  });
  const save = (...expenses: object[]) => t.door.bulkCreateExpenses({ expenses }, USER);
  const one = (key?: string) => t.door.createExpense(row(undefined, 10), USER, key);
  return { ...t, rows, row, save, one };
}

async function creditMemo() {
  const t = await build(CreditNotesService, CreditNotesController);
  const rows = store(t.prisma.creditNote, "cn");
  t.prisma.customer.findFirst.mockResolvedValue({ id: "cust-1", businessName: "Acme Retail" });
  t.service.autoApplyMemoAcrossInvoices = jest.fn(async () => ({ enabled: false }));
  const press = (key?: string, amount = 25) => t.door.create({ customerId: "cust-1", amount }, key);
  return { ...t, rows, press };
}

async function purchaseOrder() {
  const t = await build(InventoryService, InventoryController);
  const rows = store(t.prisma.purchaseOrder, "po");
  t.prisma.purchaseOrder.findFirst.mockResolvedValue(null); // the last number
  t.prisma.supplier.findUnique.mockResolvedValue({ id: "sup-1" });
  t.prisma.product.findMany.mockResolvedValue([{ id: "prod-1" }]);
  t.service.costVisibleFor = jest.fn(async () => true);
  const dto = { supplierId: "sup-1", items: [{ productId: "prod-1", qty: 2, unitCost: 1.5 }] };
  return {
    ...t,
    rows,
    press: (key?: string) => t.door.createPO(dto, { ...USER, id: "user-1" }, key),
  };
}

type Door = {
  rows: Row[];
  keys: ReturnType<typeof keyTable>;
  press: (key: string) => Promise<any>;
};
/** Named by create-doors.census.spec.ts as the proof that the door uses its key. */
const DOORS: Record<string, () => Promise<Door>> = {
  "bookkeeping/bookkeeping.controller.ts expenses": () =>
    bulk().then((t) => ({ ...t, press: t.one })),
  "bookkeeping/bookkeeping.controller.ts expenses/bulk": () =>
    bulk().then((t) => ({ ...t, press: (key) => t.save(t.row(key, 10)) })),
  "credit-notes/credit-notes.controller.ts": creditMemo,
  "estimates/estimates.controller.ts": estimate,
  "estimates/estimates.controller.ts :id/convert": () => convert("convert"),
  "estimates/estimates.controller.ts :id/convert-to-invoice": () => convert("convertToInvoice"),
  "inventory/inventory.controller.ts purchase-orders": purchaseOrder,
  "invoices/invoices.controller.ts from-order/:orderId/partial": () =>
    split().then((t) => ({ ...t, rows: t.invoices, press: (key) => t.press(4, key) })),
  "invoices/invoices.controller.ts :id/duplicate": duplicate,
  "recurring-invoices/recurring-invoices.controller.ts": template,
  "sales-agents/commission-statements.controller.ts :id/payouts": payout,
};
/** An estimate becomes one invoice, whatever the key. */
const ONCE_ONLY = /:id\/convert/;

describe("the same key twice", () => {
  it.each(Object.keys(DOORS))("%s: one row, the second answer is the first", async (name) => {
    const { rows, press } = await DOORS[name]();
    const before = rows.length;
    const first = await press("k1");
    const again = await press("k1");
    expect(rows).toHaveLength(before + 1);
    expect(again.replayed).toBeTruthy();
    expect(first.replayed).toBeFalsy();
    expect(again.id).toBe(first.id);
    if (ONCE_ONLY.test(name)) return;
    const wanted = await press("k2"); // the same figures again, on purpose
    expect(rows).toHaveLength(before + 2);
    expect(wanted.replayed).toBeFalsy();
  });
});

describe("two at once under one key", () => {
  // The purchase order looks once, inside its transaction.
  const looksTwice = Object.keys(DOORS).filter((d) => !/purchase-orders/.test(d));
  it.each(looksTwice)("%s: the second answers the first", async (name) => {
    const { rows, press, keys } = await DOORS[name]();
    const first = await press("k1");
    const after = rows.length;
    keys.check.mockResolvedValueOnce(null); // it looked before the first had committed
    const again = await press("k1");
    expect(rows).toHaveLength(after);
    expect(again.id).toBe(first.id);
    expect(again.replayed).toBeTruthy();
  });
});

describe("Split into invoice", () => {
  it("all 10, again: the same invoice, never 'more than is left'", async () => {
    const t = await split();
    const first = await t.press(10, "k1");
    await expect(t.press(10, "k1")).resolves.toMatchObject({ id: first.id });
    expect(t.li.invoicedQty).toBe(10);
  });

  it("4 of 10 lost, then the other 6 under their own key: both saved, no refusal", async () => {
    const t = await split();
    await t.press(4, "k1");
    await t.press(6, "k2");
    expect(t.invoices).toHaveLength(2);
    expect(t.li.invoicedQty).toBe(10);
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
    await expect(t.press(4, "k1", { send: true })).resolves.toMatchObject({
      status: "SENT",
      replayed: true,
    });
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

it("Duplicate: again with the restriction dialog's answer is the same copy", async () => {
  const t = await duplicate();
  const copy = await t.press("k1");
  const acked = await t.press("k1", { acknowledgeRestrictions: true, restrictionReason: "ok" });
  expect(acked.id).toBe(copy.id);
  expect(t.rows).toHaveLength(2); // the source and one copy
});

describe("Estimates", () => {
  it("a repeat uses no second number; another body under the key is 409 naming the first", async () => {
    const t = await estimate();
    const first = await t.press("k1");
    await t.press("k1");
    expect(t.service.numbering.reserveNext).toHaveBeenCalledTimes(1);
    await expect(t.press("k1", { notes: "x" })).rejects.toMatchObject({
      response: { code: "CREATE_KEY_CONFLICT", savedEstimateId: first.id },
    });
    t.rows[0].status = "VOID";
    await expect(t.press("k1")).rejects.toMatchObject({
      response: { code: "CREATE_REPLAY_TARGET_REMOVED" },
    });
  });

  it("a repeated convert carries the tax note of the first, and neither answer leaks the stored copy", async () => {
    const t = await convert("convert");
    const first = await t.press("k1");
    const again = await t.press("k1");
    expect(first.taxBasis).toMatchObject({ currentTax: 2 });
    expect(again.taxBasis).toEqual(first.taxBasis);
    expect(first).not.toHaveProperty("more");
  });
});

describe("Agent payout", () => {
  it("50 of 100 lost but saved, then the other 50 under its own key: both paid", async () => {
    const t = await payout();
    await t.press("k1", 50);
    const second = await t.press("k2", 50);
    expect(t.rows.map((p) => p.amount)).toEqual([50, 50]);
    expect(second.replayed).toBeUndefined();
    expect(t.statement.status).toBe("PAID");
  });

  it("the whole 100, again: the same payout and one expense, not 'requires an APPROVED statement'", async () => {
    const t = await payout();
    const first = await t.press("k1", 100);
    expect(t.statement.status).toBe("PAID");
    await expect(t.press("k1", 100)).resolves.toMatchObject({ id: first.id, replayed: true });
    expect(t.models.expense.create).toHaveBeenCalledTimes(1);
  });

  it("another amount under the same key: 409 names the saved payout", async () => {
    const t = await payout();
    const first = await t.press("k1", 40);
    await expect(t.press("k1", 60)).rejects.toMatchObject({
      response: { code: "CREATE_KEY_CONFLICT", savedPayoutId: first.id },
    });
  });
});

it("Credit memo and purchase order: a used key with other figures names what it saved", async () => {
  const memo = await creditMemo();
  const { id } = await memo.press("k1", 25);
  await expect(memo.press("k1", 30)).rejects.toMatchObject({
    response: { code: "IDEMPOTENCY_KEY_CONFLICT", savedCreditNoteId: id },
  });
  expect(memo.rows).toHaveLength(1);
  const { keys, press } = await purchaseOrder();
  const po = await press("k1");
  keys.check.mockResolvedValueOnce({ fingerprint: "other", poId: po.id });
  await expect(press("k1")).rejects.toMatchObject({
    response: { code: "IDEMPOTENCY_KEY_CONFLICT", savedPurchaseOrderId: po.id },
  });
});

describe("Add several expenses", () => {
  it("three rows, the answer is lost, row 1 is removed, again: 3 stored, none counted as new", async () => {
    const t = await bulk();
    const [a, b, c] = [t.row("ra", 10), t.row("rb", 20), t.row("rc", 30)];
    await t.save(a, b, c);
    const again = await t.save(b, c);
    expect(t.rows.map((r) => r.amount)).toEqual([10, 20, 30]);
    expect(again).toEqual({ created: 0, replayed: 2, errors: [], failed: [] });
  });

  it("one bad row, mended under a new key: the good rows are not saved twice, and the answer names the bad one", async () => {
    const t = await bulk();
    const { create } = t.prisma.expense;
    const real = create.getMockImplementation();
    create.mockImplementation(async (x: any) => {
      if (x.data.amount === 20) throw new Error("bad row");
      return real(x);
    });
    const [a, b, c] = [t.row("ra", 10), t.row("rb", 20), t.row("rc", 30)];
    const first = await t.save(a, b, c);
    const second = await t.save(a, t.row("rb2", 25), c);
    expect(t.rows.map((r) => r.amount)).toEqual([10, 30, 25]);
    expect(first).toEqual({
      created: 2,
      replayed: 0,
      errors: ["bad row"],
      failed: [{ rowKey: "rb", code: undefined }],
    });
    expect(second).toMatchObject({ created: 1, replayed: 2 });
  });

  it("a page opened before this release sends no row key: every row is saved, as before", async () => {
    const t = await bulk();
    await expect(t.save(t.row(undefined, 10), t.row(undefined, 10))).resolves.toMatchObject({
      created: 2,
      errors: [],
    });
    expect(t.rows).toHaveLength(2);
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

  it("the row key is an accepted field; one with a space is refused", async () => {
    const errorsOf = (rowKey: unknown) =>
      validate(
        plainToInstance(BulkCreateExpenseDto, {
          expenses: [{ amount: 1, date: "2026-12-01", rowKey }],
        }),
        {
          whitelist: true,
          forbidNonWhitelisted: true,
        },
      );
    await expect(errorsOf("row-1")).resolves.toEqual([]);
    await expect(errorsOf(undefined)).resolves.toEqual([]);
    await expect(errorsOf("a b")).resolves.toHaveLength(1);
  });
});
