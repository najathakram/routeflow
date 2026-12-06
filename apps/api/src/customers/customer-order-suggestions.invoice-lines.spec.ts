/**
 * Lead 7328399827 (n3, owner ruling 12-01): "Usually buys" counts lines on PLAIN invoices (no order behind them) as well
 * as order lines. A line billed from an order is never counted twice: only invoices with no `orderId` are read.
 * "Order again" stays orders only (the ruling names last price and usually buys).
 */
import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { createMockPrisma } from "../testing/prisma-mock";
import {
  CustomerOrderSuggestionsService,
  USUALLY_BUYS_CANDIDATES,
  USUALLY_BUYS_DAYS,
} from "./customer-order-suggestions.service";

const NOW = new Date("2026-10-04T12:00:00Z");
const count = (productId: string, n: number) => ({ productId, _count: { _all: n } });
const product = (id: string) => ({
  id,
  name: `Product ${id}`,
  variantName: null,
  parentProductId: null,
  parent: null,
  unit: "each",
  unitsPerBox: null,
  pricePerUnit: 5,
  priceTier2: 5,
  priceTier3: 5,
  priceTier4: 5,
  priceTier5: 5,
  averageCost: null,
  category: null,
  trackedCategoryId: null,
  isActive: true,
});

describe("usually buys counts plain-invoice lines (n3 owner ruling)", () => {
  let service: CustomerOrderSuggestionsService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    jest.useFakeTimers().setSystemTime(NOW);
    prisma = createMockPrisma();
    prisma.customer.findFirst.mockResolvedValue({ id: "c1" });
    prisma.orderItem.groupBy.mockResolvedValue([]);
    prisma.invoiceItem.groupBy.mockResolvedValue([]);
    prisma.order.findMany.mockResolvedValue([]);
    prisma.product.findMany.mockImplementation(async (a: any) =>
      (a.where.id.in as string[]).map(product),
    );
    const mod = await Test.createTestingModule({
      providers: [
        CustomerOrderSuggestionsService,
        { provide: PrismaService, useValue: prisma },
        {
          provide: SellingRestrictionsService,
          useValue: { evaluate: jest.fn().mockResolvedValue({ outcome: "ALLOW", reasons: [] }) },
        },
      ],
    }).compile();
    service = mod.get(CustomerOrderSuggestionsService);
  });

  afterEach(() => jest.useRealTimers());

  it("reads plain-invoice lines in the database, bounded, scoped through the invoice's tenant and customer", async () => {
    await service.getSuggestions("c1");
    const args = prisma.invoiceItem.groupBy.mock.calls[0][0];
    const since = new Date(NOW.getTime() - USUALLY_BUYS_DAYS * 86_400_000);
    expect(args.by).toEqual(["productId"]);
    expect(args.take).toBe(USUALLY_BUYS_CANDIDATES);
    expect(args.orderBy).toEqual([{ _count: { productId: "desc" } }, { productId: "asc" }]);
    expect(args.where.productId).toEqual({ not: null });
    expect(args.where.product).toEqual({ tenantId: "test-tenant", isActive: true });
    // counted once: only an invoice with no order behind it; an issued one, in the window by its business date
    expect(args.where.invoice).toEqual({
      tenantId: "test-tenant",
      customerId: "c1",
      orderId: null,
      // the same real-sale set the price readers use: no DRAFT, VOID or WRITTEN_OFF invoice counts
      status: { notIn: ["DRAFT", "VOID", "WRITTEN_OFF"] },
      issueDate: { gte: since },
    });
    expect(prisma.invoiceItem.findMany).not.toHaveBeenCalled();
  });

  it("an order line and a plain-invoice line of the same product add up; the ranking is over both", async () => {
    prisma.orderItem.groupBy.mockResolvedValue([count("p1", 3), count("p2", 2)]);
    prisma.invoiceItem.groupBy.mockResolvedValue([count("p2", 4), count("p3", 1)]);
    const out = await service.getSuggestions("c1");
    expect(out.usuallyBuys).toEqual([
      { productId: "p2", orderLineCount: 6 },
      { productId: "p1", orderLineCount: 3 },
      { productId: "p3", orderLineCount: 1 },
    ]);
  });

  it("a product bought only on plain invoices is offered", async () => {
    prisma.invoiceItem.groupBy.mockResolvedValue([count("p9", 2)]);
    const out = await service.getSuggestions("c1");
    expect(out.usuallyBuys).toEqual([{ productId: "p9", orderLineCount: 2 }]);
    expect(Object.keys(out.products)).toEqual(["p9"]);
  });

  it("ties keep the database's productId order", async () => {
    prisma.orderItem.groupBy.mockResolvedValue([count("pb", 2)]);
    prisma.invoiceItem.groupBy.mockResolvedValue([count("pa", 2)]);
    const out = await service.getSuggestions("c1");
    expect(out.usuallyBuys.map((u) => u.productId)).toEqual(["pa", "pb"]);
  });

  it("Order again stays orders only: no invoice is offered as an order to repeat", async () => {
    prisma.invoiceItem.groupBy.mockResolvedValue([count("p9", 2)]);
    const out = await service.getSuggestions("c1");
    expect(out.recentOrders).toEqual([]);
    expect(prisma.invoice.findMany).not.toHaveBeenCalled();
  });
});
