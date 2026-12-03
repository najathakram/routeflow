/**
 * B1579 / R-1300 (review of #4900): `newInvoiceText` treated a SENT null as "no text", but a recurring template's
 * `notes`/`terms` columns are nullable and null there means "none of its own", not "cleared". The generator must send
 * them as absent so `InvoicesService.create` falls back to the business default, as it did before B1579.
 * Harness copied from recurring-invoices.issue-date-b325.spec.ts.
 */
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

import { Test } from "@nestjs/testing";
import { RecurringInvoicesService } from "./recurring-invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { InvoicesService } from "../invoices/invoices.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { NotificationsService } from "../notifications/notifications.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { EntitlementsService } from "../billing/entitlements.service";
import { newInvoiceText } from "../invoices/default-terms";

// A tier-3 customer; the product's tier-3 price (8.00) differs from what the template agreed (10.00).
const LIVE_PRODUCTS = [
  {
    id: "p-cola",
    unitsPerBox: null,
    isActive: true,
    pricePerUnit: "10.00",
    priceTier3: "8.00",
  },
];
const template = {
  id: "ri-1",
  customerId: "cust-tier3",
  customer: { id: "cust-tier3", pricingTier: 3 },
  frequency: "MONTHLY",
  dayOfMonth: 1,
  discount: 0,
  shippingFee: 0,
  notes: null,
  terms: null,
  autoSend: false,
  nextRunAt: new Date("2026-07-01"),
  items: [
    {
      description: "Cola",
      productId: "p-cola",
      qty: 2,
      unitPrice: "10.00",
      discount: 0,
      taxRate: 0,
      unitLabel: null,
    },
    {
      description: "Delivery fee",
      productId: null,
      qty: 1,
      unitPrice: "5.00",
      discount: 0,
      taxRate: 0,
      unitLabel: null,
    },
  ],
};

describe("B1579 / R-1300: a template with no note or terms of its own still gets the business default", () => {
  let service: RecurringInvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;
  let invoices: { create: jest.Mock };

  beforeEach(async () => {
    prisma = createMockPrisma();
    invoices = { create: jest.fn().mockResolvedValue({ id: "inv-1" }) };
    const mod = await Test.createTestingModule({
      providers: [
        RecurringInvoicesService,
        { provide: EntitlementsService, useValue: {} },
        { provide: PrismaService, useValue: prisma },
        { provide: TenantContextService, useValue: {} },
        { provide: InvoicesService, useValue: invoices },
        {
          provide: SellingRestrictionsService,
          useValue: {
            assertLinesSellable: jest.fn().mockResolvedValue(undefined),
            checkLinesSellable: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }),
          },
        },
        { provide: NotificationsService, useValue: { sendToUser: jest.fn().mockResolvedValue(1) } },
      ],
    }).compile();
    service = mod.get(RecurringInvoicesService);
    prisma.invoice.update.mockResolvedValue({ id: "inv-1" });
    prisma.recurringInvoice.update.mockResolvedValue({ id: "ri-1" });
    prisma.recurringInvoice.updateMany.mockResolvedValue({ count: 1 });
    prisma.product.findMany.mockResolvedValue(LIVE_PRODUCTS);
  });

  it("null template terms and notes reach create() as absent, so create() applies the business default", async () => {
    await (service as any).generateInvoiceFromTemplate(template);
    const dto = invoices.create.mock.calls[0][0];
    expect(dto.terms).toBeUndefined();
    expect(dto.notes).toBeUndefined();
    // create()'s own rule (B1579): absent means the default; a sent null or blank means "none".
    expect(newInvoiceText(dto.terms, "Net 30")).toBe("Net 30");
    expect(newInvoiceText(dto.notes, "Thank you for your business")).toBe(
      "Thank you for your business",
    );
  });

  it("a template's own terms and note are sent as written", async () => {
    await (service as any).generateInvoiceFromTemplate({
      ...template,
      terms: "Net 15",
      notes: "Standing order",
    });
    const dto = invoices.create.mock.calls[0][0];
    expect(dto.terms).toBe("Net 15");
    expect(dto.notes).toBe("Standing order");
  });
});
