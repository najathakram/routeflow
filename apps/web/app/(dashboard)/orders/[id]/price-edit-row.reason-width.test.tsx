import { renderWithProviders, screen } from "@/test-utils/render";
import { PriceEditRow } from "./price-edit-row";

/**
 * W-2483: at 390 px the reason box was squeezed to a sliver beside the price, amount-off and badge
 * boxes (`min-w-0 flex-1` never wraps). jsdom cannot measure layout, so pin the class that makes the
 * flex line break first: a 10rem minimum (`min-w-40`), never `min-w-0`.
 */
function renderRow({ isSpecial, reason }: { isSpecial: boolean; reason: string }) {
  renderWithProviders(
    <PriceEditRow
      unitWord="case"
      basePrice={12}
      unitPrice={9}
      originalUnitPrice={10}
      overrideReason={reason}
      onPriceChange={() => {}}
      onAmountOffRefused={() => {}}
      onReasonChange={() => {}}
      isSpecial={isSpecial}
    />,
  );
}

function expectWrapsBeforeSliver(box: HTMLElement) {
  expect(box).toHaveClass("min-w-40");
  expect(box).toHaveClass("flex-1");
  expect(box).not.toHaveClass("min-w-0");
}

describe("PriceEditRow: reason box width at phone size", () => {
  it("an optional reason (overridden price) keeps a 10rem minimum", () => {
    renderRow({ isSpecial: false, reason: "" });
    expectWrapsBeforeSliver(screen.getByPlaceholderText("reason (optional)"));
  });

  it("a required and missing reason (special price changed) keeps a 10rem minimum", () => {
    renderRow({ isSpecial: true, reason: "" });
    expectWrapsBeforeSliver(screen.getByPlaceholderText("reason (required)"));
  });
});
