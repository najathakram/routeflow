import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import FinanceReportsPage from "./page";

/**
 * W-2960: on a phone a wide report scrolls inside its box instead of being cut off; paper keeps the
 * whole table. jsdom has no layout, so this pins the classes on the two boxes.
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
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: { revenue: 300, expensesByCategory: {} } }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

describe("Reports on a phone (W-2960)", () => {
  it.each([
    ["the box around every report", (table: Element) => table.closest("#report-content-area")!],
    ["the Profit & Loss table's own box", (table: Element) => table.parentElement!],
  ])("%s scrolls sideways and prints whole", async (_name, boxOf) => {
    renderWithProviders(
      <CostPage>
        <FinanceReportsPage />
      </CostPage>,
    );
    await screen.findByText("Cost of Goods Sold");
    const box = boxOf(screen.getByRole("table"));
    expect(box).toHaveClass("overflow-x-auto", "print:overflow-visible");
    expect(box).not.toHaveClass("overflow-hidden");
  });
});
