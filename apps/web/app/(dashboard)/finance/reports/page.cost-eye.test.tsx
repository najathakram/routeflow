import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { fireEvent } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import FinanceReportsPage from "./page";

/** W-3689: on Profit & Loss, cost and profit stay out of the page (so out of its CSV and print) until the eye. */
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("report=profit-loss"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/reports",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: true, loading: false }),
}));
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

const PL = {
  revenue: 300,
  cogs: 124.11,
  landedCostTrueUp: 12.22,
  returnedCost: 6.33,
  grossProfit: 175.89,
  operatingExpenses: 20,
  badDebtExpense: 0,
  netProfit: -155.44,
  expensesByCategory: {},
};
const FIGURES = /124\.11|12\.22|6\.33|175\.89|155\.44/;

describe("Profit & Loss: cost behind the eye", () => {
  beforeEach(() =>
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({ data: url.endsWith("/reports/pl") ? PL : {} }),
    ),
  );

  it("hidden: revenue stays, every cost and profit is gone, and no colour tells a loss; the eye shows all", async () => {
    const { container } = renderWithProviders(
      <CostPage>
        <FinanceReportsPage />
      </CostPage>,
    );
    await screen.findByText("Cost of Goods Sold");
    expect(screen.getAllByText("$300.00").length).toBeGreaterThan(0);
    expect(container.innerHTML).not.toMatch(FIGURES);
    for (const row of [/^Net Profit/, /^Gross Profit/]) {
      for (const label of screen.queryAllByText(row)) {
        const near = label.closest("tr") ?? label.parentElement!;
        expect(near.outerHTML).not.toMatch(/danger|success/);
      }
    }
    fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
    for (const f of ["124.11", "12.22", "6.33", "175.89", "155.44"]) {
      expect(container.innerHTML).toContain(f);
    }
  });

  it("no right to see cost: no eye", async () => {
    const { container } = renderWithProviders(
      <CostPage mayShow={false}>
        <FinanceReportsPage />
      </CostPage>,
    );
    await screen.findByText("Cost of Goods Sold");
    expect(screen.queryByRole("button", { name: /show cost/i })).toBeNull();
    expect(container.innerHTML).not.toMatch(FIGURES);
  });
});
