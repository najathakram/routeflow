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
import { ConflictException, NotFoundException } from "@nestjs/common";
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
import { wireStockHelper } from "../inventory/testing/stock-helper-mock";
import { CreditMemoController } from "../returns/credit-memo.controller";
import { InlineReturnsService } from "../returns/inline-returns.service";
import { ReturnsController } from "../returns/returns.controller";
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
const SAVED_AT = new Date("2026-12-30T10:00:00Z");
const LATER = new Date("2026-12-30T10:05:00Z");

/** `model.create` keeps its rows, and a read by id finds them. */
function store(model: any, prefix: string, seed: Row[] = []) {
  const rows: Row[] = [...seed];
  const byId = async (a: any) =>
    rows.find(
      (r) => r.id === a.where?.id && !(a.where.status?.not && r.status === a.where.status.not),
    ) ?? null;
  model.create.mockImplementation(async (a: any) => {
    const row = { id: `${prefix}-${rows.length + 1}`, updatedAt: SAVED_AT, ...a.data };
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
    return Object.assign(row, { status: "SENT", updatedAt: LATER });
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
  const estimates = [est, { ...est, id: "est-2" }];
  const at = (a: any) => estimates.find((e) => e.id === a.where.id)!;
  t.prisma.estimate.findUnique.mockImplementation(async (a: any) => ({ ...at(a) }));
  t.prisma.estimate.updateMany.mockImplementation(async (a: any) => {
    const from = a.where.status?.in ?? [a.where.status];
    if (!from.includes(at(a).status)) return { count: 0 };
    if (a.data.status) at(a).status = a.data.status;
    return { count: 1 };
  });
  t.prisma.systemConfig.findFirst.mockResolvedValue({ value: "10" });
  t.prisma.customer.findFirst.mockResolvedValue({ pricingTier: 1 });
  const press = (key?: string, id = "est-1") => t.door[door](id, {}, USER, key);
  return { ...t, rows, estimates, press };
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
  const press = (key?: string, more: Row = {}) => t.door.create({ ...dto, ...more }, USER, key);
  return { ...t, rows, press };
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
  return { ...t, rows: payouts, statement, models, press };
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
  return { ...t, rows, row, save };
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
  const press = (key?: string, qty = 2) => {
    const items = [{ productId: "prod-1", qty, unitCost: 1.5 }];
    return t.door.createPO({ supplierId: "sup-1", items }, { ...USER, id: "user-1" }, key);
  };
  return { ...t, rows, press };
}

/** The two doors of the products return; their key is in the body and required, so they have no keyless press. */
async function inlineReturn(door: "inline" | "credit-memo") {
  const t = await build<any, any>(
    InlineReturnsService,
    door === "inline" ? ReturnsController : CreditMemoController,
  );
  const { prisma, service } = t;
  wireStockHelper(prisma, { ample: true });
  prisma.customer.findUnique.mockResolvedValue({ id: "cust-1", tenantId: "test-tenant" });
  const order: Row = { id: "ord-1", customerId: "cust-1", total: 1000, status: "PENDING" };
  prisma.order.findFirst.mockImplementation(async () => order);
  service.addonService.hasAddon.mockResolvedValue(true);
  service.quoteService.gapOrderIdsForCapture.mockResolvedValue([]);
  service.quoteService.priceInlineReturn.mockResolvedValue({
    chunks: [
      {
        sourceOrderId: "ord-0",
        sourceInvoiceItemId: "ii-1",
        sourceOrderItemId: "oi-1",
        productId: "p-1",
        pieces: 6,
        subtotal: 28,
        taxAmount: 2,
        categoryTax: 0,
        priceSource: "SOURCE_INVOICE",
        unitPrice: 28 / 6,
      },
    ],
    subtotal: 28,
    taxAmount: 2,
    categoryTax: 0,
    total: 30,
    productBreakdown: {},
  });
  let notes = 0;
  service.creditNotes.mintStandaloneInTx = jest.fn(async (_tx: any, dto: any) => ({
    ...dto,
    id: `cn-${++notes}`,
    creditNoteNumber: "CN-0001",
  }));
  service.creditNotes.autoApplyMemoAcrossInvoices = jest.fn(async () => ({ enabled: false }));
  jest.spyOn(service, "lineHeadroomRefusal").mockResolvedValue(null);

  const rows = store(prisma.return, "ret");
  const add = prisma.return.create.getMockImplementation();
  prisma.return.create.mockImplementation(async (a: any) => {
    // the pg driver adapter's shape of the unique index on (tenantId, returnKey)
    const constraint = { index: "Return_tenantId_returnKey_key" };
    if (rows.some((r) => r.returnKey === a.data.returnKey))
      throw Object.assign(new Error("Unique constraint failed"), {
        code: "P2002",
        meta: { driverAdapterError: { cause: { constraint } } },
      });
    return add(a);
  });
  prisma.return.findFirst.mockImplementation(
    async ({ where: w }: any) =>
      rows.find((r) => (w.returnKey ? r.returnKey === w.returnKey : r.id === w.id)) ?? null,
  );
  prisma.return.updateMany.mockImplementation(async (a: any) => {
    const row = rows.find((r) => r.id === a.where.id);
    if (row) Object.assign(row, a.data);
    return { count: row ? 1 : 0 };
  });
  const press = (key?: string, qty = 6) => {
    const items = [{ productId: "p-1", qty }];
    const dto = { customerId: "cust-1", orderId: "ord-1", items, returnKey: key };
    return door === "inline" ? t.door.captureInline(dto, USER) : t.door.create(dto, USER);
  };
  return { ...t, rows, order, press };
}

/**
 * THE TABLE: every door against every way of pressing Save, each mix also run on the code before W-3715 (2026-12-30).
 * A keyless press must answer, write and refuse as it did there. Under a key only the presses that used to make a
 * SECOND record of one wish answer differently.
 */
type TableDoor = {
  rows: Row[];
  keys: ReturnType<typeof keyTable>;
  press: (key?: string, other?: boolean) => Promise<any>;
  prisma: any;
  /** The insert of the door's own record. */
  create: jest.Mock;
  /** The saved record is voided or deleted. */
  remove: () => unknown;
  /** One of the door's own checks now refuses. */
  spoil: () => unknown;
  /** What a failed transaction puts back, besides `rows`. */
  held?: Row[];
};

const voided = (rows: Row[]) => () => (rows.at(-1)!.status = "VOID");
const deleted = (rows: Row[]) => () => rows.pop();

const splitDoor = (more: Row) => async (): Promise<TableDoor> => {
  const t = await split();
  return {
    ...t,
    rows: t.invoices,
    press: (key, other) => t.press(other ? 5 : 4, key, more),
    create: t.prisma.invoice.create,
    remove: voided(t.invoices),
    spoil: () => (t.li.invoicedQty = 10),
    held: [t.li],
  };
};
const convertDoor = (door: "convert" | "convertToInvoice") => async (): Promise<TableDoor> => {
  const t = await convert(door);
  return {
    ...t,
    press: (key, other) => t.press(key, other ? "est-2" : "est-1"),
    create: t.prisma.invoice.create,
    remove: voided(t.rows),
    spoil: () => (t.estimates[0].status = "DRAFT"),
    held: t.estimates,
  };
};
const returnDoor = (door: "inline" | "credit-memo") => async (): Promise<TableDoor> => {
  const t = await inlineReturn(door);
  return {
    ...t,
    press: (key, other) => t.press(key, other ? 5 : 6),
    create: t.prisma.return.create,
    remove: () => (t.rows.at(-1)!.status = "CANCELLED"),
    spoil: () => (t.order.status = "CANCELLED"),
  };
};

const expenseDoor =
  (send: (t: any, row: Row, key?: string) => Promise<any>) => async (): Promise<TableDoor> => {
    const t = await bulk();
    const more: Row = {};
    return {
      ...t,
      press: (key, other) => send(t, { ...t.row(undefined, other ? 20 : 10), ...more }, key),
      create: t.prisma.expense.create,
      remove: deleted(t.rows),
      spoil: () => {
        more.customerId = "cust-gone";
        t.prisma.customer.findMany.mockResolvedValue([]);
      },
    };
  };

/** Named by create-doors.census.spec.ts as the proof that the door uses its key. */
const DOORS: Record<string, () => Promise<TableDoor>> = {
  "invoices/invoices.controller.ts from-order/:orderId/partial": splitDoor({}),
  "invoices/invoices.controller.ts from-order/:orderId/partial, and send": splitDoor({
    send: true,
  }),
  "invoices/invoices.controller.ts :id/duplicate": async () => {
    const t = await duplicate();
    t.rows.push({ ...t.rows[0], id: "inv-src-2" });
    return {
      ...t,
      press: (key, other) => (other ? t.door.duplicate("inv-src-2", {}, USER, key) : t.press(key)),
      create: t.prisma.invoice.create,
      remove: voided(t.rows),
      spoil: () => (t.rows[0].id = "gone"),
    };
  },
  "estimates/estimates.controller.ts": async () => {
    const t = await estimate();
    return {
      ...t,
      press: (key, other) => t.press(key, other ? { notes: "x" } : {}),
      create: t.prisma.estimate.create,
      remove: voided(t.rows),
      spoil: () => t.service.priceEstimate.mockRejectedValue(new NotFoundException("No customer")),
    };
  },
  "estimates/estimates.controller.ts :id/convert": convertDoor("convert"),
  "estimates/estimates.controller.ts :id/convert-to-invoice": convertDoor("convertToInvoice"),
  "recurring-invoices/recurring-invoices.controller.ts": async () => {
    const t = await template();
    return {
      ...t,
      press: (key, other) => t.press(key, other ? { notes: "x" } : {}),
      create: t.prisma.recurringInvoice.create,
      remove: deleted(t.rows),
      spoil: () => t.prisma.customer.findMany.mockResolvedValue([]),
    };
  },
  "sales-agents/commission-statements.controller.ts :id/payouts": async () => {
    const t = await payout();
    return {
      ...t,
      press: (key, other) => t.press(key, other ? 30 : 40),
      create: t.models.commissionPayout.create,
      remove: deleted(t.rows),
      spoil: () => (t.statement.status = "DRAFT"),
      held: [t.statement],
    };
  },
  "bookkeeping/bookkeeping.controller.ts expenses": expenseDoor((t, row, key) =>
    t.door.createExpense(row, USER, key),
  ),
  "bookkeeping/bookkeeping.controller.ts expenses/bulk": expenseDoor((t, row, key) =>
    t.save({ ...row, ...(key && { rowKey: key }) }),
  ),
  "credit-notes/credit-notes.controller.ts": async () => {
    const t = await creditMemo();
    return {
      ...t,
      press: (key, other) => t.press(key, other ? 30 : 25),
      create: t.prisma.creditNote.create,
      remove: voided(t.rows),
      spoil: () => t.prisma.customer.findFirst.mockResolvedValue(null),
    };
  },
  "inventory/inventory.controller.ts purchase-orders": async () => {
    const t = await purchaseOrder();
    return {
      ...t,
      press: (key, other) => t.press(key, other ? 3 : 2),
      create: t.prisma.purchaseOrder.create,
      remove: deleted(t.rows),
      spoil: () => t.prisma.supplier.findUnique.mockResolvedValue(null),
    };
  },
  "returns/credit-memo.controller.ts": returnDoor("credit-memo"),
  "returns/returns.controller.ts inline/capture": returnDoor("inline"),
};

/** One transaction at a time, as the key's lock makes them, and a failed one puts back what it changed. */
function realTransactions({ prisma, rows, held = [] }: TableDoor) {
  const run = prisma.tenantTransaction.getMockImplementation();
  let last: Promise<unknown> = Promise.resolve();
  prisma.tenantTransaction.mockImplementation((fn: any) => {
    const mine = last.then(async () => {
      const [stored, before] = [[...rows], held.map((r) => ({ ...r }))];
      try {
        return await run(fn);
      } catch (e) {
        rows.splice(0, rows.length, ...stored);
        held.forEach((r, i) => Object.assign(r, before[i]));
        throw e;
      }
    });
    last = mine.catch(() => undefined);
    return mine;
  });
}

/** One press in words: a new record, the first one again (`replayed` or not), or the refusal. */
async function said(answer: Promise<any>, first?: string): Promise<string> {
  try {
    const a = await answer;
    if (a.errors?.length) return [a.failed?.[0].code, ...a.errors].filter(Boolean).join(": ");
    const again = `the first${a.replayed ? ", replayed" : ""}${a.changedSince ? ", changed since" : ""}`;
    return a.replayed || (first && a.id === first) ? again : "saved";
  } catch (e: any) {
    const { code, message, ...body } = e.response ?? e;
    const names = first && Object.entries(body).find(([k, v]) => /^saved/.test(k) && v === first);
    return `${code ?? e.status}: ${message}${names ? ` (${names[0]})` : ""}`;
  }
}

const OWN = { code: "ACME_REFUSED", message: "The write's own words." };

/** Each mix returns what the presses said, in order. */
const MIXES: Record<string, (d: TableDoor) => Promise<string[]>> = {
  "no key, twice": async (d) => [await said(d.press()), await said(d.press())],
  "no key, two at once": (d) => Promise.all([said(d.press()), said(d.press())]),
  "no key, a check refuses": async (d) => {
    d.spoil();
    return [await said(d.press())];
  },
  "no key, the write is refused": async (d) => {
    d.create.mockRejectedValueOnce(new ConflictException(OWN));
    return [await said(d.press()), await said(d.press())];
  },
  "a new key, then the same again": async (d) => {
    const first = d.press("k1");
    return [await said(first), await said(d.press("k1"), (await first).id)];
  },
  "the same key, another body": async (d) => {
    const first = d.press("k1");
    return [await said(first), await said(d.press("k1", true), (await first).id)];
  },
  "the same key, the record since removed": async (d) => {
    const { id } = await d.press("k1");
    d.remove();
    return [await said(d.press("k1"), id)];
  },
  "the same key, the draft changed since": async (d) => {
    const first = await said(d.press("k1"));
    const row = Object.assign(d.rows.at(-1)!, { status: "DRAFT", updatedAt: new Date() });
    return [first, await said(d.press("k1"), row.id), row.status];
  },
  "one key, two at once": (d) => Promise.all([said(d.press("k1")), said(d.press("k1"))]),
  "a key, a check refuses": async (d) => {
    d.spoil();
    return [await said(d.press("k1"))];
  },
  "a key, the write is refused, again": async (d) => {
    d.create.mockRejectedValueOnce(new ConflictException(OWN));
    return [await said(d.press("k1")), await said(d.press("k1"))];
  },
  "a key, the write is refused and nothing can be looked up after it": async (d) => {
    d.create.mockImplementationOnce(async () => {
      d.keys.check.mockRejectedValue(new Error("connection lost"));
      throw new ConflictException(OWN);
    });
    return [await said(d.press("k1"))];
  },
  "an equal second under a new key": async (d) => [
    await said(d.press("k1")),
    await said(d.press("k2")),
  ],
};

type Expected = Partial<Record<keyof typeof MIXES, [presses: unknown[], stored: number]>>;
const AGAIN = "the first, replayed";
const REFUSED = "ACME_REFUSED: The write's own words.";
const startsWith = (code: string) => expect.stringMatching(new RegExp(`^${code}: `));
/** Master saved a second record in these five, except where a door's own rows say otherwise. */
const underAKey = (conflict: string, idField: string, gone: string): Expected => ({
  "a new key, then the same again": [["saved", AGAIN], 1],
  "the same key, another body": [
    [
      "saved",
      expect.stringMatching(new RegExp(`^${conflict}: .*${idField && `\\(${idField}\\)`}$`)),
    ],
    1,
  ],
  "one key, two at once": [["saved", AGAIN], 1],
  "the same key, the record since removed": [[startsWith(gone)], 1],
});
const invoiceDoor: Expected = {
  ...underAKey("INVOICE_CREATE_KEY_CONFLICT", "savedInvoiceId", "INVOICE_REPLAY_TARGET_REMOVED"),
  "the same key, the draft changed since": [["saved", `${AGAIN}, changed since`, "DRAFT"], 1],
};
const newDoor = (idField: string) =>
  underAKey("CREATE_KEY_CONFLICT", idField, "CREATE_REPLAY_TARGET_REMOVED");
const expenseKeys = underAKey("EXPENSE_KEY_CONFLICT", "", "EXPENSE_REPLAY_TARGET_REMOVED");
/** A row that was deleted, not voided, is not in the table any more. */
const nowDeleted = (e: Expected): Expected => ({
  ...e,
  "the same key, the record since removed": [e["the same key, the record since removed"]![0], 0],
});
/** As on master: these doors give back a record that was voided or cancelled since. */
const givenBack: Expected = { "the same key, the record since removed": [[AGAIN], 1] };
const ONCE = "400: Only ACCEPTED estimates can be converted";
/** An estimate becomes one invoice, whatever the key. */
const convertRows: Expected = {
  ...invoiceDoor,
  "no key, twice": [["saved", ONCE], 1],
  "no key, two at once": [["saved", ONCE], 1],
  "an equal second under a new key": [["saved", ONCE], 1],
};
const returnRows: Expected = {
  ...underAKey("INLINE_RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS", "", ""),
  ...givenBack,
};

/** Per door: what its own check says when it refuses, and its rows that differ from USUAL. */
const TABLE: Record<string, [check: string, rows: Expected]> = {
  "invoices/invoices.controller.ts from-order/:orderId/partial": [
    "400: Requested qty 4 exceeds remaining 0 for Widget",
    invoiceDoor,
  ],
  "invoices/invoices.controller.ts from-order/:orderId/partial, and send": [
    "400: Requested qty 4 exceeds remaining 0 for Widget",
    invoiceDoor,
  ],
  "invoices/invoices.controller.ts :id/duplicate": ["404: Invoice not found", invoiceDoor],
  "estimates/estimates.controller.ts": ["404: No customer", newDoor("savedEstimateId")],
  "estimates/estimates.controller.ts :id/convert": [ONCE, convertRows],
  "estimates/estimates.controller.ts :id/convert-to-invoice": [ONCE, convertRows],
  "recurring-invoices/recurring-invoices.controller.ts": [
    "404: Customer not found",
    nowDeleted(newDoor("savedRecurringInvoiceId")),
  ],
  "sales-agents/commission-statements.controller.ts :id/payouts": [
    "409: Payouts require an APPROVED statement.",
    nowDeleted(newDoor("savedPayoutId")),
  ],
  "bookkeeping/bookkeeping.controller.ts expenses": [
    "404: Customer not found",
    nowDeleted(
      underAKey("EXPENSE_KEY_CONFLICT", "savedExpenseId", "EXPENSE_REPLAY_TARGET_REMOVED"),
    ),
  ],
  // The answer is for the whole list; `failed` names the saved expense (its own test below).
  "bookkeeping/bookkeeping.controller.ts expenses/bulk": [
    "Customer not found",
    nowDeleted(expenseKeys),
  ],
  "credit-notes/credit-notes.controller.ts": [
    "404: Customer not found",
    { ...underAKey("IDEMPOTENCY_KEY_CONFLICT", "savedCreditNoteId", ""), ...givenBack },
  ],
  "inventory/inventory.controller.ts purchase-orders": [
    "404: Supplier not found",
    nowDeleted(underAKey("IDEMPOTENCY_KEY_CONFLICT", "savedPurchaseOrderId", "404")),
  ],
  "returns/credit-memo.controller.ts": [
    "INLINE_RETURN_ORDER_CANCELLED: Cannot capture a return against a cancelled order",
    returnRows,
  ],
  "returns/returns.controller.ts inline/capture": [
    "INLINE_RETURN_ORDER_CANCELLED: Cannot capture a return against a cancelled order",
    returnRows,
  ],
};
const USUAL = (check: string): Expected => ({
  "no key, twice": [["saved", "saved"], 2],
  "no key, two at once": [["saved", "saved"], 2],
  "no key, a check refuses": [[check], 0],
  "no key, the write is refused": [[REFUSED, "saved"], 1],
  "a key, a check refuses": [[check], 0],
  "a key, the write is refused, again": [[REFUSED, "saved"], 1],
  "a key, the write is refused and nothing can be looked up after it": [[REFUSED], 0],
  "an equal second under a new key": [["saved", "saved"], 2],
});

describe.each(Object.keys(DOORS))("%s", (name) => {
  // The two products-return doors refuse a request without a key.
  const mixes = Object.keys(MIXES)
    .filter((m) => !/^returns/.test(name) || !/^no key/.test(m))
    .filter((m) => /^invoices|convert/.test(name) || !/draft changed/.test(m)); // only invoices are sent
  it.each(mixes)("%s", async (mix) => {
    const d = await DOORS[name]();
    realTransactions(d);
    const before = d.rows.length;
    const [check, rows] = TABLE[name];
    const [presses, stored] = { ...USUAL(check), ...rows }[mix]!;
    expect(await MIXES[mix](d)).toEqual(presses);
    expect(d.rows.length - before).toBe(stored);
    if (/^no key/.test(mix)) expect(d.keys.check).not.toHaveBeenCalled();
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
    // refused under the invoice's lock when it changes between the look and the send
    expect(t.send.mock.calls[1][1]).toEqual({ expectedUpdatedAt: SAVED_AT.toISOString() });
  });

  it("split and sent, back to draft, price corrected, the same key again: it stays that draft", async () => {
    const t = await split();
    await t.press(4, "k1", { send: true });
    Object.assign(t.invoices[0], { status: "DRAFT", total: 36, updatedAt: new Date() });
    const again = await t.press(4, "k1", { send: true });
    expect(again).toMatchObject({ status: "DRAFT", total: 36, replayed: true, changedSince: true });
    expect(t.send).toHaveBeenCalledTimes(1);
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

  it("another amount under a used row key: the answer names the saved expense", async () => {
    const t = await bulk();
    await t.save(t.row("ra", 10));
    const { failed } = await t.save(t.row("ra", 20));
    const savedExpenseId = t.rows[0].id;
    expect(failed).toEqual([{ rowKey: "ra", code: "EXPENSE_KEY_CONFLICT", savedExpenseId }]);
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
