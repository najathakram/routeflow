/**
 * C-2b (Lens ruling 12-02, owner box 1 = A): a retroactive price adjustment that RAISES an issued plain invoice's total
 * is judged against the customer's credit limit through C-2's one helper (`assertIssuedRaiseCredit`), at two moments:
 * - bulk (ALL_CUSTOMER_SINCE): the SUM of the plain issued targets' raises, once at pre-flight, before any write, so a
 *   refusal is never a partial batch (SA-651 MED-1);
 * - every invoice, both scopes: a backstop inside that invoice's own transaction, under its lock (SINGLE has no
 *   pre-flight; in bulk it bounds a race, reported through the existing PARTIAL body).
 * Never judged: a DRAFT target, an order-linked target (#4789 Lens fix 2), a lowered price, the check resolved off.
 * The exposure derivation is mocked at its module boundary; the guard is real.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: class InvoicePdfService {} }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../common/msrp", () => ({ loadMsrpMap: jest.fn().mockResolvedValue(new Map()) }));
jest.mock("./credit-exposure", () => ({
  ...jest.requireActual("./credit-exposure"),
  loadCreditExposure: jest.fn(),
}));
jest.mock("../tenant/impersonation-context", () => ({
  ...jest.requireActual("../tenant/impersonation-context"),
  currentRequestRole: () => "OPERATOR", // W-1963 C1b: a raise's 409 shows its figures to the office staff who made the request
}));

import { ConflictException, Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { EntitlementsService } from "../billing/entitlements.service";
import { PrismaService } from "../prisma/prisma.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { loadCreditExposure } from "./credit-exposure";
import { InvoicesService } from "./invoices.service";
import {
  assertBulkRaiseCredit,
  bulkWriteOrder,
  commitPriceAdjustment,
} from "./price-adjustment-ledger";

const autoMock = () =>
  new Proxy({} as Record<string | symbol, jest.Mock>, {
    get: (t, k) =>
      k === "then" || typeof k === "symbol"
        ? undefined
        : (t[k] ??= jest.fn().mockResolvedValue(undefined)),
  });

/** One line, qty 1, no tax: the invoice total is the line's price. */
const line = (n: number, price: number) => ({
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
});
const invoiceOf = (n: number, price: number, over: Record<string, unknown> = {}) => ({
  id: `inv-${n}`,
  invoiceNumber: `INV-${n}`,
  customerId: "cust-1",
  orderId: null,
  status: InvoiceStatus.SENT,
  discount: 0,
  shippingFee: 0,
  subtotal: price,
  taxAmount: 0,
  total: price,
  internalNotes: null,
  dueDate: null,
  payments: [],
  items: [line(n, price)],
  ...over,
});
const exposure = loadCreditExposure as jest.Mock;
const counted = (...values: number[]) => {
  exposure.mockReset();
  for (const c of values)
    exposure.mockResolvedValueOnce({
      counted: c,
      openAdvances: 0,
      excludedOrderPaid: 0,
      excludedOrderUnsettledOutstanding: 0,
    });
  exposure.mockResolvedValue({
    counted: values[values.length - 1] ?? 0,
    openAdvances: 0,
    excludedOrderPaid: 0,
    excludedOrderUnsettledOutstanding: 0,
  });
};

