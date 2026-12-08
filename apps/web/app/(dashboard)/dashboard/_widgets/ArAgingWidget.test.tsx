import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { ArAgingWidget, type AgingData } from "./ArAgingWidget";

/**
 * W-1492 PR-3 (R-2428): the AR aging card shows the server's figures as given. The API sends the
 * total and each 30-day bucket; the card sums nothing, so a total that differs from its buckets
 * (a bucket the card does not draw, or an older response) still reads as the server sent it.
 */
let flag = { enabled: true, resolved: true, failed: false };
jest.mock("@/lib/api/plan-flags", () => ({ usePlanFlag: () => flag }));

const aging = (over: Partial<AgingData> = {}): AgingData => ({
  total: 0,
  current: 0,
  days1_30: 0,
  days31_60: 0,
  days61_90: 0,
  days90plus: 0,
  ...over,
});

describe("ArAgingWidget", () => {
  beforeEach(() => {
    flag = { enabled: true, resolved: true, failed: false };
  });

  it("shows the server total, not a sum of the buckets", () => {
    // buckets add to 600; the server says 1,234.50: the card must read the server's figure
    renderWithProviders(
      <ArAgingWidget
        aging={aging({ total: 1234.5, current: 100, days1_30: 200, days31_60: 300 })}
      />,
    );
    expect(screen.getByText("$1,234.50")).toBeInTheDocument();
    expect(screen.queryByText("$600.00")).not.toBeInTheDocument();
  });

  it("lists each non-zero 30-day bucket with the server's amount, and hides the empty ones", () => {
    renderWithProviders(
      <ArAgingWidget aging={aging({ total: 3000, current: 1000, days1_30: 2000 })} />,
    );
    expect(screen.getByText("Current")).toBeInTheDocument();
    expect(screen.getByText("$1.0k")).toBeInTheDocument();
    expect(screen.getByText("1–30d")).toBeInTheDocument();
    expect(screen.getByText("$2.0k")).toBeInTheDocument();
    expect(screen.queryByText("31–60d")).not.toBeInTheDocument();
    expect(screen.queryByText("90d+")).not.toBeInTheDocument();
  });

  it("uses no 15-day labels", () => {
    renderWithProviders(
      <ArAgingWidget
        aging={aging({ total: 50, days1_30: 10, days31_60: 10, days61_90: 10, days90plus: 20 })}
      />,
    );
    expect(screen.queryByText(/16–30d|31–45d|45d\+|1–15d/)).not.toBeInTheDocument();
    expect(screen.getByText("61–90d")).toBeInTheDocument();
  });

  it("with nothing owed shows $0.00 and no bucket", () => {
    renderWithProviders(<ArAgingWidget aging={aging()} />);
    expect(screen.getByText("$0.00")).toBeInTheDocument();
    expect(screen.queryByText("Current")).not.toBeInTheDocument();
  });

  it("links to the report when the plan has Reports, else to the finance overview", () => {
    const { unmount } = renderWithProviders(<ArAgingWidget aging={aging({ total: 10 })} />);
    expect(screen.getByRole("link")).toHaveAttribute("href", expect.stringContaining("ar-aging"));
    unmount();
    flag = { enabled: false, resolved: true, failed: false };
    renderWithProviders(<ArAgingWidget aging={aging({ total: 10 })} />);
    expect(screen.getByRole("link")).toHaveAttribute("href", "/finance/dashboard");
  });
});
