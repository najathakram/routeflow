import type { ProductInsightSaleLine, ProductInsightsTotals } from "@routeflow/types";
import {
  periodFromPreset,
  productSaleLineMarginText,
  productSaleReturnedText,
  productSalesMarginText,
  productSalesWindowSummary,
  productSaleQtyLabel,
  productSalesSummaryLine,
  productSaleRowTarget,
} from "../lib/product-sales-logic";
import type { ProductSalesSummary } from "../lib/api/product-sales";

function summary(overrides: Partial<ProductSalesSummary> = {}): ProductSalesSummary {
  return {
    count: 3,
    buyers: 2,
    totalQty: 30,
    totalRevenue: 150,
    minPrice: 4.5,
    maxPrice: 6,
    avgPrice: 5,
    ...overrides,
  };
}

describe("productSalesSummaryLine", () => {
  it("renders buyers, qty, and the price range with avg", () => {
    expect(productSalesSummaryLine(summary())).toBe("2 buyers · 30 sold · $4.50–$6.00 avg $5.00");
  });

  it("uses the singular 'buyer' for exactly one buyer", () => {
    expect(productSalesSummaryLine(summary({ buyers: 1 }))).toBe(
      "1 buyer · 30 sold · $4.50–$6.00 avg $5.00",
    );
  });

  it("collapses the range to one price when every sale was at the same price", () => {
    expect(productSalesSummaryLine(summary({ minPrice: 5, maxPrice: 5, avgPrice: 5 }))).toBe(
      "2 buyers · 30 sold · $5.00 avg $5.00",
    );
  });

  it("drops the price segment when there is no price data (zero-sales)", () => {
    expect(
      productSalesSummaryLine(
        summary({ buyers: 0, totalQty: 0, minPrice: null, maxPrice: null, avgPrice: null }),
      ),
    ).toBe("0 buyers · 0 sold");
  });
});

describe("productSaleRowTarget", () => {
  it("targets the order when orderId is set", () => {
    expect(productSaleRowTarget({ orderId: "ord-1", invoiceId: "inv-1" })).toEqual({
      screen: "order",
      id: "ord-1",
    });
  });

  it("falls back to the invoice when orderId is null", () => {
    expect(productSaleRowTarget({ orderId: null, invoiceId: "inv-1" })).toEqual({
      screen: "invoice",
      id: "inv-1",
    });
  });
});

// #2253: the product's own selling unit ("box") is NOT the loose-piece noun. 18 base pieces at
// 12 per box = 1 box + 6 pieces, and must read "1 box + 6 pcs" (web parity), never "1 box + 6 box".
describe("productSaleQtyLabel (#2253)", () => {
  it("reads the remainder in pieces, never the product's selling unit", () => {
    expect(productSaleQtyLabel({ qty: 18, boxes: 1, pieces: 6 })).toBe("1 box + 6 pcs");
  });

  it("whole boxes only, and a non-boxed line reads its plain qty", () => {
    expect(productSaleQtyLabel({ qty: 24, boxes: 2, pieces: 0 })).toBe("2 boxes");
    expect(productSaleQtyLabel({ qty: 5, boxes: null, pieces: null })).toBe("5");
  });
});

function totals(o: Partial<ProductInsightsTotals> = {}): ProductInsightsTotals {
  return {
    invoicedQtyPieces: 10,
    returnedQtyPieces: 3,
    netQtyPieces: 7,
    buyers: 2,
    ...o,
  } as ProductInsightsTotals;
}

describe("productSalesWindowSummary (T12)", () => {
  it("renders buyers, sold, returned and net", () => {
    expect(productSalesWindowSummary(totals())).toBe("2 buyers · 10 sold · 3 returned · 7 net");
  });
  it("omits returned and net when nothing came back", () => {
    expect(productSalesWindowSummary(totals({ returnedQtyPieces: 0, netQtyPieces: 10 }))).toBe(
      "2 buyers · 10 sold",
    );
  });
  it("uses the singular buyer", () => {
    expect(productSalesWindowSummary(totals({ buyers: 1, returnedQtyPieces: 0 }))).toBe(
      "1 buyer · 10 sold",
    );
  });
});

describe("productSalesMarginText (T12)", () => {
  const margin = (o = {}) => ({
    costedGross: 25,
    costOfSale: 12,
    margin: 13,
    marginFraction: 0.52,
    uncostedLines: 0,
    landedCostTrueUp: 0,
    ...o,
  });
  it("is null when the margin key is absent", () => {
    expect(productSalesMarginText(totals())).toBeNull();
  });
  it("renders amount and percent", () => {
    expect(productSalesMarginText(totals({ margin: margin() }))).toBe(
      "Margin $13.00 (52.0%) before returns and credits",
    );
  });
  it("drops the percent when the fraction is null", () => {
    expect(productSalesMarginText(totals({ margin: margin({ marginFraction: null }) }))).toBe(
      "Margin $13.00 before returns and credits",
    );
  });
  it("appends the uncosted line count", () => {
    expect(productSalesMarginText(totals({ margin: margin({ uncostedLines: 1 }) }))).toBe(
      "Margin $13.00 (52.0%) before returns and credits · 1 line without a cost",
    );
    expect(productSalesMarginText(totals({ margin: margin({ uncostedLines: 3 }) }))).toBe(
      "Margin $13.00 (52.0%) before returns and credits · 3 lines without a cost",
    );
  });
});

describe("per-row texts (T12)", () => {
  const line = (o: Partial<ProductInsightSaleLine> = {}) =>
    ({ returnedQty: 0, ...o }) as ProductInsightSaleLine;
  it("returned text is null at zero", () => {
    expect(productSaleReturnedText(line())).toBeNull();
    expect(productSaleReturnedText(line({ returnedQty: 3 }))).toBe("3 returned");
  });
  it("line margin text follows the key", () => {
    expect(productSaleLineMarginText(line())).toBeNull();
    expect(productSaleLineMarginText(line({ margin: null }))).toBe("Margin —");
    expect(productSaleLineMarginText(line({ margin: 13 }))).toBe("Margin $13.00");
  });
});

describe("periodFromPreset (T13)", () => {
  it("matches the shared insightPeriodFrom", () => {
    expect(periodFromPreset("2026-11-29", 3)).toEqual({ from: "2026-09-01", to: "2026-11-29" });
    expect(periodFromPreset("2026-11-29", 24)).toEqual({ from: "2024-12-01", to: "2026-11-29" });
  });
});
