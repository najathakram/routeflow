/**
 * W-1485 / SA-1308 PR-1 (SA-1350 a): the category label is stamped through the REAL create paths. Each order carries one
 * plain line (product category "Beverages") and one SEPARATE_SECTION line (tracked category "Tobacco"); the created
 * invoice items must read ["Beverages", "Tobacco"]. Also pins the tenant scope of the seed read on the fire-and-forget path.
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

const TOBACCO = {
  id: "cat-tob",
  name: "Tobacco",
  invoiceTreatment: "SEPARATE_SECTION",
  taxType: "PERCENT_OF_SALE",
  rate: 0.1,
  priceIncludesTax: false,
};

describe("createInvoiceFromOrder stamps the label on every created line", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let db: SplitInvoiceFakeDb;

  beforeEach(async () => {
    prisma = createMockPrisma();
    db = new SplitInvoiceFakeDb();
    db.install(prisma);
    service = await buildSplitInvoicesService(InvoicesService, prisma, {
      writeSaleEntries: jest.fn(),
      reverseInvoiceEntries: jest.fn(),
      settleRegulatedLedger: jest.fn().mockResolvedValue({ written: 0, amendedPeriod: null }),
    });
    db.addOrder(
      {
        id: "ord-1",
        customerId: "cust-1",
        orderNumber: "ORD-1",
        subtotal: 20,
        tax: 0,
        shippingFee: 0,
        total: 20,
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
        fakeOrderLine({
          id: "oi-2",
          productId: "p-leaf",
          qty: 2,
          boxes: null,
          pieces: null,
          unitsPerBox: null,
          unitPrice: 5,
          subtotal: 10,
          trackedCategoryId: "cat-tob",
          trackedCategory: TOBACCO,
          product: {
            name: "Leaf",
            unitsPerBox: 0,
            trackedCategoryId: "cat-tob",
            trackedSubcategoryId: null,
            category: "Snacks",
          },
        }),
      ],
    );
    db.trackedCategories = [TOBACCO];
  });

  const createdLabels = () =>
    [...db.invoiceItems]
      .sort((a, b) => String(a.orderItemId).localeCompare(String(b.orderItemId)))
      .map((i) => i.productCategoryLabel);

  it("(i) a plain line is headed by its product category, a SEPARATE_SECTION line by its tracked category", async () => {
    await service.createInvoiceFromOrder("ord-1");
    expect(createdLabels()).toEqual(["Beverages", "Tobacco"]);
  });

  it("the fire-and-forget path reads the seed with where { tenantId, key } (no request tenant to scope it)", async () => {
    await service.createInvoiceFromOrderWithTenant("ord-1", "test-tenant");
    const seedReads = (prisma.systemConfig.findFirst as jest.Mock).mock.calls.filter(
      ([a]) => a?.where?.key === "invoice.showCategorySections",
    );
    expect(seedReads).toHaveLength(1);
    expect(seedReads[0][0].where).toEqual({
      tenantId: "test-tenant",
      key: "invoice.showCategorySections",
    });
    expect(createdLabels()).toEqual(["Beverages", "Tobacco"]);
  });

  it("a create with no tenant at all is refused with the coded error, before any seed read or invoice", async () => {
    (prisma.getTenantId as jest.Mock).mockReturnValue(null);
    await expect(service.createInvoiceFromOrderWithTenant("ord-1", null)).rejects.toMatchObject({
      response: { code: "SYSTEM_CONFIG_TENANT_REQUIRED" },
    });
    const seedReads = (prisma.systemConfig.findFirst as jest.Mock).mock.calls.filter(
      ([a]) => a?.where?.key === "invoice.showCategorySections",
    );
    expect(seedReads).toHaveLength(0);
    expect(db.invoiceItems).toHaveLength(0);
  });
});

describe("(ii) InvoicesService.create stamps the label on every created line", () => {
  it("writes productCategoryLabel on each items.create row", async () => {
    const prisma = createMockPrisma();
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
    const service = module.get(InvoicesService);
    prisma.customer.findUnique.mockResolvedValue({
      id: "cust-1",
      isTaxExempt: false,
      deletedAt: null,
    });
    prisma.product.findMany.mockResolvedValue([
      {
        id: "p-cola",
        name: "Cola",
        unit: "Each",
        unitsPerBox: 0,
        trackedCategoryId: null,
        category: "Beverages",
      },
      {
        id: "p-leaf",
        name: "Leaf",
        unit: "Each",
        unitsPerBox: 0,
        trackedCategoryId: "cat-tob",
        category: "Snacks",
      },
    ]);
    prisma.trackedCategory.findMany.mockResolvedValue([TOBACCO]);
    prisma.invoice.create.mockResolvedValue({ id: "inv-1", items: [], customer: {}, payments: [] });

    await service.create({
      customerId: "cust-1",
      items: [
        { description: "Cola", productId: "p-cola", qty: 2, unitPrice: 5 },
        { description: "Leaf", productId: "p-leaf", qty: 2, unitPrice: 5 },
      ],
    } as never);

    const rows = prisma.invoice.create.mock.calls[0][0].data.items.create;
    expect(rows.map((r: any) => r.productCategoryLabel)).toEqual(["Beverages", "Tobacco"]);
  });
});
