/**
 * W-3095: a bulk re-price that some invoices can't take still writes nothing, but now names EVERY one of them
 * (`cannotChange`, `canChange`) under the same status, code and message as before, and a second request that leaves
 * exactly those out writes the rest.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: class InvoicePdfService {} }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../common/msrp", () => ({ loadMsrpMap: jest.fn().mockResolvedValue(new Map()) }));
jest.mock("./credit-exposure", () => ({
  ...jest.requireActual("./credit-exposure"),
  loadCreditExposure: jest.fn(),
}));
let mockRole = "OPERATOR";
jest.mock("../tenant/impersonation-context", () => ({
  ...jest.requireActual("../tenant/impersonation-context"),
  currentRequestRole: () => mockRole,
}));
jest.mock("../regulated/filing-lock", () => ({
  ...jest.requireActual("../regulated/filing-lock"),
  assertSalesNotLockedForEdit: jest.fn(),
}));

import { BadRequestException, ConflictException, Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { plainToInstance } from "class-transformer";
import { validateSync } from "class-validator";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { EntitlementsService } from "../billing/entitlements.service";
import { PolicyService } from "../policy/policy.service";
import { PrismaService } from "../prisma/prisma.service";
import { assertSalesNotLockedForEdit } from "../regulated/filing-lock";
import { createMockPrisma } from "../testing/prisma-mock";
import { loadCreditExposure } from "./credit-exposure";
import { PriceAdjustmentDto } from "./dto/price-adjustment.dto";
import { InvoicesService } from "./invoices.service";

const autoMock = () =>
  new Proxy({} as Record<string | symbol, jest.Mock>, {
    get: (t, k) =>
      k === "then" || typeof k === "symbol"
        ? undefined
        : (t[k] ??= jest.fn().mockResolvedValue(undefined)),
  });

/** 1 x $price of the same product on every invoice. */
const line = (n: number, price: number, over: Record<string, unknown> = {}) => ({
  id: `l${n}`,
  invoiceId: `inv-${n}`,
  productId: "prod-x",
  description: "Widget",
  trackedCategoryId: null,
  trackedSubcategoryId: null,
  unitPrice: price,
  discount: 0,
  subtotal: price,
  qty: 1,
  taxRate: 0,
  categoryTaxAmount: 0,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitLabel: null,
  promoFreeUnits: null,
  orderItemId: null,
  ...over,
});
const invoiceOf = (n: number, price = 50, over: Record<string, unknown> = {}) => ({
  id: `inv-${n}`,
  invoiceNumber: `INV-${n}`,
  customerId: "cust-1",
  orderId: null as string | null,
  status: InvoiceStatus.SENT as InvoiceStatus,
  discount: 0,
  shippingFee: 0,
  subtotal: price,
  taxAmount: 0,
  total: price,
  internalNotes: null,
  dueDate: null,
  payments: [] as any[],
  items: [line(n, price)],
  ...over,
});
const paid = (amount: number) => [{ status: "PAID", amount, method: "CASH" }];
/** A stored line discount of 40 on a $50 line: any price under 40 makes the line negative. */
const badLine = (n: number) =>
  invoiceOf(n, 10, { items: [line(n, 50, { discount: 40, subtotal: 10 })] });
/** $3 of tax on a line taxed at 10% of $50: the stored rates can't reproduce it. */
const badTax = (n: number) =>
  invoiceOf(n, 50, { taxAmount: 3, total: 53, items: [line(n, 50, { taxRate: 0.1 })] });

