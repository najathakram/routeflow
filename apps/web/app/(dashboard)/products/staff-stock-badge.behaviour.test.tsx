import * as React from "react";
import { render, screen } from "@testing-library/react";
import { ProductStatusBadge, getProductStatus } from "./_components/product-status";
import { ProductHeaderLine } from "./[id]/ProductHeaderLine";

/**
 * Inventory W0 / S1 - the staff stock badge at 0, negative and fractional stock, asserted on what is
 * RENDERED. Replaces the source-scraping `stock-badge-count.static.test.ts` (L-205: a test that greps
 * source proves a string is absent from a file, not that the screen is right) - that test is listed
 * for removal in a follow-up, not edited here.
 *
 * owner ruling 2026-12-08: Switch to red, overturns Row 330b: an empty or oversold product reads "Out of stock"
 * in the danger tone (OB-9, F029); a negative count keeps "· N oversold" and never shows a minus. The header
 * line below still shows the real count.
 */
const CASES: Array<[number, string]> = [
  [0, "0 in stock"],
  [-2, "0 in stock · 2 oversold"],
  [0.5, "0.5 in stock"],
];

describe("S1: staff stock badge reads Out of stock in red at zero or below", () => {
  // 0.5 is above zero, so the badge is "Low stock" (amber); the count itself is on the
  // header line below.
  const BADGE: Array<[number, string, string]> = [
    [0, "Out of stock", "bg-danger-bg"],
    [-2, "Out of stock · 2 oversold", "bg-danger-bg"],
    [0.5, "Low stock", "bg-warning-bg"],
  ];
  it.each(BADGE)("ProductStatusBadge at stock %s says %p", (stock, copy, tone) => {
    const status = getProductStatus({ isActive: true, currentStock: stock });
    render(<ProductStatusBadge status={status} currentStock={stock} />);
    const badge = screen.getByText(copy).closest("span") as HTMLElement;
    expect(badge.className).toContain(tone);
  });

  it.each(CASES)("the product header line at stock %s says %p", (stock, copy) => {
    render(
      <ProductHeaderLine product={{ sku: "ACME-1", category: "Acme" }} currentStock={stock} />,
    );
    expect(screen.getByText(copy)).toBeInTheDocument();
  });
});
