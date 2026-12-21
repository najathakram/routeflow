import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { insightPeriodFrom } from "@routeflow/types";
import { createTestQueryClient } from "@/test-utils/render";
import { insightsOf, linesOf, saleLine } from "@/test-utils/product-sales-fixtures";
import { SalesHistoryCard } from "./SalesHistoryCard";

/**
 * W-1498 (T6, T7, T8, T10, T11a): the product Sales card reads the insights window (period row, Sold /
 * Returned / Net chips, Returned + Margin columns). Every figure arrives computed; the card only renders it.
 */
const mockInsights = jest.fn();
const mockLines = jest.fn();
jest.mock("@/lib/api/product-insights", () => ({
  useProductInsights: (...a: unknown[]) => mockInsights(...a),
  useProductSalesLines: (...a: unknown[]) => mockLines(...a),
}));
jest.mock("@/components/insights/insights-format", () => ({
  ...jest.requireActual("@/components/insights/insights-format"),
  localToday: () => "2026-11-29",
}));

const MARGIN = {
  costedGross: 25,
  costOfSale: 12,
  margin: 13,
  marginFraction: 0.52,
  uncostedLines: 2,
  landedCostTrueUp: 0,
};

function renderCard() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <SalesHistoryCard productId="p1" />
    </QueryClientProvider>,
  );
}

const chip = (label: string) =>
  screen.getByText(label, { selector: "p" }).closest("div") as HTMLElement;
const headers = () => screen.getAllByRole("columnheader").map((h) => h.textContent ?? "");

beforeEach(() => {
  mockInsights.mockReset();
  mockLines.mockReset();
  mockInsights.mockReturnValue(
    insightsOf({
      invoicedQtyPieces: 10,
      returnedQtyPieces: 3,
      netQtyPieces: 7,
      lineNet: 25,
      buyers: 1,
      margin: MARGIN,
    }),
  );
  mockLines.mockReturnValue(linesOf([saleLine({ returnedQty: 3, margin: 13, costOfSale: 12 })]));
});

describe("SalesHistoryCard: returned, net and margin (T6, T10)", () => {
  it("T6: Returned cell shows 3; chips Sold 10 / Returned 3 / Net qty 7", () => {
    renderCard();
    const h = headers();
    const returnedCol = h.findIndex((x) => /Returned/.test(x));
    expect(returnedCol).toBeGreaterThan(-1);
    expect(h[returnedCol - 1]).toMatch(/Margin/);
    const row = screen.getByText("Acme Foods").closest("tr") as HTMLElement;
    expect(within(row).getAllByRole("cell")[returnedCol]).toHaveTextContent("3");
    expect(chip("Sold")).toHaveTextContent("10");
    expect(chip("Returned")).toHaveTextContent("3");
    expect(chip("Net qty")).toHaveTextContent("7");
    expect(chip("Net sales")).toHaveTextContent("$25.00");
    expect(chip("Avg / piece")).toHaveTextContent("$2.50");
  });

  it("T6: a line with nothing returned shows a dash", () => {
    mockLines.mockReturnValue(linesOf([saleLine({ returnedQty: 0, margin: null })]));
    renderCard();
    const h = headers();
    const cells = within(screen.getByText("Acme Foods").closest("tr") as HTMLElement).getAllByRole(
      "cell",
    );
    expect(cells[h.findIndex((x) => /Returned/.test(x))]).toHaveTextContent("—");
    // margin: null renders a dash in the (present) Margin column
    expect(cells[h.findIndex((x) => /Margin/.test(x))]).toHaveTextContent("—");
  });

  it("T6: Margin chip and column show when the keys are present", () => {
    renderCard();
    expect(chip("Margin")).toHaveTextContent("$13.00");
    expect(chip("Margin")).toHaveAttribute(
      "title",
      expect.stringMatching(
        /52%.*on costed lines, before returns and credits; 2 lines without a cost/,
      ),
    );
    const h = headers();
    const marginCol = h.findIndex((x) => /Margin/.test(x));
    expect(marginCol).toBe(h.findIndex((x) => /^Discount/.test(x)) + 1);
    const cells = within(screen.getByText("Acme Foods").closest("tr") as HTMLElement).getAllByRole(
      "cell",
    );
    expect(cells[marginCol]).toHaveTextContent("$13.00");
  });

  it("T6: never sold (lifetime firstSaleAt null) shows the never-sold copy", () => {
    mockInsights.mockReturnValue(insightsOf({ firstSaleAt: null, lastSaleAt: null }));
    mockLines.mockReturnValue(linesOf([]));
    renderCard();
    expect(screen.getByText("Never sold")).toBeInTheDocument();
    expect(screen.queryByText("No sales in this period.")).toBeNull();
  });

  it("sold before but nothing in the window: says so and prints the window", () => {
    mockLines.mockReturnValue(linesOf([]));
    renderCard();
    expect(screen.getByText("No sales in this period.")).toBeInTheDocument();
    expect(screen.queryByText("Never sold")).toBeNull();
    expect(screen.getAllByText(/Dec 1, 2025/).length).toBeGreaterThan(0);
  });

  it("T10: no margin keys -> no Margin header and no Margin chip", () => {
    mockInsights.mockReturnValue(insightsOf({ returnedQtyPieces: 3, netQtyPieces: 7 }));
    mockLines.mockReturnValue(linesOf([saleLine({ returnedQty: 3 })]));
    renderCard();
    expect(headers().some((x) => /Margin/.test(x))).toBe(false);
    expect(screen.queryByText("Margin")).toBeNull();
  });
});

