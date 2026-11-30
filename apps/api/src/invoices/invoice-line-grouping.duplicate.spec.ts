/**
 * W-1485 / SA-1308 PR-1 (T7, R2): a duplicate is a NEW invoice, so it is frozen with the business setting as it stands
 * today, never with its source's mode. Each line still carries the heading its source line was created under (the label is a
 * fact of the line, like the price), so a copy of a legacy line stays unlabelled even when the setting is now on.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: class InvoicePdfService {} }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../common/msrp", () => ({ loadMsrpMap: jest.fn().mockResolvedValue(new Map()) }));

import { Test } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { InvoicesService } from "./invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { createMockPrisma } from "../testing/prisma-mock";

const autoMock = () =>
  new Proxy({} as Record<string | symbol, jest.Mock>, {
    get: (t, k) =>
      k === "then" || typeof k === "symbol"
        ? undefined
        : (t[k] ??= jest.fn().mockResolvedValue(undefined)),
  });

const line = (over: Record<string, unknown> = {}) => ({
  id: "li-1",
  description: "Widget",
  productId: "p1",
  qty: 10,
  unitPrice: 5,
  discount: 0,
  taxRate: 0,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  subtotal: 50,
  promoFreeUnits: null,
  msrp: null,
  trackedCategoryId: null,
  trackedSubcategoryId: null,
  categoryTaxAmount: 0,
  productCategoryLabel: "Beverages",
  ...over,
});
const source = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  orderId: null,
  customerId: "cust-1",
  invoiceNumber: "INV-0001",
  status: InvoiceStatus.SENT,
  subtotal: 50,
  taxAmount: 0,
  discount: 0,
  shippingFee: 0,
  total: 50,
  notes: null,
  terms: null,
  paymentTermsLabel: null,
  referenceNumber: null,
  subject: null,
  lineGrouping: null,
  items: [line()],
  ...over,
});

describe("InvoicesService.duplicate follows the CURRENT line-grouping setting", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let setting: string | null;
  const created = () => prisma.invoice.create.mock.calls[0][0].data;

  beforeEach(async () => {
    setting = null;
    prisma = createMockPrisma();
    const module = await Test.createTestingModule({ providers: [InvoicesService] })
      .useMocker((token) => {
        if (token === PrismaService) return prisma;
        if (token === EntitlementsService) return { hasFlag: jest.fn().mockResolvedValue(false) };
        if (token === RegulatedLedgerService) return { writeSaleEntries: jest.fn() };
        if (token === SystemConfigService) {
          return {
            get: jest.fn(async (key: string) =>
              key === "invoice.showCategorySections" ? setting : null,
            ),
          };
        }
        return autoMock();
      })
      .compile();
    service = module.get(InvoicesService);
    prisma.customer.findFirst.mockResolvedValue({ isTaxExempt: false });
    prisma.invoice.create.mockResolvedValue({ id: "inv-2", items: [], customer: {}, payments: [] });
  });

  it("setting on + an ungrouped source -> the copy is frozen as category", async () => {
    setting = "true";
    prisma.invoice.findUnique.mockResolvedValue(source({ lineGrouping: null }));
    await service.duplicate("inv-1");
    expect(created().lineGrouping).toBe("category");
  });

  it("setting off + a grouped source -> the copy is not grouped (null), never the source's mode", async () => {
    setting = null;
    prisma.invoice.findUnique.mockResolvedValue(source({ lineGrouping: "category" }));
    await service.duplicate("inv-1");
    expect(created().lineGrouping).toBeNull();
  });

  it("a setting that is anything but the exact string true is off", async () => {
    setting = "TRUE";
    prisma.invoice.findUnique.mockResolvedValue(source({ lineGrouping: "category" }));
    await service.duplicate("inv-1");
    expect(created().lineGrouping).toBeNull();
  });

  it("each copied line keeps the heading its source line was created under (null stays null)", async () => {
    setting = "true";
    prisma.invoice.findUnique.mockResolvedValue(
      source({
        items: [
          line({ id: "li-1", productCategoryLabel: "Beverages" }),
          line({ id: "li-2", productCategoryLabel: null }), // a legacy line
        ],
      }),
    );
    await service.duplicate("inv-1");
    expect(created().items.create.map((i: any) => i.productCategoryLabel)).toEqual([
      "Beverages",
      null,
    ]);
  });
});
