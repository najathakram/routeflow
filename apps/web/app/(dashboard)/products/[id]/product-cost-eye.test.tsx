import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import { insightsOf, linesOf, saleLine } from "@/test-utils/product-sales-fixtures";
import type { ProductInsightSaleLine } from "@routeflow/types";
import { CostEye } from "@/components/cost/CostDisplay";
import { CostHistoryCard } from "./CostHistoryCard";
import { ProductStockCostCard } from "./ProductStockCostCard";
import { SalesHistoryCard } from "./SalesHistoryCard";

/** W-3689: the product page's cost cards keep cost and margin out of the page until the eye. */
const mockInsights = jest.fn();
const mockLines = jest.fn();
jest.mock("@/lib/api/product-insights", () => ({
  useProductInsights: (...a: unknown[]) => mockInsights(...a),
  useProductSalesLines: (...a: unknown[]) => mockLines(...a),
}));
jest.mock("@/lib/api/cost-history", () => ({
  useCostHistory: () => ({
    data: [
      { date: "2026-11-01T00:00:00.000Z", type: "PURCHASE", unitCost: 17.43, avgCostAfter: 17.43 },
      { date: "2026-11-04T00:00:00.000Z", type: "PURCHASE", unitCost: 17.43, avgCostAfter: 17.43 },
    ],
  }),
}));
// recharts has no layout in jsdom, so the chart is replaced by its own data
jest.mock("recharts", () => ({
  LineChart: ({ data }: { data: unknown }) => <pre>{JSON.stringify(data)}</pre>,
  Line: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
  ResponsiveContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const page = (card: React.ReactNode) =>
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <CostPage>
        <CostEye />
        {card}
      </CostPage>
    </QueryClientProvider>,
  ).container;
const press = () => fireEvent.click(screen.getByRole("button", { name: "Show cost" }));

it("Stock & Cost: the average cost", () => {
  const container = page(
    <ProductStockCostCard
      product={{ id: "p1", unit: "case", unitsPerBox: 1, variants: [], averageCost: "17.43" }}
      stockStatus="IN_STOCK"
      currentStock={3}
      onSetCost={jest.fn()}
    />,
  );
  expect(container.innerHTML).not.toContain("17.43");
  press();
  expect(container.innerHTML).toContain("17.43");
});

it("Cost history: the whole chart", () => {
  const container = page(<CostHistoryCard productId="p1" />);
  expect(container.innerHTML).not.toContain("17.43");
  press();
  expect(container.innerHTML).toContain("17.43");
});

it("Sales history: margin, in the chip, its tooltip and the lines; what was sold stays", () => {
  mockInsights.mockReturnValue(
    insightsOf({
      margin: {
        costedGross: 50,
        costOfSale: 39.09,
        margin: 10.91,
        marginFraction: 0.2182,
        uncostedLines: 0,
        landedCostTrueUp: 0,
      },
    }),
  );
  mockLines.mockReturnValue(
    linesOf([saleLine({ margin: 6.07, lineTotal: 16.5 } as Partial<ProductInsightSaleLine>)]),
  );
  const container = page(<SalesHistoryCard productId="p1" />);
  expect(container.innerHTML).toContain("16.50");
  expect(container.innerHTML).not.toMatch(/10\.91|6\.07|21\.8|22%|39\.09/);
  press();
  expect(container.innerHTML).toMatch(/10\.91/);
  expect(container.innerHTML).toMatch(/6\.07/);
  expect(container.innerHTML).toMatch(/21\.8|22%/);
});
