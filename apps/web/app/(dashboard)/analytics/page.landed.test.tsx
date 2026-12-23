import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import AnalyticsPage from "./page";

/** W-1483 PR C: the gross margin card explains part of COGS with the API's landedCostTrueUp; hidden at 0. */
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: true, loading: false }),
}));
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: jest.fn() },
}));

const LABEL = "Freight, duty and fees on goods already sold";
function arrange(landedCostTrueUp: number, returnedCost = 0) {
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === "/analytics/gross-margin"
          ? {
              revenue: 300,
              cogs: 124,
              landedCostTrueUp,
              returnedCost,
              grossProfit: 176,
              grossMarginPct: 58.7,
            }
          : Object.assign([], { dso: 0, count: 0 }), // list endpoints read an array, the DSO card reads .dso
    }),
  );
  renderWithProviders(<AnalyticsPage />);
}

describe("Analytics gross margin card, landed-cost of-which line", () => {
  beforeEach(() => mockGet.mockReset());

  it("true-up 12 under COGS 124 shows the line and keeps COGS at 124.00", async () => {
    arrange(12);
    expect(await screen.findByText(LABEL)).toBeInTheDocument();
    expect(screen.getByText(/of which \$12\.00/)).toBeInTheDocument();
    expect(screen.getByText("$124.00")).toBeInTheDocument();
  });

  it("returned cost 6 shows 'of which -$6.00' (W-2565); 0 hides it", async () => {
    arrange(0, 6);
    expect(
      await screen.findByText("Goods back on the shelf, from credit memos"),
    ).toBeInTheDocument();
    expect(screen.getByText("of which -$6.00")).toBeInTheDocument();
  });

  it("true-up 0 hides the line", async () => {
    arrange(0);
    await screen.findByText("Gross margin %");
    expect(screen.queryByText(LABEL)).toBeNull();
    expect(screen.queryByText("Goods back on the shelf, from credit memos")).toBeNull();
  });
});
