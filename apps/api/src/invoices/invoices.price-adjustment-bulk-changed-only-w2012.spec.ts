/**
 * W-2012: a bulk (ALL_CUSTOMER_SINCE) price change copies only the lines staff CHANGED. An untouched
 * product on the source invoice keeps its own price on every other invoice; the source is priced by
 * line id; two prices for one product, or nothing changed, refuse before any write.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: class InvoicePdfService {} }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../common/msrp", () => ({ loadMsrpMap: jest.fn().mockResolvedValue(new Map()) }));

import { BadRequestException, Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { InvoicesService } from "./invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { createMockPrisma } from "../testing/prisma-mock";

const autoMock = () =>
  new Proxy({} as Record<string | symbol, jest.Mock>, {
    get: (t, k) =>
      k === "then" || typeof k === "symbol"
        ? undefined
        : (t[k] ??= jest.fn().mockResolvedValue(undefined)),
  });

const line = (id: string, productId: string | null, unitPrice: number, qty = 10) => ({
  id,
  invoiceId: "inv-1",
  productId,
  description: `Product ${productId}`,
  trackedCategoryId: null,
  trackedSubcategoryId: null,
  unitPrice,
  discount: 0,
  subtotal: unitPrice * qty,
  qty,
  taxRate: 0,
  categoryTaxAmount: 0,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitLabel: null,
  promoFreeUnits: null,
  orderItemId: null,
});
const invoiceOf = (n: number, items: any[]) => ({
  id: `inv-${n}`,
  invoiceNumber: `INV-${n}`,
  customerId: "cust-1",
  orderId: null,
  status: InvoiceStatus.SENT,
  discount: 0,
  shippingFee: 0,
  subtotal: items.reduce((s, l) => s + l.subtotal, 0),
  taxAmount: 0,
  total: items.reduce((s, l) => s + l.subtotal, 0),
  internalNotes: null,
  dueDate: null,
  payments: [],
  items: items.map((l) => ({ ...l, invoiceId: `inv-${n}` })),
});

describe("bulk re-price copies only changed lines (W-2012)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  const arrange = (invoices: any[]) => {
    const byId = Object.fromEntries(invoices.map((i) => [i.id, i]));
    const stored: Record<string, any[]> = Object.fromEntries(
      invoices.map((i) => [i.id, i.items.map((l: any) => ({ ...l }))]),
    );
    prisma.invoice.findUnique.mockImplementation(async ({ where }: any) => byId[where.id] ?? null);
    prisma.invoice.findMany.mockResolvedValue(invoices);
    prisma.customer.findFirst.mockResolvedValue({ isTaxExempt: false });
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
    return stored;
  };
  const run = (items: Array<{ itemId: string; newUnitPrice: number }>) =>
    service.applyPriceAdjustment("inv-1", {
      items,
      scope: "ALL_CUSTOMER_SINCE",
      sinceDate: "2026-01-01",
    });
  const priceOf = (stored: Record<string, any[]>, inv: string, id: string) =>
    Number(stored[inv].find((l) => l.id === id).unitPrice);
  const noWrites = () => {
    expect(prisma.invoiceItem.update).not.toHaveBeenCalled();
    expect(prisma.invoice.update).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    prisma = createMockPrisma();
    const module = await Test.createTestingModule({ providers: [InvoicesService] })
      .useMocker((token) => {
        if (token === PrismaService) return prisma;
        if (token === EntitlementsService) return { hasFlag: jest.fn().mockResolvedValue(false) };
        return autoMock();
      })
      .compile();
    service = module.get(InvoicesService);
    jest.spyOn(Logger.prototype, "warn").mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it("A 10 to 9; B untouched at 20 on the source stays 15.00 elsewhere", async () => {
    const stored = arrange([
      invoiceOf(1, [line("a1", "pa", 10), line("b1", "pb", 20)]),
      invoiceOf(2, [line("a2", "pa", 10), line("b2", "pb", 15)]),
    ]);
    // the panel sends the whole screen; B is sent at its stored price
    await run([
      { itemId: "a1", newUnitPrice: 9 },
      { itemId: "b1", newUnitPrice: 20 },
    ]);
    expect(priceOf(stored, "inv-1", "a1")).toBe(9);
    expect(priceOf(stored, "inv-2", "a2")).toBe(9);
    expect(priceOf(stored, "inv-2", "b2")).toBe(15);
    expect(priceOf(stored, "inv-1", "b1")).toBe(20);
  });

  it("two lines of one product on the source, one changed: the other keeps its price", async () => {
    const stored = arrange([invoiceOf(1, [line("a1", "pa", 10), line("a1b", "pa", 12)])]);
    await run([{ itemId: "a1", newUnitPrice: 9 }]);
    expect(priceOf(stored, "inv-1", "a1")).toBe(9);
    expect(priceOf(stored, "inv-1", "a1b")).toBe(12);
  });

  it("two different new prices for one product: 400 naming it, no write", async () => {
    arrange([invoiceOf(1, [line("a1", "pa", 10), line("a1b", "pa", 12)])]);
    const err: any = await run([
      { itemId: "a1", newUnitPrice: 9 },
      { itemId: "a1b", newUnitPrice: 8 },
    ]).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toContain("Product pa");
    noWrites();
  });

  it("nothing changed (whole cents): 400 in plain words, no write", async () => {
    arrange([invoiceOf(1, [line("a1", "pa", 10.001)])]);
    const err: any = await run([{ itemId: "a1", newUnitPrice: 10 }]).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toContain("Change a price first");
    noWrites();
  });

  it("the source invoice commits LAST, so an earlier stop leaves its price still changed", async () => {
    arrange([
      invoiceOf(1, [line("a1", "pa", 10)]),
      invoiceOf(2, [line("a2", "pa", 10)]),
      invoiceOf(3, [line("a3", "pa", 10)]),
    ]);
    await run([{ itemId: "a1", newUnitPrice: 9 }]);
    const order = prisma.invoice.update.mock.calls.map((c: any) => c[0].where.id);
    expect(order).toEqual(["inv-2", "inv-3", "inv-1"]);
  });

  it("an invoice already at the new price is a no-op: no second audit line", async () => {
    const inv2 = invoiceOf(2, [line("a2", "pa", 9)]);
    arrange([invoiceOf(1, [line("a1", "pa", 10)]), inv2]);
    await run([{ itemId: "a1", newUnitPrice: 9 }]);
    const touched = prisma.invoice.update.mock.calls.map((c: any) => c[0].where.id);
    expect(touched).toEqual(["inv-1"]); // inv-2 holds 9 already: nothing written for it
  });

  it("N1: no invoice in scope: 400 and nothing written", async () => {
    arrange([invoiceOf(1, [line("a1", "pa", 10)])]);
    prisma.invoice.findMany.mockResolvedValue([]);
    const err: any = await run([{ itemId: "a1", newUnitPrice: 9 }]).catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.message).toBe("No invoices match from 2026-01-01. Nothing was changed.");
    noWrites();
  });

  it("N1: the date leaves this invoice out but another matches: it is written and the result says so", async () => {
    const inv2 = invoiceOf(2, [line("a2", "pa", 10)]);
    arrange([invoiceOf(1, [line("a1", "pa", 10)]), inv2]);
    prisma.invoice.findMany.mockResolvedValue([inv2]);
    const res: any = await run([{ itemId: "a1", newUnitPrice: 9 }]);
    expect(prisma.invoice.update.mock.calls.map((c: any) => c[0].where.id)).toEqual(["inv-2"]);
    expect(res.bulkSourceNotChanged).toBe(true);
  });
});
