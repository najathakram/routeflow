import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import AnalyticsPage from "./page";
import { viewAsZone } from "@/test-utils/viewer-zone";

viewAsZone("America/Chicago");

// W-2440: the dead-stock "Last Movement" prints a chosen day (exactly 00:00:00.000Z) as that day.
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

it("a chosen day reads as itself in Last Movement; a real moment keeps the local day", async () => {
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === "/analytics/gross-margin"
          ? { revenue: 300, cogs: 124, landedCostTrueUp: 0, grossProfit: 176, grossMarginPct: 58.7 }
          : url === "/analytics/inventory/dead-stock"
            ? [
                {
                  name: "Acme Soda",
                  currentStock: 4,
                  lastMovement: "2026-11-01T00:00:00.000Z",
                  daysInactive: 40,
                },
                {
                  name: "Acme Chips",
                  currentStock: 2,
                  lastMovement: "2026-11-04T02:30:00.000Z",
                  daysInactive: 38,
                },
              ]
            : Object.assign([], { dso: 0, count: 0 }),
    }),
  );
  renderWithProviders(<AnalyticsPage />);
  await userEvent.click(await screen.findByText("Products & inventory"));
  const soda = (await screen.findByText("Acme Soda")).closest("tr") as HTMLElement;
  const chips = screen.getByText("Acme Chips").closest("tr") as HTMLElement;
  expect(soda).toHaveTextContent("Nov 1, 2026");
  expect(chips).toHaveTextContent("Nov 3, 2026");
});
