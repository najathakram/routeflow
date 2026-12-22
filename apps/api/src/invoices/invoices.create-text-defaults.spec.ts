/**
 * B1579 N1/N2 (Lens ruling 2026-12-02): on a NEW invoice the business default note / terms applies only when the key is
 * ABSENT. An explicit blank means "no note" / "no terms" and is stored as null, never as "" and never as the default.
 * Harnesses from invoice-line-grouping.create.spec.ts (the create path and the sale's createInvoiceFromOrder path).
 */
jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));

import { Test } from "@nestjs/testing";
import { InvoicesService } from "./invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { SplitInvoiceFakeDb, fakeOrderLine } from "./testing/split-invoice-fake-db";
import { buildSplitInvoicesService } from "./testing/split-invoice-service";

const DEFAULTS = { invoiceNotes: "Thanks for your business", invoiceTerms: "Payment due in full" };

describe("B1579 N1: InvoicesService.create, the business default note and terms", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const autoMock = () =>
      new Proxy({} as Record<string | symbol, jest.Mock>, {
        get: (t, k) =>
          k === "then" || typeof k === "symbol"
            ? undefined
            : (t[k] ??= jest.fn().mockResolvedValue(undefined)),
      });
    const can = jest.fn().mockResolvedValue(false);
    const module = await Test.createTestingModule({ providers: [InvoicesService] })
      .useMocker((token) => {
        if (token === PrismaService) return prisma;
        if (token === EntitlementsService) return { hasFlag: can };
        if (token === EntitlementAuthority) return { can };
        return autoMock();
      })
      .compile();
    service = module.get(InvoicesService);
    prisma.customer.findUnique.mockResolvedValue({
      id: "cust-1",
      isTaxExempt: false,
      deletedAt: null,
    });
    prisma.product.findMany.mockResolvedValue([]);
    prisma.trackedCategory.findMany.mockResolvedValue([]);
    prisma.tenantConfig.findUnique.mockResolvedValue(DEFAULTS);
    prisma.invoice.create.mockResolvedValue({ id: "inv-1", items: [], customer: {}, payments: [] });
  });

  const stored = async (text: Record<string, unknown>) => {
    await service.create({
      customerId: "cust-1",
      items: [{ description: "Delivery fee", qty: 1, unitPrice: 5 }],
      ...text,
    } as never);
    const data = prisma.invoice.create.mock.calls[0][0].data;
    return { notes: data.notes, terms: data.terms };
  };

  it('create with notes "" and terms "" stores null, not the business default', async () => {
    expect(await stored({ notes: "", terms: "" })).toEqual({ notes: null, terms: null });
  });

  it("a whitespace-only note or terms is a blank too: null", async () => {
    expect(await stored({ notes: "  ", terms: " \n " })).toEqual({ notes: null, terms: null });
  });

  it("R-1300: create with notes and terms null stores the business default (null is not a clear)", async () => {
    expect(await stored({ notes: null, terms: null })).toEqual({
      notes: DEFAULTS.invoiceNotes,
      terms: DEFAULTS.invoiceTerms,
    });
  });

  it("create with the keys absent stores the business default (kept)", async () => {
    expect(await stored({})).toEqual({
      notes: DEFAULTS.invoiceNotes,
      terms: DEFAULTS.invoiceTerms,
    });
  });

  it("create with text stores the text (kept)", async () => {
    expect(await stored({ notes: "Leave at the back", terms: "Net 7" })).toEqual({
      notes: "Leave at the back",
      terms: "Net 7",
    });
  });
});

describe("B1579 N2: the sale's invoice (createInvoiceFromOrder), the business default terms", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let db: SplitInvoiceFakeDb;
  let defaults: jest.SpyInstance;

  beforeEach(async () => {
    prisma = createMockPrisma();
    db = new SplitInvoiceFakeDb();
    db.install(prisma);
    service = await buildSplitInvoicesService(InvoicesService, prisma, {
      writeSaleEntries: jest.fn(),
      reverseInvoiceEntries: jest.fn(),
      settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
    });
    // the harness stubs the tenant defaults to null (split-invoice-service.ts): give them the business defaults
    defaults = jest.spyOn(
      service as never,
      "resolveTenantInvoiceDefaults",
    ) as unknown as jest.SpyInstance;
    defaults.mockResolvedValue({
      notes: DEFAULTS.invoiceNotes,
      terms: DEFAULTS.invoiceTerms,
      timezone: null,
    });
    db.addOrder(
      {
        id: "ord-1",
        customerId: "cust-1",
        orderNumber: "ORD-1",
        subtotal: 10,
        tax: 0,
        shippingFee: 0,
        total: 10,
      },
      [
        fakeOrderLine({
          id: "oi-1",
          productId: "p-cola",
          qty: 2,
          boxes: null,
          pieces: null,
          unitsPerBox: null,
          unitPrice: 5,
          subtotal: 10,
          product: {
            name: "Cola",
            unitsPerBox: 0,
            trackedCategoryId: null,
            trackedSubcategoryId: null,
            category: "Beverages",
          },
        }),
      ],
    );
  });

  it('a sale sending terms "" stores null, not the business default', async () => {
    await service.createInvoiceFromOrder("ord-1", undefined, { terms: "" });
    expect(db.invoices[0].terms).toBeNull();
  });

  it("R-1300: a sale sending terms null keeps the business default terms (null is not a clear)", async () => {
    await service.createInvoiceFromOrder("ord-1", undefined, { terms: null as never });
    expect(db.invoices[0].terms).toBe(DEFAULTS.invoiceTerms);
  });

  it("a sale with the key absent keeps the business default terms (kept)", async () => {
    await service.createInvoiceFromOrder("ord-1", undefined, {});
    expect(db.invoices[0].terms).toBe(DEFAULTS.invoiceTerms);
  });

  it("key absent and no default: the note is Order #N (kept)", async () => {
    defaults.mockResolvedValue({ notes: null, terms: null, timezone: null });
    await service.createInvoiceFromOrder("ord-1");
    expect(db.invoices[0].notes).toBe("Order #ORD-1");
  });

  // W-2540 PR-E1a: the sale's Reference / PO and Subject land on the invoice (the invoice create path stores them the same way).
  it("a sale with a reference and subject stores both on the invoice", async () => {
    await service.createInvoiceFromOrder("ord-1", undefined, {
      referenceNumber: "PO-1234",
      subject: "Spring restock",
    });
    expect(db.invoices[0].referenceNumber).toBe("PO-1234");
    expect(db.invoices[0].subject).toBe("Spring restock");
  });

  it("a sale with blank or absent reference and subject stores neither (as today)", async () => {
    await service.createInvoiceFromOrder("ord-1", undefined, {
      referenceNumber: "  ",
      subject: "",
    });
    expect(db.invoices[0].referenceNumber ?? null).toBeNull();
    expect(db.invoices[0].subject ?? null).toBeNull();
  });
});
