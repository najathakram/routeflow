import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { insightsOf, linesOf, saleLine } from "@/test-utils/product-sales-fixtures";
import { SalesHistoryCard } from "./SalesHistoryCard";

/**
 * Money-display component 2/2. SalesHistoryCard's summary chips render
 * `fmt()` (lib/formatting.ts — the same `Intl.NumberFormat("en-US", {style:
 * "currency", currency:"USD"})` shape as lib/format.ts's `formatMoney`) over
 * raw numbers from the product insights query (W-1498). Net sales / Avg per
 * piece / Margin are chosen purely to exercise the three required format cases
 * (0, 1234.5, -12.34) — a negative margin is a real shape (sold under cost).
 */
const mockInsights = jest.fn();
const mockLines = jest.fn();
jest.mock("@/lib/api/product-insights", () => ({
  useProductInsights: (...a: unknown[]) => mockInsights(...a),
  useProductSalesLines: (...a: unknown[]) => mockLines(...a),
}));

beforeEach(() => {
  mockInsights.mockReturnValue(
    insightsOf(
      {
        lineNet: 1234.5,
        margin: {
          costedGross: 50,
          costOfSale: 62.34,
          margin: -12.34,
          marginFraction: -0.2468,
          uncostedLines: 0,
          landedCostTrueUp: 0,
        },
      },
      undefined,
      0,
    ),
  );
  // Distinct from the chip values so each format assertion matches exactly one element.
  mockLines.mockReturnValue(linesOf([saleLine({ unitPrice: 50, lineTotal: 50 })]));
});

function renderCard() {
  const queryClient = createTestQueryClient();
  return render(
    <QueryClientProvider client={queryClient}>
      <SalesHistoryCard productId="p1" />
    </QueryClientProvider>,
  );
}

describe("SalesHistoryCard — money display", () => {
  it("formats 1234.5 as $1,234.50 (Net sales chip)", () => {
    renderCard();
    expect(screen.getByText("$1,234.50")).toBeInTheDocument();
  });

  it("formats 0 as $0.00 (Avg / piece chip)", () => {
    renderCard();
    expect(screen.getAllByText("$0.00").length).toBeGreaterThan(0); // Avg / piece, plus the Discounts chip at 0
  });

  it("formats -12.34 as -$12.34 (Margin chip)", () => {
    renderCard();
    expect(screen.getByText("-$12.34")).toBeInTheDocument();
  });
});

describe("SalesHistoryCard — order and invoice cells (W-2469)", () => {
  beforeEach(() => {
    mockLines.mockReturnValue(
      linesOf([
        saleLine({
          orderId: "o1",
          orderNumber: "ORD-2026-0001",
          invoiceId: "inv-1",
          invoiceNumber: "INV-2026-0001",
        }),
      ]),
    );
  });

  it("keeps the order and invoice numbers on one line", () => {
    renderCard();
    expect(screen.getByRole("link", { name: "ORD-2026-0001" })).toHaveClass("whitespace-nowrap");
    expect(screen.getByRole("link", { name: "INV-2026-0001" })).toHaveClass("whitespace-nowrap");
  });

  it("pads the Order # header and cell on the left so the dashes do not read as one", () => {
    renderCard();
    const th = screen.getByRole("columnheader", { name: /Order\s#/ });
    const td = screen.getByRole("link", { name: "ORD-2026-0001" }).closest("td");
    expect(th).toHaveClass("pl-4");
    expect(td).toHaveClass("pl-4");
  });
});
