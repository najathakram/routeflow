import * as React from "react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import FinanceReportsPage from "./page";

/**
 * W-1483 PR C: the P&L explains part of COGS as "Freight, duty and fees on goods already sold" (the API's landedCostTrueUp).
 * COGS stays the API's figure; the line never adds to it, shows negative when negative, and is hidden at 0.
 */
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

const LABEL = "Freight, duty and fees on goods already sold";
const pl = (landedCostTrueUp: number) => ({
  revenue: 300,
  cogs: 124,
  landedCostTrueUp,
  grossProfit: 176,
  operatingExpenses: 0,
  badDebtExpense: 0,
  netProfit: 176,
  expensesByCategory: {},
});

function arrange(trueUp: number) {
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({ data: url.endsWith("/reports/pl") ? pl(trueUp) : {} }),
  );
  renderWithProviders(<FinanceReportsPage />);
}

describe("P&L landed-cost of-which line", () => {
  beforeEach(() => mockGet.mockReset());

  it("cogs 124 with true-up 12 shows COGS 124.00 and 'of which 12.00' (wrong: 136.00, or no line)", async () => {
    arrange(12);
    const label = await screen.findByText(LABEL);
    const row = label.closest("tr")!;
    expect(within(row).getByText(/of which/i)).toBeInTheDocument();
    expect(within(row).getByText(/12\.00/)).toBeInTheDocument();
    const cogsRow = screen.getByText("Cost of Goods Sold").closest("tr")!;
    expect(within(cogsRow).getByText("$124.00")).toBeInTheDocument();
    expect(screen.queryByText("$136.00")).toBeNull();
  });

  it("a negative true-up (a void in the period) shows negative, never hidden", async () => {
    arrange(-5);
    const row = (await screen.findByText(LABEL)).closest("tr")!;
    expect(within(row).getByText(/5\.00/)).toBeInTheDocument();
    expect(row.textContent).toMatch(/-/);
  });

  it("true-up 0 hides the line (wrong: a line at 0.00)", async () => {
    arrange(0);
    await screen.findByText("Cost of Goods Sold");
    expect(screen.queryByText(LABEL)).toBeNull();
  });

  it("an API without the field hides the line", async () => {
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({
        data: url.endsWith("/reports/pl") ? { ...pl(0), landedCostTrueUp: undefined } : {},
      }),
    );
    renderWithProviders(<FinanceReportsPage />);
    await screen.findByText("Cost of Goods Sold");
    expect(screen.queryByText(LABEL)).toBeNull();
  });
});

const BACK = "Goods back on the shelf, from returns";
const NOTE =
  "Since 22 December 2026, goods that came back on a credit memo and went on the shelf no longer count as cost. Since 23 December 2026, this covers refunds too. Past months changed too.";

describe("P&L returned-cost of-which line (W-2565)", () => {
  beforeEach(() => mockGet.mockReset());
  const arrangeBack = (returnedCost: number) => {
    mockGet.mockImplementation((url: string) =>
      Promise.resolve({ data: url.endsWith("/reports/pl") ? { ...pl(0), returnedCost } : {} }),
    );
    renderWithProviders(<FinanceReportsPage />);
  };

  it("returned cost 6 shows 'of which -$6.00' under COGS and the dated line", async () => {
    arrangeBack(6);
    const row = (await screen.findByText(BACK)).closest("tr")!;
    expect(within(row).getByText("of which -$6.00")).toBeInTheDocument();
    expect(screen.getByText("$124.00")).toBeInTheDocument();
    expect(screen.getByText(NOTE)).toBeInTheDocument();
  });

  it("returned cost 0 hides the line and keeps the dated line", async () => {
    arrangeBack(0);
    await screen.findByText(NOTE);
    expect(screen.queryByText(BACK)).toBeNull();
  });
});