describe("C-2b: a price adjustment that raises an issued plain invoice is judged against the credit limit", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let ledger: Record<string, jest.Mock>;
  let stored: Record<string, any[]>;
  const savedSwitch = process.env.PLAN_FLAG_ENFORCEMENT;

  const arrange = (invoices: any[]) => {
    const byId = Object.fromEntries(invoices.map((i) => [i.id, i]));
    stored = Object.fromEntries(invoices.map((i) => [i.id, i.items.map((l: any) => ({ ...l }))]));
    prisma.invoice.findUnique.mockImplementation(async ({ where }: any) => byId[where.id] ?? null);
    prisma.invoice.findMany.mockResolvedValue(invoices);
    // One row answers both reads: the service's exemption read and the guard's limit read.
    prisma.customer.findFirst.mockResolvedValue({ isTaxExempt: false, creditLimit: 1000 });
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
  const single = (price: number) =>
    service.applyPriceAdjustment("inv-1", {
      items: [{ itemId: "l1", newUnitPrice: price }],
      scope: "SINGLE",
    });
  const bulk = (price: number) =>
    service.applyPriceAdjustment("inv-1", {
      items: [{ itemId: "l1", newUnitPrice: price }],
      scope: "ALL_CUSTOMER_SINCE",
      sinceDate: "2026-01-01",
    });
  const caught = async (p: Promise<unknown>) => {
    const err: any = await p.then(
      () => null,
      (e) => e,
    );
    expect(err).not.toBeNull();
    return err;
  };
  const totalWritten = (id: string) =>
    prisma.invoice.update.mock.calls.find((c) => c[0].where.id === id)?.[0].data.total;

  beforeEach(async () => {
    delete process.env.PLAN_FLAG_ENFORCEMENT; // switch off: the credit check applies (legacy rule)
    prisma = createMockPrisma();
    const module = await Test.createTestingModule({ providers: [InvoicesService] })
      .useMocker((token) => {
        if (token === PrismaService) return prisma;
        if (token === EntitlementsService) return { hasFlag: jest.fn().mockResolvedValue(false) };
        return autoMock();
      })
      .compile();
    service = module.get(InvoicesService);
    ledger = (service as any).ledger;
    jest.spyOn(Logger.prototype, "warn").mockImplementation();
    counted(950);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (savedSwitch === undefined) delete process.env.PLAN_FLAG_ENFORCEMENT;
    else process.env.PLAN_FLAG_ENFORCEMENT = savedSwitch;
  });

  it("P1 SINGLE: plain SENT 100 -> 180, counted 950, limit 1000 -> 409 CREDIT_LIMIT_EXCEEDED at 1030, no total written", async () => {
    arrange([invoiceOf(1, 100)]);
    const err = await caught(single(180));
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      code: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
      limit: 1000,
      exposure: 1030,
    });
    // Refused inside the invoice's transaction, before its total or ledger write: the line writes roll back with it.
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(ledger.correctSaleForPriceChange).not.toHaveBeenCalled();
  });

  it("P2 ALL_CUSTOMER_SINCE: two plain SENT targets raised by 30 and 40, counted 950 -> one 409 at pre-flight (1020), both untouched, not PARTIAL", async () => {
    arrange([invoiceOf(1, 50), invoiceOf(2, 40)]); // re-priced to 80: +30 and +40
    const err = await caught(bulk(80));
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({
      code: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
      exposure: 1020,
    });
    expect(err.getResponse().code).not.toBe(API_ERROR_CODES.PRICE_ADJUSTMENT_PARTIAL);
    expect(err.getResponse()).toMatchObject({ canChange: 1 }); // W-3095
    expect(exposure).toHaveBeenCalledTimes(2); // the sum, then one try without the oldest (W-3095)
    expect(prisma.invoiceItem.update).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
    expect(ledger.correctSaleForPriceChange).not.toHaveBeenCalled();
  });

  it.each([
    ["under the limit", 140, "fits", ["inv-1", "inv-2"]],
    ["over the limit", 160, API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED, ["inv-2", "inv-1"]],
  ])(
    "W-3095: a raise with no status is judged like an issued one, %s",
    async (_n, to, answer, order) => {
      arrange([invoiceOf(1, 100)]); // the customer and its limit, 1000
      const totals = new Map([["inv-1", to]]);
      const judged = (status: InvoiceStatus | null) =>
        assertBulkRaiseCredit(
          prisma,
          [{ inv: { ...invoiceOf(1, 100), status } }],
          totals,
          true,
          true,
        ).then(
          () => ({ code: "fits" }),
          (e) => e.getResponse(),
        );
      const issued = await judged(InvoiceStatus.SENT);
      expect(issued).toMatchObject({ code: answer });
      expect(await judged(null)).toEqual(issued);
      // so an order's draft counts as owed: over the limit the plain invoice is written first
      const draft = invoiceOf(1, 100, { orderId: "ord-1", status: InvoiceStatus.DRAFT });
      const plans = [{ inv: draft }, { inv: invoiceOf(2, 100) }];
      const written = await bulkWriteOrder(prisma, plans, totals, true);
      expect(written.map((p) => p.inv.id)).toEqual(order);
    },
  );

  describe("P3 never judged, and no exposure read", () => {
    it("a plain DRAFT target's raise (SINGLE and bulk)", async () => {
      arrange([invoiceOf(1, 100, { status: InvoiceStatus.DRAFT })]);
      await single(900);
      expect(totalWritten("inv-1")).toBe(900);
      arrange([invoiceOf(1, 100, { status: InvoiceStatus.DRAFT })]);
      await bulk(900);
      expect(exposure).not.toHaveBeenCalled();
    });

    it("a lowered price", async () => {
      arrange([invoiceOf(1, 100)]);
      await single(60);
      expect(totalWritten("inv-1")).toBe(60);
      expect(exposure).not.toHaveBeenCalled();
    });

    it("the check resolved off (switch on, tenant without the credit flag): the raise is saved", async () => {
      process.env.PLAN_FLAG_ENFORCEMENT = "on";
      arrange([invoiceOf(1, 100), invoiceOf(2, 100)]);
      await single(900);
      expect(totalWritten("inv-1")).toBe(900);
      arrange([invoiceOf(1, 100), invoiceOf(2, 100)]);
      await bulk(900);
      expect(exposure).not.toHaveBeenCalled();
    });

    it("an order-linked SENT target's raise: neither the pre-flight sum nor the in-tx backstop judges it", async () => {
      const db: any = { customer: { findFirst: jest.fn() } };
      const linked = invoiceOf(1, 100, { orderId: "ord-1" });
      await assertBulkRaiseCredit(db, [{ inv: linked }], new Map([["inv-1", 900]]), true);
      const tx: any = {
        invoiceItem: { findMany: jest.fn().mockResolvedValue([line(1, 900)]) },
        invoice: { update: jest.fn() },
        customer: { findFirst: jest.fn() },
      };
      await commitPriceAdjustment({
        inv: linked,
        itemUpdates: [],
        auditLine: "x",
        tx,
        isTaxExempt: false,
        recomputeStatus: () => InvoiceStatus.SENT,
        ledger: { correctSaleForPriceChange: jest.fn() } as any,
        resync: jest.fn(),
        creditCheck: true,
      });
      expect(tx.invoice.update).toHaveBeenCalled();
      expect(db.customer.findFirst).not.toHaveBeenCalled();
      expect(tx.customer.findFirst).not.toHaveBeenCalled();
      expect(exposure).not.toHaveBeenCalled();
    });
  });

  // W-2012: the source invoice (inv-1, the one the request comes from) commits LAST, so the order is 2, 3, 1.
  it("P4 bulk: the pre-flight passes, the exposure rises before the second target's tx -> it refuses with CREDIT_LIMIT_EXCEEDED, reported as PARTIAL (applied [2], skipped [the source])", async () => {
    arrange([invoiceOf(1, 50), invoiceOf(2, 50), invoiceOf(3, 50)]); // re-priced to 60: +10 each
    // pre-flight: 960 + 30 = 990 passes; inv-2's tx: 960 + 10 = 970 passes; inv-3's tx: 995 + 10 = 1005 refuses.
    counted(960, 960, 995);
    const err = await caught(bulk(60));
    expect(err).toBeInstanceOf(ConflictException);
    const body = err.getResponse();
    expect(body.code).toBe(API_ERROR_CODES.PRICE_ADJUSTMENT_PARTIAL);
    expect(body.applied).toEqual(["inv-2"]);
    expect(body.refused).toMatchObject({
      invoiceId: "inv-3",
      invoiceNumber: "INV-3",
      code: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
    });
    expect(body.skipped).toEqual(["inv-1"]); // the source is still unpriced, so a repeat can finish it
    expect(body.canRepeat).toBe(true);
    expect(totalWritten("inv-2")).toBe(60);
    expect(totalWritten("inv-3")).toBeUndefined();
    expect(totalWritten("inv-1")).toBeUndefined();
  });

  // W-3095: an order's raise is not judged, but it is owed once written. The open invoice (30) goes before the two of
  // orders (30 each) only when the limit can't hold all three; else it stays last, so a repeat finishes the rest.
  it.each([
    [950, ["inv-1", "inv-2"], ["inv-3"], false],
    [900, ["inv-2"], ["inv-3", "inv-1"], true],
  ])("bulk write order, counted %s", async (owed, applied, skipped, canRepeat) => {
    arrange([
      invoiceOf(1, 100),
      invoiceOf(2, 100, { orderId: "o2" }),
      invoiceOf(3, 100, { orderId: "o3" }),
    ]);
    counted(owed);
    // the order of invoice 2 or 3 is the first one written: the sync after that save stops the run
    jest.spyOn(service, "recomputeOrderFromInvoices").mockResolvedValue(undefined as any);
    const commission = (service as any).commissionEngine;
    commission.syncInvoiceCommissionSafe.mockImplementation(async (id: string) => {
      if (id !== "inv-1") throw new Error("deadlock");
    });
    expect((await caught(bulk(130))).getResponse()).toMatchObject({
      code: API_ERROR_CODES.PRICE_ADJUSTMENT_PARTIAL,
      applied,
      skipped,
      canRepeat,
    });
  });

  it("P4 bulk: the credit refusal lands on the SOURCE (its tx is last): PARTIAL names it, canRepeat is true (it rolled back), nothing skipped; a repeat under the limit writes it", async () => {
    arrange([invoiceOf(1, 50), invoiceOf(2, 50), invoiceOf(3, 50)]);
    // pre-flight 990 passes; inv-2 and inv-3 pass (970, 980); the source's tx: 995 + 10 = 1005 refuses.
    counted(960, 960, 970, 995);
    const err = await caught(bulk(60));
    expect(err).toBeInstanceOf(ConflictException);
    const body = err.getResponse();
    expect(body.code).toBe(API_ERROR_CODES.PRICE_ADJUSTMENT_PARTIAL);
    expect(body.applied).toEqual(["inv-2", "inv-3"]);
    expect(body.refused).toMatchObject({
      invoiceId: "inv-1",
      invoiceNumber: "INV-1",
      code: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED,
    });
    expect(body.skipped).toEqual([]);
    expect(body.canRepeat).toBe(true);
    expect(totalWritten("inv-1")).toBeUndefined();
    counted(960); // exposure is back under the limit: the repeat writes the source
    await bulk(60);
    expect(totalWritten("inv-1")).toBe(60);
  });
});
