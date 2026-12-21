import { Prisma } from "@prisma/client";
import { BookkeepingService } from "./bookkeeping.service";

jest.mock("@anthropic-ai/sdk", () => ({ __esModule: true, default: jest.fn() }));
jest.mock("../invoices/invoice-pdf.service", () => ({ InvoicePdfService: jest.fn() }));
jest.mock("../vendor-bills/vendor-bills.service", () => ({ VendorBillsService: jest.fn() }));
jest.mock("../common/tenant-time-zone", () => ({
  ...jest.requireActual("../common/tenant-time-zone"),
  tenantTimeZone: jest.fn().mockResolvedValue("UTC"),
}));

/**
 * W-2476: the Backorder report is wired through the tenant-scoped client. The raw client (which would see every
 * tenant) is given a second business's backordered line; the report must never show it.
 */
const line = (id: string, name: string) => ({
  id,
  productId: null,
  name,
  product: null,
  qty: new Prisma.Decimal(1),
  unitLabel: null,
  backorderedPieces: new Prisma.Decimal(3),
});
const orderRow = (id: string, customer: string, item: ReturnType<typeof line>) => ({
  id,
  orderNumber: `ORD-${id}`,
  status: "PENDING",
  orderDate: new Date("2026-06-10T00:00:00.000Z"),
  createdAt: new Date("2026-06-10T00:00:00.000Z"),
  customerId: `c-${id}`,
  customer: { id: `c-${id}`, businessName: customer },
  lineItems: [item],
});

describe("BookkeepingService.getBackorderReport (W-2476)", () => {
  let service: BookkeepingService;
  let scopedFindMany: jest.Mock;
  let rawFindMany: jest.Mock;
  let forTenant: jest.Mock;

  beforeEach(() => {
    scopedFindMany = jest
      .fn()
      .mockResolvedValue([orderRow("a1", "Acme A", line("ia", "Acme A tray"))]);
    // the raw client sees BOTH tenants: a scoping bug would surface the other business's line
    rawFindMany = jest
      .fn()
      .mockResolvedValue([
        orderRow("a1", "Acme A", line("ia", "Acme A tray")),
        orderRow("b1", "Acme B", line("ib", "Acme B tray")),
      ]);
    forTenant = jest.fn().mockReturnValue({ order: { findMany: scopedFindMany } });
    const prisma = { forTenant, order: { findMany: rawFindMany } };
    service = Object.create(BookkeepingService.prototype);
    (service as any).prisma = prisma;
  });

  it("reads through the tenant-scoped client and never shows another tenant's backordered line", async () => {
    const r = await service.getBackorderReport({});
    expect(forTenant).toHaveBeenCalled();
    expect(scopedFindMany).toHaveBeenCalledTimes(1);
    expect(rawFindMany).not.toHaveBeenCalled();
    expect(r.rows.map((x) => x.productName)).toEqual(["Acme A tray"]);
    expect(JSON.stringify(r)).not.toContain("Acme B");
  });

  it("turns from/to into the report period's calendar-day window (UTC tenant)", async () => {
    await service.getBackorderReport({ from: "2026-06-01", to: "2026-06-30", status: "all" });
    const where = scopedFindMany.mock.calls[0][0].where;
    expect(where.OR[0]).toEqual({
      orderDate: {
        gte: new Date("2026-06-01T00:00:00.000Z"),
        lte: new Date("2026-06-30T23:59:59.999Z"),
      },
    });
    // createdAt is a real instant: the tenant's day window, half-open (UTC tenant here)
    expect(where.OR[1]).toEqual({
      orderDate: null,
      createdAt: {
        gte: new Date("2026-06-01T00:00:00.000Z"),
        lt: new Date("2026-07-01T00:00:00.000Z"),
      },
    });
    expect(where.status.in).toContain("DELIVERED");
  });
});
