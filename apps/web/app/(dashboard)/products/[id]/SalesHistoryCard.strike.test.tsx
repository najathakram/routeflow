import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { createTestQueryClient } from "@/test-utils/render";
import { insightsOf, linesOf, saleLine } from "@/test-utils/product-sales-fixtures";
import { SalesHistoryCard } from "./SalesHistoryCard";

/**
 * SA-1077 (W-1093): the product page's sales card strikes the list price only on a line sold BELOW it. A line sold above its
 * list (a tier above Retail, or a staff upsell) never shows the lower list price: `isAboveListLine` is the one rule.
 */
const line = (id: string, unitPrice: number, originalPrice: number | null, overridden: boolean) =>
  saleLine({
    lineId: `l-${id}`,
    invoiceId: `inv-${id}`,
    invoiceNumber: `INV-${id}`,
    customerId: `c-${id}`,
    customerName: `Buyer ${id}`,
    qty: 1,
    unitPrice,
    lineTotal: unitPrice,
    originalPrice,
    overridden,
  });

const mockInsights = jest.fn();
const mockLines = jest.fn();
jest.mock("@/lib/api/product-insights", () => ({
  useProductInsights: (...a: unknown[]) => mockInsights(...a),
  useProductSalesLines: (...a: unknown[]) => mockLines(...a),
}));

beforeEach(() => {
  mockInsights.mockReturnValue(
    insightsOf({ invoicedQtyPieces: 4, netQtyPieces: 4, lineNet: 45, buyers: 4 }),
  );
  mockLines.mockReturnValue(
    linesOf([
      line("above", 12, 10, true),
      line("below", 8, 10, true),
      line("upsell", 15, 10, true),
      line("plain", 10, null, false),
    ]),
  );
});

const rowOf = (name: string) => screen.getByText(name).closest("tr")!;

function renderCard() {
  return render(
    <QueryClientProvider client={createTestQueryClient()}>
      <SalesHistoryCard productId="p1" />
    </QueryClientProvider>,
  );
}

describe("SalesHistoryCard: the list price strikes only below list (SA-1077)", () => {
  it("a SPECIAL tier line at 12 on a list of 10 shows $12.00 and no struck $10.00", () => {
    renderCard();
    const row = rowOf("Buyer above");
    expect(within(row).queryByText("$10.00")).toBeNull();
    expect(row.querySelector(".strike")).toBeNull();
    expect(within(row).getAllByText("$12.00").length).toBeGreaterThan(0);
  });

  it("a staff upsell at 15 on a list of 10 never strikes the list either", () => {
    renderCard();
    expect(rowOf("Buyer upsell").querySelector(".strike")).toBeNull();
  });

  it("guard: a line at 8 on a list of 10 still strikes the $10.00", () => {
    renderCard();
    const struck = rowOf("Buyer below").querySelector(".strike");
    expect(struck).toHaveTextContent("$10.00");
  });

  it("guard: a plain line has no strike", () => {
    renderCard();
    expect(rowOf("Buyer plain").querySelector(".strike")).toBeNull();
  });
});
