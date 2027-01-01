import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import StockCountsHistoryPage from "./page";

/** W-3786: a count's net variance is pieces times average cost, so on the list it follows the eye, colour and sign too. */
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/hooks/useUrlPage", () => ({
  useUrlPage: () => [1, jest.fn()],
  useClampPage: jest.fn(),
}));
let mockNet: number | null = 0;
jest.mock("@/lib/api/stock-count", () => ({
  useStockCountSessions: () => ({
    isLoading: false,
    data: {
      data: [
        {
          ...{ id: "s1", status: "COMMITTED", startedAt: "2026-11-26T00:00:00Z", name: "Shelf" },
          ...{ startedBy: { username: "dana" }, _count: { lines: 2 }, netVarianceMoney: mockNet },
        },
      ],
    },
  }),
}));

// 10 expected, 7 counted, 17.43 each: 52.29 short
describe.each([
  [-52.29, "−$52.29", "text-danger"],
  [52.29, "+$52.29", "text-success"],
  [0, "$0.00", "text-navy/70"],
])("stock counts list, net variance %s", (net, figure, tone) => {
  const open = (page: { start?: "hidden" | "shown"; mayShow?: boolean }) => {
    mockNet = net;
    render(
      <CostPage {...page}>
        <StockCountsHistoryPage />
      </CostPage>,
    );
    return () => screen.getAllByRole("cell")[5]!;
  };

  it("hidden: no figure, sign or colour; the eye brings them", () => {
    const cell = open({ start: "hidden" });
    expect(cell()).toHaveTextContent("—Cost hidden");
    expect(cell()).toHaveClass("text-navy/70");
    expect(screen.getByRole("cell", { name: "2" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
    expect(cell().textContent).toBe(figure);
    expect(cell()).toHaveClass(tone);
  });

  it("starts shown: as before", () => {
    expect(open({ start: "shown" })().textContent).toBe(figure);
  });

  it("withheld by the server while the page may still show costs: a dash (W-3821)", () => {
    const cell = open({ start: "shown" });
    mockNet = null;
    fireEvent.click(screen.getByRole("button", { name: "Hide cost" }));
    fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
    expect(cell()).toHaveTextContent("—Cost hidden");
    expect(cell()).toHaveClass("text-navy/70");
  });

  it("no right to see costs: no eye and no figure", () => {
    const cell = open({ mayShow: false });
    expect(screen.queryByRole("button", { name: /(show|hide) cost/i })).toBeNull();
    expect(cell()).toHaveTextContent("—Cost hidden");
  });
});
