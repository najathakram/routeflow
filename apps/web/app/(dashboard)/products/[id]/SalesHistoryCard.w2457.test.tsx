import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { insightsOf, linesOf, saleLine } from "@/test-utils/product-sales-fixtures";
import type { ProductInsightSaleLine } from "@routeflow/types";
import { SalesHistoryCard } from "./SalesHistoryCard";

/** W-2457: the Sales card table shows its money columns first, with a readable struck price. */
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
const O2 = [
  "Date",
  "Customer",
  "Qty",
  "Unit Price",
  "Line Total",
  "Discount",
  "Margin",
  "Returned",
  "Order\u00a0#",
  "Invoice\u00a0#",
];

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
const heads = () => screen.getAllByRole("columnheader");
const names = () => heads().map((h) => h.textContent?.trim());
const rowCells = () =>
  within(screen.getByText("Acme Foods").closest("tr") as HTMLElement).getAllByRole("cell");

describe("SalesHistoryCard — W-2457 money columns first", () => {
  it("orders the headers Date, Customer, Qty, Unit Price, Line Total, Discount, Margin, Returned, Order #, Invoice #", () => {
    const { unmount } = renderCard([withMargin()]);
    expect(names()).toEqual(O2);
    unmount();
    renderCard([saleLine()]);
    expect(names()).toEqual(O2.filter((n) => n !== "Margin"));
  });

  it("lines the body cells up with the headers", () => {
    renderCard([
      withMargin({
        orderId: "o1",
        orderNumber: "SO-77",
        invoiceNumber: "INV-9",
        lineTotal: 25,
        returnedQty: 3,
      }),
    ]);
    const cells = rowCells();
    expect(cells).toHaveLength(heads().length);
    const col = (n: string) => names().findIndex((x) => x === n);
    expect(cells[col("Customer")]).toHaveTextContent("Acme Foods");
    expect(cells[col("Line Total")]).toHaveTextContent("$25.00");
    expect(cells[col("Margin")]).toHaveTextContent("$6.00");
    expect(cells[col("Returned")]).toHaveTextContent("3");
    expect(within(cells[col("Order\u00a0#")]).getByRole("link")).toHaveTextContent("SO-77");
    expect(within(cells[col("Invoice\u00a0#")]).getByRole("link")).toHaveTextContent("INV-9");
  });

  it("gives the struck list price strike and text-ink-500", () => {
    renderCard([withMargin({ unitPrice: 8, originalPrice: 10, lineTotal: 16, discount: 4 })]);
    const struck = within(screen.getByRole("table")).getByText("$10.00");
    expect(struck).toHaveClass("strike");
    expect(struck).toHaveClass("text-ink-500");
  });

  it("reads the discounted price to screen readers as List price $10.00, now $8.00", () => {
    renderCard([withMargin({ unitPrice: 8, originalPrice: 10, lineTotal: 16, discount: 4 })]);
    const cell = rowCells()[names().indexOf("Unit Price")];
    expect(cell).toHaveTextContent("List price $10.00, now $8.00");
    const hidden = Array.from(cell.querySelectorAll(".sr-only")).map((e) => e.textContent);
    expect(hidden).toEqual(["List price ", ", now "]);
  });

  it("does not add screen-reader text to an undiscounted price", () => {
    renderCard([withMargin()]);
    const cell = rowCells()[names().indexOf("Unit Price")];
    expect(cell.querySelector(".sr-only")).toBeNull();
    expect(cell).toHaveTextContent(/^\$2\.50$/);
  });

  it("keeps the date on one line in the body cell, not the header", () => {
    renderCard([withMargin()]);
    expect(rowCells()[0]).toHaveClass("whitespace-nowrap");
    expect(heads()[0].className).not.toMatch(/whitespace-nowrap/);
  });

  it("splits a boxes + pieces Qty into two unbreakable parts", () => {
    renderCard([withMargin({ qty: 48, boxes: 3, pieces: 12, unitsPerBox: 12 })]);
    const cell = rowCells()[names().indexOf("Qty")];
    const parts = Array.from(cell.querySelectorAll("span"));
    expect(parts).toHaveLength(2);
    for (const p of parts) expect(p).toHaveClass("whitespace-nowrap");
    expect(cell.textContent).toMatch(/\u00a0\+ /);
    expect(cell.textContent).toMatch(/\+ .*pcs/);
  });

  it("joins boxes and pieces with a non-breaking space before the +, a plain space after", () => {
    renderCard([withMargin({ qty: 48, boxes: 3, pieces: 12, unitsPerBox: 12 })]);
    const text = rowCells()[names().indexOf("Qty")].textContent ?? "";
    const plusAt = Array.from(text).flatMap((c, i) => (c === "+" ? [i] : []));
    expect(plusAt.length).toBeGreaterThan(0);
    for (const i of plusAt) {
      expect(text.charCodeAt(i - 1)).toBe(0x00a0);
      expect(text.charCodeAt(i + 1)).toBe(0x0020);
    }
    expect(text).toContain("\u00a0+ ");
  });

  it("lines the body cells up with the headers when Margin is absent", () => {
    renderCard([
      saleLine({
        orderId: "o1",
        orderNumber: "SO-77",
        invoiceNumber: "INV-9",
        lineTotal: 25,
        returnedQty: 3,
      }),
    ]);
    expect(names()).not.toContain("Margin");
    const cells = rowCells();
    expect(cells).toHaveLength(heads().length);
    const col = (n: string) => names().findIndex((x) => x === n);
    expect(col("Line Total")).toBe(4);
    expect(col("Returned")).toBe(6);
    expect(cells[col("Line Total")]).toHaveTextContent("$25.00");
    expect(cells[col("Returned")]).toHaveTextContent("3");
    expect(within(cells[col("Invoice\u00a0#")]).getByRole("link")).toHaveTextContent("INV-9");
    expect(within(cells[col("Order\u00a0#")]).getByRole("link")).toHaveTextContent("SO-77");
  });

  it("renders a plain Qty as one nowrap part", () => {
    renderCard([withMargin({ qty: 10 })]);
    const cell = rowCells()[names().indexOf("Qty")];
    const parts = cell.querySelectorAll("span");
    expect(parts).toHaveLength(1);
    expect(parts[0]).toHaveClass("whitespace-nowrap");
    expect(cell).toHaveTextContent("10");
  });
});
