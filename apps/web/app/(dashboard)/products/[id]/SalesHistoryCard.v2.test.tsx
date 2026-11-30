import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { insightsOf, linesOf } from "@/test-utils/product-sales-fixtures";
import { SalesHistoryCard } from "./SalesHistoryCard";

const mockInsights = jest.fn();
const mockLines = jest.fn();
jest.mock("@/lib/api/product-insights", () => ({
  useProductInsights: (...a: unknown[]) => mockInsights(...a),
  useProductSalesLines: (...a: unknown[]) => mockLines(...a),
}));

beforeEach(() => {
  // Lifetime firstSaleAt null = never sold (W-1498: the card reads the insights totals).
  mockInsights.mockReturnValue(
    insightsOf({
      invoicedQtyPieces: 0,
      netQtyPieces: 0,
      lineNet: 0,
      buyers: 0,
      firstSaleAt: null,
      lastSaleAt: null,
    }),
  );
  mockLines.mockReturnValue(linesOf([]));
});

function renderCard(hideCreateOrder?: boolean) {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <SalesHistoryCard productId="p1" hideCreateOrder={hideCreateOrder} />
    </QueryClientProvider>,
  );
}

describe("SalesHistoryCard hideCreateOrder (T36)", () => {
  it("never-sold state has no create-an-order link when hidden", () => {
    renderCard(true);
    expect(screen.getByText("Never sold")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Create an order/ })).toBeNull();
  });

  it("never-sold state keeps the link when the prop is absent or false", () => {
    const a = renderCard();
    expect(screen.getByRole("link", { name: /Create an order/ })).toHaveAttribute(
      "href",
      "/orders?action=new",
    );
    a.unmount();
    renderCard(false);
    expect(screen.getByRole("link", { name: /Create an order/ })).toBeInTheDocument();
  });
});