describe("SalesHistoryCard: period row (T7, T8)", () => {
  it("T7: From 2026-11-01 and To 2026-11-15 reach both hooks", () => {
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Custom date range" }));
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-11-15" } });
    const want = { from: "2026-11-01", to: "2026-11-15" };
    expect(mockInsights).toHaveBeenLastCalledWith("p1", want);
    expect(mockLines).toHaveBeenLastCalledWith("p1", want);
  });

  it("T7: From after To shows the message and keeps the previous params", () => {
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Custom date range" }));
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-11-15" } });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-20" } });
    expect(screen.getByText("From must be on or before To")).toBeInTheDocument();
    const want = { from: "2026-11-01", to: "2026-11-15" };
    expect(mockInsights).toHaveBeenLastCalledWith("p1", want);
    expect(mockLines).toHaveBeenLastCalledWith("p1", want);
    // fixing the range clears the message and sends the new window
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-11-10" } });
    expect(screen.queryByText("From must be on or before To")).toBeNull();
    expect(mockLines).toHaveBeenLastCalledWith("p1", { from: "2026-11-10", to: "2026-11-15" });
  });

  it("starts on the server's default window (no from / to)", () => {
    renderCard();
    const first = mockInsights.mock.calls[0];
    expect(first[0]).toBe("p1");
    expect(first[1].from).toBeUndefined();
    expect(first[1].to).toBeUndefined();
  });

  it("T8: the 3M preset sends from = insightPeriodFrom(today, 3), to = today", () => {
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Last 3 months" }));
    const want = { from: insightPeriodFrom("2026-11-29", 3), to: "2026-11-29" };
    expect(want.from).toBe("2026-09-01");
    expect(mockInsights).toHaveBeenLastCalledWith("p1", want);
    expect(mockLines).toHaveBeenLastCalledWith("p1", want);
    expect(screen.getByRole("button", { name: "Last 3 months" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    // OB-10 F084: the dates stay out of sight until Custom is chosen, and then hold the preset's range
    expect(screen.queryByLabelText("From")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Custom date range" }));
    expect(screen.getByLabelText("From")).toHaveValue("2026-09-01");
    expect(screen.getByLabelText("To")).toHaveValue("2026-11-29");
  });

  it("the From input cannot go back further than the server's 36-month window from To", () => {
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Custom date range" }));
    const to = screen.getByLabelText("To") as HTMLInputElement;
    fireEvent.change(to, { target: { value: "2026-11-15" } });
    expect(screen.getByLabelText("From")).toHaveAttribute("min", "2023-12-01");
  });

  it("prints the resolved window from the server", () => {
    renderCard();
    expect(screen.getByText(/Dec 1, 2025 – Nov 29, 2026/)).toBeInTheDocument();
  });
});

describe("SalesHistoryCard: states", () => {
  it("an error shows Try again, which refetches both reads", () => {
    const refetchInsights = jest.fn();
    const refetchLines = jest.fn();
    mockInsights.mockReturnValue({
      data: undefined,
      isLoading: false,
      isError: true,
      refetch: refetchInsights,
    });
    mockLines.mockReturnValue({ ...linesOf([]), data: undefined, refetch: refetchLines });
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(refetchInsights).toHaveBeenCalled();
    expect(refetchLines).toHaveBeenCalled();
  });

  it("Load more fetches the next page only when there is one", () => {
    const fetchNextPage = jest.fn();
    mockLines.mockReturnValue(
      linesOf([saleLine({ margin: 13 })], { hasNextPage: true, fetchNextPage }),
    );
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(fetchNextPage).toHaveBeenCalledTimes(1);
  });

  it("no Load more on the last page", () => {
    renderCard();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });
});

describe("SalesHistoryCard: #h-sales (T11a)", () => {
  const original = Element.prototype.scrollIntoView;
  afterEach(() => {
    Element.prototype.scrollIntoView = original;
    window.location.hash = "";
  });

  it("scrolls the Sales heading into view once when the hash is #h-sales", () => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    window.location.hash = "#h-sales";
    renderCard();
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(scroll.mock.instances[0]).toBe(document.getElementById("h-sales"));
    expect(scroll).toHaveBeenCalledWith({ block: "start" });
  });

  it("does not scroll without the hash", () => {
    const scroll = jest.fn();
    Element.prototype.scrollIntoView = scroll;
    renderCard();
    expect(scroll).not.toHaveBeenCalled();
  });
});

describe("SalesHistoryCard: discounts (PDF row 33)", () => {
  it("Discount column after Line Total shows the line's discount; chip Discounts shows the window total; dash at 0", () => {
    mockInsights.mockReturnValue(insightsOf({ discountGiven: 7.5 }));
    mockLines.mockReturnValue(linesOf([saleLine({ discount: 4 })]));
    renderCard();
    const col = headers().findIndex((x) => /^Discount$/.test(x));
    expect(col).toBeGreaterThan(-1);
    expect(headers()[col - 1]).toMatch(/Line Total/);
    const row = screen.getByText("Acme Foods").closest("tr") as HTMLElement;
    expect(within(row).getAllByRole("cell")[col]).toHaveTextContent("4.00");
    expect(chip("Discounts")).toHaveTextContent("7.50");
  });

  it("a legacy STANDARD line with a lower originalPrice strikes the list price (showOriginalPrice rule)", () => {
    mockLines.mockReturnValue(
      linesOf([saleLine({ unitPrice: 10, originalPrice: 12, overridden: false, discount: 10 })]),
    );
    renderCard();
    const row = screen.getByText("Acme Foods").closest("tr") as HTMLElement;
    expect(row.querySelector(".strike")).toHaveTextContent("12.00");
  });

  it("a line sold at list shows a dash, not $0.00", () => {
    mockLines.mockReturnValue(linesOf([saleLine({ discount: 0 })]));
    renderCard();
    const col = headers().findIndex((x) => /^Discount$/.test(x));
    const row = screen.getByText("Acme Foods").closest("tr") as HTMLElement;
    expect(within(row).getAllByRole("cell")[col]).toHaveTextContent("—");
  });
});
