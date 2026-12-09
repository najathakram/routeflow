import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import type { DashboardWidgetCtx } from "./ctx";
import { StatCardsSlot } from "./StatCards";

jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn() }),
}));

// An operator whose figures all failed to load: every figure is unknown (null), nothing is loading.
const ctx = {
  isOperator: true,
  isCustomer: false,
  isDriver: false,
  showRevenueFigure: true,
  showOverdueFigure: true,
  showLowStockFigure: true,
  showOrdersFigure: true,
  routesAccess: true,
  ordersLoading: false,
  runsLoading: false,
  driversLoading: false,
  financeLoading: false,
  overdueLoading: false,
  lowStockLoading: false,
  activeOrders: null,
  routesToday: null,
  driversOnRoad: null,
  todayRevenue: null,
  overdueCount: null,
  lowStockTotal: null,
} as unknown as DashboardWidgetCtx;

describe("StatCards: unknown figures", () => {
  it("an unknown figure carries screen-reader text 'Not loaded'", () => {
    renderWithProviders(<StatCardsSlot ctx={ctx} ready />);
    expect(screen.getAllByText("Not loaded").length).toBeGreaterThan(0);
    // the dash stays visible but is hidden from assistive tech; it is never a zero
    expect(screen.queryByText("$0.00")).not.toBeInTheDocument();
  });
});
