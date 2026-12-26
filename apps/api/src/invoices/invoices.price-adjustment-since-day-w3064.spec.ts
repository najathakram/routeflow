/**
 * W-3064: "all invoices for this customer from <day>" starts at that day's midnight in the BUSINESS's zone. It started at
 * midnight UTC, 6 PM the evening before in Chicago, so an invoice made that evening was re-priced too.
 */
jest.mock("./invoice-pdf.service", () => ({ InvoicePdfService: class InvoicePdfService {} }));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../common/tenant-time-zone", () => ({
  ...jest.requireActual("../common/tenant-time-zone"),
  tenantTimeZone: jest.fn(),
}));
jest.mock("../common/msrp", () => ({ loadMsrpMap: jest.fn().mockResolvedValue(new Map()) }));

import { Logger } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { InvoiceStatus } from "@prisma/client";
import { InvoicesService } from "./invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { tenantTimeZone } from "../common/tenant-time-zone";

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

describe("bulk re-price from a day (W-3064)", () => {
  let service: InvoicesService;
  let prisma: ReturnType<typeof createMockPrisma>;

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
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** Re-prices from `sinceDate` over invoices made at these instants; returns the ones that changed. */
  async function repriced(zone: string | null, sinceDate: string, madeAt: string[]) {
    (tenantTimeZone as jest.Mock).mockResolvedValue(zone);
    const all = madeAt.map((at, i) => ({
      ...invoiceOf(i + 1, [line(`l${i + 1}`, "p", 10)]),
      createdAt: new Date(at),
    }));
    prisma.invoice.findUnique.mockImplementation(
      async ({ where }: any) => all.find((i) => i.id === where.id) ?? null,
    );
    prisma.invoice.findMany.mockImplementation(async ({ where }: any) =>
      where?.createdAt ? all.filter((i) => i.createdAt >= where.createdAt.gte) : [],
    );
    prisma.customer.findFirst.mockResolvedValue({ isTaxExempt: false });
    prisma.trackedCategory.findMany.mockResolvedValue([]);
    prisma.product.findMany.mockResolvedValue([]);
    prisma.invoice.update.mockResolvedValue({});
    prisma.invoiceItem.findMany.mockImplementation(
      async ({ where }: any) => all.find((i) => i.id === where.invoiceId)?.items ?? [],
    );
    prisma.invoiceItem.update.mockResolvedValue({});
    const last = all.length;
    await service.applyPriceAdjustment(`inv-${last}`, {
      items: [{ itemId: `l${last}`, newUnitPrice: 9 }],
      scope: "ALL_CUSTOMER_SINCE",
      sinceDate,
    });
    return prisma.invoiceItem.update.mock.calls.map(([a]: any) => a.where.id).sort();
  }

  // the last invoice is the one the panel is open on
  it.each<[string, string | null, string, string[], string[]]>([
    [
      "Chicago: 7 PM the evening before stays, midnight is in",
      "America/Chicago",
      "2026-12-24",
      [
        "2026-12-24T01:00:00Z",
        "2026-12-24T05:59:59Z",
        "2026-12-24T06:00:00Z",
        "2026-12-24T18:00:00Z",
      ],
      ["l3", "l4"],
    ],
    [
      "Chicago in summer time",
      "America/Chicago",
      "2026-07-04",
      ["2026-07-04T04:59:59Z", "2026-07-04T05:00:00Z", "2026-07-04T18:00:00Z"],
      ["l2", "l3"],
    ],
    [
      "Sydney: the morning of the day is in",
      "Australia/Sydney",
      "2026-12-24",
      ["2026-12-23T12:59:59Z", "2026-12-23T22:00:00Z", "2026-12-24T03:00:00Z"],
      ["l2", "l3"],
    ],
    [
      "no zone on file: the UTC day, as before",
      null,
      "2026-12-24",
      ["2026-12-23T23:59:59Z", "2026-12-24T00:00:00Z", "2026-12-24T03:00:00Z"],
      ["l2", "l3"],
    ],
    [
      "a month alone still means its first day",
      "America/Chicago",
      "2026-12",
      ["2026-12-01T05:00:00Z", "2026-12-01T06:00:00Z", "2026-12-24T03:00:00Z"],
      ["l2", "l3"],
    ],
  ])("%s", async (_name, zone, since, madeAt, expected) => {
    expect(await repriced(zone, since, madeAt)).toEqual(expected);
  });

  it("the note on the invoice carries the business's day, not the server's", async () => {
    jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
    jest.setSystemTime(new Date("2026-12-25T14:00:00Z"));
    await repriced("Australia/Sydney", "2026-12-24", ["2026-12-24T18:00:00Z"]);
    expect(JSON.stringify(prisma.invoice.update.mock.calls)).toContain(
      "[12/26/2026 — Price adjusted by operator]",
    );
  });
});
