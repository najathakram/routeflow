import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { fireEvent } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import AnalyticsPage from "./page";

/** W-3689: gross margin and margin alerts stay out of the page, and their files can't be downloaded, until the eye. */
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

const ALERT = {
  productId: "p1",
  productName: "Acme Cola",
  sku: null,
  cost: 9.71,
  price: 10,
  per: "case",
  marginPct: 2.9,
};
const FIGURES = /124\.11|12\.22|6\.33|175\.89|58\.7|9\.71/;

it("Analytics: hidden until the eye, sales stay", async () => {
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === "/analytics/gross-margin"
          ? {
              revenue: 300,
              cogs: 124.11,
              landedCostTrueUp: 12.22,
              returnedCost: 6.33,
              grossProfit: 175.89,
              grossMarginPct: 58.7,
            }
          : /margin-alerts/.test(url)
            ? [ALERT]
            : Object.assign([], { dso: 0, count: 0 }),
    }),
  );
  const { container } = renderWithProviders(
    <CostPage>
      <AnalyticsPage />
    </CostPage>,
  );
  await screen.findByText("Gross margin %");
  expect(await screen.findByText("$300.00")).toBeInTheDocument();
  expect(container.innerHTML).not.toMatch(FIGURES);
  fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
  for (const f of ["124.11", "12.22", "6.33", "175.89", "58.7"]) {
    expect(container.innerHTML).toContain(f);
  }
});
