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
    renderWithProviders(<StatCardsSlot ctx={ctx} />);
    expect(screen.getAllByText("Not loaded").length).toBeGreaterThan(0);
    // the dash stays visible but is hidden from assistive tech; it is never a zero
    expect(screen.queryByText("$0.00")).not.toBeInTheDocument();
  });
});

describe("StatCards: the Overdue card tone (W-1470)", () => {
  it("reads the shared Overdue tone, with no hand-set danger class", () => {
    const { invoiceStatusTone } = jest.requireActual("@routeflow/types");
    const { INVOICE_STATUS_TEXT_CLASS, INVOICE_STATUS_RING_CLASS } = jest.requireActual(
      "@/lib/invoice-status-display",
    );
    const tone = invoiceStatusTone("OVERDUE");
    const { container } = renderWithProviders(
      <StatCardsSlot ctx={{ ...ctx, overdueCount: 3 } as DashboardWidgetCtx} />,
    );
    const link = container.querySelector('a[href="/invoices?status=OVERDUE"]') as HTMLElement;
    expect(link.querySelector(".ring-inset")?.className).toContain(INVOICE_STATUS_RING_CLASS[tone]);
    expect(link.querySelector("svg")?.getAttribute("class")).toContain(
      INVOICE_STATUS_TEXT_CLASS[tone],
    );
    const src = require("fs").readFileSync(require.resolve("./StatCards"), "utf8");
    expect(src).not.toMatch(/Overdue[\s\S]{0,400}(text|ring)-danger/);
  });
});