describe("W-3095: change the others", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let stored: Record<string, any[]>;
  let mode: string | undefined;
  let limit: number | null;
  let warn: jest.SpyInstance;
  const locked = assertSalesNotLockedForEdit as jest.Mock;

  const arrange = (invoices: any[], orders: Record<string, any> = {}) => {
    const byId = Object.fromEntries(invoices.map((i) => [i.id, i]));
    stored = Object.fromEntries(invoices.map((i) => [i.id, i.items.map((l: any) => ({ ...l }))]));
    prisma.invoice.findUnique.mockImplementation(async ({ where }: any) => byId[where.id] ?? null);
    prisma.invoice.findMany.mockImplementation(async ({ where }: any) =>
      where.orderId ? invoices.filter((i) => i.orderId === where.orderId) : invoices,
    );
    prisma.order.findUnique.mockImplementation(async ({ where }: any) => orders[where.id] ?? null);
    prisma.invoice.groupBy.mockResolvedValue([]);
    prisma.customer.findFirst.mockImplementation(async () => ({
      isTaxExempt: false,
      creditLimit: limit,
    }));
    prisma.trackedCategory.findMany.mockResolvedValue([]);
    prisma.product.findMany.mockResolvedValue([]);
    prisma.invoice.update.mockResolvedValue({});
    prisma.invoiceItem.update.mockImplementation(async ({ where, data }: any) => {
      for (const rows of Object.values(stored))
        for (const r of rows) if (r.id === where.id) Object.assign(r, data);
      return {};
    });
    prisma.invoiceItem.findMany.mockImplementation(
      async ({ where }: any) => stored[where.invoiceId] ?? [],
    );
  };
  /** The last invoice arranged is the one the panel is open on unless said otherwise. */
  const run = (price: number, source: number, leaveOut?: string[]) =>
    service.applyPriceAdjustment(`inv-${source}`, {
      items: [{ itemId: `l${source}`, newUnitPrice: price }],
      scope: "ALL_CUSTOMER_SINCE",
      sinceDate: "2026-01-01",
      ...(leaveOut ? { leaveOutInvoiceIds: leaveOut } : {}),
    });
  const caught = async (p: Promise<unknown>): Promise<any> => {
    const err: any = await p.then(
      () => null,
      (e) => e,
    );
    expect(err).not.toBeNull();
    return err;
  };
  const written = () => prisma.invoice.update.mock.calls.map((c) => c[0].where.id);
  const noWrites = () => {
    expect(prisma.invoiceItem.update).not.toHaveBeenCalled();
    expect(prisma.invoiceItem.updateMany).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  };
  const ids = (body: any) => body.cannotChange.map((c: any) => c.invoiceId);

  beforeEach(async () => {
    delete process.env.PLAN_FLAG_ENFORCEMENT;
    mode = "block";
    limit = null;
    mockRole = "OPERATOR";
    locked.mockReset().mockResolvedValue(undefined);
    (loadCreditExposure as jest.Mock).mockResolvedValue({
      counted: 950,
      openAdvances: 0,
      excludedOrderPaid: 0,
      excludedOrderUnsettledOutstanding: 0,
    });
    prisma = createMockPrisma();
    const module = await Test.createTestingModule({ providers: [InvoicesService] })
      .useMocker((token) => {
        if (token === PrismaService) return prisma;
        if (token === EntitlementsService) return { hasFlag: jest.fn().mockResolvedValue(false) };
        if (token === PolicyService) return { resolve: jest.fn(async () => mode) };
        return autoMock();
      })
      .compile();
    service = module.get(InvoicesService);
    warn = jest.spyOn(Logger.prototype, "warn").mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());
  const watchLines = () => warn.mock.calls.filter((c) => String(c[0]).startsWith("credit limit"));

  describe("each reason alone, under today's status, code and message", () => {
    it("overpaid: every one of them, with the amount", async () => {
      arrange([invoiceOf(1), invoiceOf(2, 50, { payments: paid(40) }), invoiceOf(3)]);
      const err = await caught(run(20, 3));
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.getResponse()).toEqual({
        code: API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS,
        message:
          "This price change would leave 1 invoice overpaid: INV-2 by $20.00. " +
          "Nothing was changed. Issue a credit memo on each of them instead.",
        overpaid: [
          { invoiceId: "inv-2", invoiceNumber: "INV-2", paid: 40, newTotal: 20, overpaidBy: 20 },
        ],
        cannotChange: [
          {
            invoiceId: "inv-2",
            invoiceNumber: "INV-2",
            code: API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS,
            overpaidBy: 20,
          },
        ],
        canChange: 2,
      });
      noWrites();
    });

    it("bad lines: the first is named as before, both are listed", async () => {
      arrange([badLine(1), badLine(2), invoiceOf(3)]);
      const err = await caught(run(5, 3));
      expect(err.getStatus()).toBe(400);
      expect(err.getResponse().code).toBe(API_ERROR_CODES.MONEY_INVARIANT);
      expect(err.getResponse().message).toMatch(
        /^Invoice INV-1: Line item "Widget" has a negative subtotal/,
      );
      expect(ids(err.getResponse())).toEqual(["inv-1", "inv-2"]);
      expect(err.getResponse().canChange).toBe(1);
      noWrites();
    });

    it("a filed period (409)", async () => {
      arrange([invoiceOf(1), invoiceOf(2)]);
      locked.mockImplementation(async (_db: any, where: any) => {
        if (where.invoiceId === "inv-1")
          throw new ConflictException({
            code: API_ERROR_CODES.FILED_PERIOD_LOCKED,
            message: "Filed.",
            periodKey: "2026-Q1",
          });
      });
      const err = await caught(run(20, 2));
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse()).toEqual({
        code: API_ERROR_CODES.FILED_PERIOD_LOCKED,
        message: "Invoice INV-1: Filed.",
        periodKey: "2026-Q1",
        cannotChange: [
          {
            invoiceId: "inv-1",
            invoiceNumber: "INV-1",
            code: API_ERROR_CODES.FILED_PERIOD_LOCKED,
          },
        ],
        canChange: 1,
      });
      noWrites();
    });

    it("an uncoded refusal keeps Nest's own body and gains the two fields", async () => {
      arrange([invoiceOf(1), invoiceOf(2)]);
      locked.mockImplementation(async (_db: any, where: any) => {
        if (where.invoiceId === "inv-1") throw new BadRequestException("Plain words.");
      });
      const err = await caught(run(20, 2));
      expect(err.getResponse()).toEqual({
        statusCode: 400,
        error: "Bad Request",
        message: "Invoice INV-1: Plain words.",
        cannotChange: [
          {
            invoiceId: "inv-1",
            invoiceNumber: "INV-1",
            code: API_ERROR_CODES.PRICE_ADJUSTMENT_REFUSED,
          },
        ],
        canChange: 1,
      });
    });

    it("stored tax that can't be checked", async () => {
      arrange([badTax(1), invoiceOf(2)]);
      const err = await caught(run(20, 2));
      expect(err.getStatus()).toBe(409);
      expect(err.getResponse().code).toBe(API_ERROR_CODES.INVOICE_TAX_STATE_STALE);
      expect(err.getResponse().message).toMatch(/^Invoice INV-1: This invoice's stored tax/);
      expect(err.getResponse().cannotChange).toEqual([
        {
          invoiceId: "inv-1",
          invoiceNumber: "INV-1",
          code: API_ERROR_CODES.INVOICE_TAX_STATE_STALE,
        },
      ]);
    });

    it("a broken amount on an order: every target of that order, the order's own message", async () => {
      const nan = invoiceOf(9, 50, { orderId: "o1", items: [line(9, 50, { subtotal: NaN })] });
      const batch = [invoiceOf(1, 50, { orderId: "o1" }), invoiceOf(2), nan];
      arrange(batch, { o1: { id: "o1", lineItems: [] } });
      const err = await caught(run(20, 2));
      expect(err.getStatus()).toBe(400);
      expect(err.getResponse().code).toBe(API_ERROR_CODES.MONEY_INVARIANT);
      expect(err.getResponse().message).not.toMatch(/^Invoice INV/); // as before: not prefixed
      expect(ids(err.getResponse())).toEqual(["inv-1", "inv-9"]);
      expect(err.getResponse().canChange).toBe(1);
      noWrites();
    });

    it("a fault that is not a refusal still throws at once", async () => {
      arrange([invoiceOf(1), invoiceOf(2)]);
      locked.mockRejectedValue(new Error("db down"));
      await expect(run(20, 2)).rejects.toThrow("db down");
      expect(locked).toHaveBeenCalledTimes(1);
    });
  });

  it("mixed: the first non-overpay refusal is thrown, the list has all of them in reading order", async () => {
    limit = 980; // counted 950: inv-3 and inv-4 raise 20 each, so the older of the two goes
    arrange([
      invoiceOf(1, 50, { payments: paid(40) }),
      badLine(2),
      invoiceOf(3, 10),
      invoiceOf(4, 10),
      invoiceOf(5, 45), // source
    ]);
    const err = await caught(run(30, 5));
    expect(err.getStatus()).toBe(400);
    expect(err.getResponse().code).toBe(API_ERROR_CODES.MONEY_INVARIANT);
    expect(err.getResponse().message).toMatch(/^Invoice INV-2: /);
    expect(err.getResponse().cannotChange.map((c: any) => [c.invoiceId, c.code])).toEqual([
      ["inv-1", API_ERROR_CODES.PRICE_ADJUSTMENT_OVERPAYS],
      ["inv-2", API_ERROR_CODES.MONEY_INVARIANT],
      ["inv-3", API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED],
    ]);
    expect(err.getResponse().canChange).toBe(2);
    noWrites();
  });

  it("mixed with the credit limit: credit is judged on the others, in the same answer, logging nothing", async () => {
    limit = 1000;
    mode = "block";
    arrange([badTax(1), invoiceOf(2, 10), invoiceOf(3, 10)]);
    const err = await caught(run(45, 3));
    expect(err.getResponse().code).toBe(API_ERROR_CODES.INVOICE_TAX_STATE_STALE);
    expect(err.getResponse().cannotChange.map((c: any) => [c.invoiceId, c.code])).toEqual([
      ["inv-1", API_ERROR_CODES.INVOICE_TAX_STATE_STALE],
      ["inv-2", API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED],
    ]);
    expect(watchLines()).toHaveLength(0);
  });

  it("watch mode: a batch refused for another reason logs no credit line; a saved one logs as before", async () => {
    limit = 960;
    mode = "watch";
    arrange([invoiceOf(1, 50, { payments: paid(40) }), invoiceOf(2, 10)]);
    await caught(run(30, 2));
    expect(watchLines()).toHaveLength(0);
  });

  describe("the second request leaves exactly the listed ones out", () => {
    const batch = () => [
      invoiceOf(1),
      invoiceOf(2, 50, { payments: paid(40) }),
      invoiceOf(3),
      badTax(4),
    ];

    it("writes the rest; the left-out rows are untouched, with no audit note", async () => {
      arrange(batch());
      await run(20, 3, ["inv-2", "inv-4", "not-in-range"]);
      expect(written()).toEqual(["inv-1", "inv-3"]);
      expect(prisma.invoiceItem.update.mock.calls.map((c) => c[0].where.id)).toEqual(["l1", "l3"]);
      expect(stored["inv-2"][0].unitPrice).toBe(50);
      expect(stored["inv-4"][0].unitPrice).toBe(50);
    });

    it("one more can't change: nothing written, the full list again (left-out ones included)", async () => {
      arrange(batch());
      const err = await caught(run(20, 3, ["inv-2"]));
      expect(err.getResponse().code).toBe(API_ERROR_CODES.INVOICE_TAX_STATE_STALE);
      expect(ids(err.getResponse())).toEqual(["inv-2", "inv-4"]);
      expect(err.getResponse().canChange).toBe(2);
      noWrites();
    });

    it("a left-out invoice that would pass now stays left out and stays listed", async () => {
      arrange(batch());
      const err = await caught(run(20, 3, ["inv-1", "inv-2"]));
      expect(ids(err.getResponse())).toEqual(["inv-1", "inv-2", "inv-4"]);
      expect(err.getResponse().canChange).toBe(1);
    });

    it("the source left out: the others are written and the answer says the source was not", async () => {
      arrange([invoiceOf(1), invoiceOf(2, 50, { payments: paid(40) })]);
      const out: any = await run(20, 2, ["inv-2"]);
      expect(written()).toEqual(["inv-1"]);
      expect(out.bulkSourceNotChanged).toBe(true);
    });

    it("everything left out: the 'No invoices match' refusal, nothing written", async () => {
      arrange([invoiceOf(1), invoiceOf(2)]);
      const err = await caught(run(20, 2, ["inv-1", "inv-2"]));
      expect(err.getStatus()).toBe(400);
      expect(err.message).toBe("No invoices match from 2026-01-01. Nothing was changed.");
      noWrites();
    });

    it("SINGLE ignores the field", async () => {
      arrange([invoiceOf(1)]);
      await service.applyPriceAdjustment("inv-1", {
        items: [{ itemId: "l1", newUnitPrice: 20 }],
        scope: "SINGLE",
        leaveOutInvoiceIds: ["inv-1"],
      });
      expect(written()).toEqual(["inv-1"]);
    });
  });

  it("every invoice failing: canChange is 0", async () => {
    arrange([invoiceOf(1, 50, { payments: paid(40) }), invoiceOf(2, 50, { payments: paid(45) })]);
    const err = await caught(run(20, 2));
    expect(err.getResponse().canChange).toBe(0);
    expect(ids(err.getResponse())).toEqual(["inv-1", "inv-2"]);
  });

  describe("the credit limit", () => {
    const four = () => [invoiceOf(1, 30), invoiceOf(2, 30), invoiceOf(3, 30), invoiceOf(4, 30)];

    it("leaves out the oldest first, only as many as needed; figures are the whole batch's", async () => {
      limit = 1000; // counted 950, four raises of 20: two fit
      arrange(four());
      const err = await caught(run(50, 4));
      expect(err.getResponse()).toMatchObject({
        code: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
        limit: 1000,
        exposure: 1030,
      });
      expect(ids(err.getResponse())).toEqual(["inv-1", "inv-2"]);
      expect(err.getResponse().canChange).toBe(2);
      expect(watchLines()).toHaveLength(0);
      noWrites();
      await run(50, 4, ids(err.getResponse()));
      expect(written()).toEqual(["inv-3", "inv-4"]);
    });

    it("the invoice the panel is on goes last, though it is the oldest", async () => {
      limit = 970; // one raise of 20 fits
      arrange(four());
      const err = await caught(run(50, 1));
      expect(ids(err.getResponse())).toEqual(["inv-2", "inv-3", "inv-4"]);
    });

    it("a source too big to keep on its own goes, and doesn't take the others with it", async () => {
      limit = 980; // room 30: the source raises 40, the others 20 each
      arrange([invoiceOf(1, 10), invoiceOf(2, 30), invoiceOf(3, 30)]);
      const err = await caught(run(50, 1));
      expect(ids(err.getResponse())).toEqual(["inv-2", "inv-1"]); // reading order: the source last
      expect(err.getResponse().canChange).toBe(1);
    });

    it("no room at all: the source is left out too and nothing can change", async () => {
      limit = 950;
      arrange(four());
      const err = await caught(run(50, 4));
      expect(err.getResponse().canChange).toBe(0);
    });

    it("drafts and order invoices are not left out", async () => {
      limit = 950;
      arrange([
        invoiceOf(1, 30, { status: InvoiceStatus.DRAFT }),
        invoiceOf(2, 30, { orderId: "o1" }),
        invoiceOf(3, 30),
      ]);
      const err = await caught(run(50, 3));
      expect(ids(err.getResponse())).toEqual(["inv-3"]);
      expect(err.getResponse().canChange).toBe(2);
    });

    it("a reader who may not see figures: today's refusal, unchanged", async () => {
      limit = 950;
      mockRole = "DRIVER";
      arrange(four());
      const err = await caught(run(50, 4));
      expect(err.getResponse()).toEqual({
        code: API_ERROR_CODES.CREDIT_LIMIT_REFUSED,
        message: expect.any(String),
        action: "edit",
      });
    });

    it.each(["watch", "off"])("%s: saves every one", async (m) => {
      limit = 950;
      mode = m;
      arrange(four());
      await run(50, 4);
      expect(written()).toHaveLength(4);
    });

    it("lowering prices with Block on: saves every one", async () => {
      limit = 1;
      arrange(four());
      await run(10, 4);
      expect(written()).toHaveLength(4);
    });
  });

  it("the request field: UUIDs only, bounded", () => {
    const errorsFor = (leaveOutInvoiceIds: unknown) =>
      validateSync(
        plainToInstance(PriceAdjustmentDto, {
          items: [],
          scope: "ALL_CUSTOMER_SINCE",
          leaveOutInvoiceIds,
        }),
      ).map((e) => e.property);
    const uuid = "3f2b8c1e-9d4a-4b6f-8a2e-1c5d7e9f0a1b";
    expect(errorsFor(undefined)).toEqual([]);
    expect(errorsFor([uuid])).toEqual([]);
    expect(errorsFor(["inv-1"])).toEqual(["leaveOutInvoiceIds"]);
    expect(errorsFor(uuid)).toEqual(["leaveOutInvoiceIds"]);
    expect(errorsFor(Array(2001).fill(uuid))).toEqual(["leaveOutInvoiceIds"]);
  });
});
