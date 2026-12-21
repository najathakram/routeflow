import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { insightsOf, linesOf, saleLine } from "@/test-utils/product-sales-fixtures";
import type { ProductInsightSaleLine } from "@routeflow/types";
import { SalesHistoryCard } from "./SalesHistoryCard";

/** W-2437: the lines table fits its card (wrapping headers, stacked price, wrapping customer, scroll hint). */
const mockInsights = jest.fn();
const mockLines = jest.fn();
jest.mock("@/lib/api/product-insights", () => ({
  useProductInsights: (...a: unknown[]) => mockInsights(...a),
  useProductSalesLines: (...a: unknown[]) => mockLines(...a),
}));

const margin = {
  costedGross: 50,
  costOfSale: 40,
  margin: 10,
  marginFraction: 0.2,
  uncostedLines: 0,
  landedCostTrueUp: 0,
};
const HEADERS = [
  "Date",
  "Customer",
  "Qty",
  "Unit Price",
  "Line Total",
  "Discount",
  "Returned",
  "Order\u00a0#",
  "Invoice\u00a0#",
];
const WITH_MARGIN = [...HEADERS.slice(0, 6), "Margin", ...HEADERS.slice(6)];

function renderCard(lines: ProductInsightSaleLine[]) {
  mockInsights.mockReturnValue(insightsOf({ margin }));
  mockLines.mockReturnValue(linesOf(lines));
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <SalesHistoryCard productId="p1" />
    </QueryClientProvider>,
  );
}

const withMargin = (over: Partial<ProductInsightSaleLine> = {}) =>
  saleLine({ margin: 6, ...over } as Partial<ProductInsightSaleLine>);

describe("SalesHistoryCard — W-2437 table fits its card", () => {
  it("keeps every header in order, with and without margin", () => {
    const { unmount } = renderCard([withMargin()]);
    const names = () => screen.getAllByRole("columnheader").map((h) => h.textContent?.trim());
    expect(names()).toEqual(WITH_MARGIN);
    unmount();
    renderCard([saleLine()]);
    expect(names()).toEqual(HEADERS);
  });

  it("lets two-word headers wrap (no nowrap on the headers)", () => {
    renderCard([withMargin()]);
    for (const th of screen.getAllByRole("columnheader")) {
      expect(th.className).not.toMatch(/whitespace-nowrap/);
    }
    expect(screen.getByRole("table").className).not.toMatch(/whitespace-nowrap/);
  });

  it("puts the struck list price before the price, both shown", () => {
    renderCard([withMargin({ unitPrice: 8, originalPrice: 10, lineTotal: 16, discount: 4 })]);
    const rows = within(screen.getByRole("table"));
    const struck = rows.getByText("$10.00");
    const price = rows.getByText("$8.00");
    expect(struck).toHaveClass("strike");
    expect(price).toHaveClass("money");
    expect(struck.compareDocumentPosition(price) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(struck.parentElement).toBe(price.parentElement);
    expect(struck.parentElement).toHaveClass("flex-col");
  });

  it("scrolls inside the shared ScrollShadow, with a visible hint only when it overflows", () => {
    const { container, unmount } = renderCard([withMargin()]);
    const hint = () => container.querySelector('[data-scroll-hint="right"]') as HTMLElement;
    expect(hint()).toBeInTheDocument();
    expect(hint()).toHaveAttribute("data-visible", "false");
    unmount();

    const sw = jest.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(900);
    const cw = jest.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(600);
    try {
      const r = renderCard([withMargin()]);
      const shown = r.container.querySelector('[data-scroll-hint="right"]') as HTMLElement;
      expect(shown).toHaveAttribute("data-visible", "true");
      expect(screen.getByRole("region", { name: "Sales lines" })).toContainElement(
        screen.getByRole("table"),
      );
    } finally {
      sw.mockRestore();
      cw.mockRestore();
    }
  });

  it("does not clip the scroller's focus ring: outer box not overflow-hidden, scroller rounded", () => {
    const { container } = renderCard([withMargin()]);
    const hint = container.querySelector('[data-scroll-hint="right"]') as HTMLElement;
    const outer = hint.parentElement as HTMLElement;
    expect(outer.className).not.toMatch(/overflow-hidden/);
    const scroller = screen.getByRole("table").parentElement as HTMLElement;
    expect(scroller.className).toMatch(/rounded-\[11px\]/);
  });

  it("does not truncate the customer; it keeps its link and title", () => {
    const name = "Acme Wholesale Distribution and Catering Services Limited";
    renderCard([withMargin({ customerId: "c9", customerName: name })]);
    const link = within(screen.getByRole("table")).getByRole("link", { name });
    expect(link).toHaveAttribute("href", "/customers/c9");
    expect(link).toHaveAttribute("title", name);
    expect(link.className).not.toMatch(/truncate/);
    expect(link.className).toMatch(/max-w-\[10rem\]/);
  });
});
