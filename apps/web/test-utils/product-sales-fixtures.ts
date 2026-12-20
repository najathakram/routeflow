import type {
  ProductInsightSaleLine,
  ProductInsightsResponse,
  ProductInsightsTotals,
  ProductSalesPage,
} from "@routeflow/types";

/** W-1498: builders for the product Sales card tests (acme placeholders only). */
export function saleLine(over: Partial<ProductInsightSaleLine> = {}): ProductInsightSaleLine {
  return {
    lineId: "l1",
    date: "2026-11-05",
    invoiceId: "inv-1",
    invoiceNumber: "INV-1",
    orderId: null,
    orderNumber: null,
    customerId: "c1",
    customerName: "Acme Foods",
    qty: 10,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    unitPrice: 2.5,
    lineTotal: 25,
    originalPrice: null,
    overridden: false,
    writtenOff: false,
    unitLabel: null,
    perPiece: 2.5,
    discount: 0,
    creditedAmount: 0,
    returnedQty: 0,
    ...over,
  } as ProductInsightSaleLine;
}

export function insightsOf(
  totals: Partial<ProductInsightsTotals> = {},
  window = { from: "2025-12-01", to: "2026-11-29" },
  avgPerPiece: number | null = 2.5,
): { data: ProductInsightsResponse; isLoading: false; isError: false; refetch: jest.Mock } {
  return {
    data: {
      window: { ...window, grain: "month", timezone: "UTC" },
      totals: {
        invoicedQtyPieces: 10,
        returnedQtyPieces: 0,
        netQtyPieces: 10,
        lineNet: 25,
        discountGiven: 0,
        buyers: 1,
        firstSaleAt: "2026-01-05",
        lastSaleAt: "2026-11-05",
        ...totals,
      },
      price: { avgPerPiece },
    } as unknown as ProductInsightsResponse,
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  };
}

export function linesOf(
  lines: ProductInsightSaleLine[],
  extra: { hasNextPage?: boolean; fetchNextPage?: jest.Mock } = {},
) {
  const page: ProductSalesPage = {
    productId: "p1",
    window: { from: "2025-12-01", to: "2026-11-29", grain: "month", timezone: "UTC" },
    lines,
    nextCursor: extra.hasNextPage ? "cur" : null,
  } as ProductSalesPage;
  return {
    data: { pages: [page], pageParams: [undefined] },
    isLoading: false,
    isError: false,
    hasNextPage: !!extra.hasNextPage,
    isFetchingNextPage: false,
    fetchNextPage: extra.fetchNextPage ?? jest.fn(),
    refetch: jest.fn(),
  };
}
