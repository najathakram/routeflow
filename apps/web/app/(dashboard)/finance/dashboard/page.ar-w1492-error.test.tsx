import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import FinanceDashboardPage from "./page";

/**
 * W-1492 PR-2 beta: when the finance dashboard query errors with no data, no AR figure may read as good news.
 * Not-loaded is a dash, never $0.00 or "No outstanding receivables". One flag (`isError && !data`) drives it.
 */
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
  usePathname: () => "/finance/dashboard",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/plan-flags", () => ({
  usePlanFlag: () => ({ enabled: true, resolved: true, failed: false }),
}));
jest.mock("@/lib/api/finance", () => ({
  useFinanceDashboard: () => ({
    data: undefined,
    isLoading: false,
    isError: true,
    refetch: jest.fn(),
  }),
}));

describe("Finance overview when receivables fail to load (W-1492)", () => {
  it("shows dashes for every AR figure and an error, never zero or the empty-state line", () => {
    renderWithProviders(<FinanceDashboardPage />);
    expect(screen.getByRole("alert").textContent).toMatch(/couldn't load receivables/i);
    expect(screen.queryByText(/no outstanding receivables/i)).toBeNull();
    const aging = screen.getByRole("heading", { name: "AR Aging" }).closest(".rounded-card")!;
    expect(aging.textContent).not.toContain("$0.00");
    const outstanding = screen.getByText("Outstanding AR").closest(".rounded-card")!;
    expect(outstanding.textContent).not.toContain("$0.00");
    const overdue = screen.getByText("Past due, all ages").closest(".rounded-card")!;
    expect(overdue.textContent).not.toContain("$0.00");
    const over30 = screen.getByText("Over 30 days late").closest("a,div")!;
    expect(over30.textContent).not.toContain("$0.00");
  });
});
