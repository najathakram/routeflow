import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { PriceEditRow } from "./price-edit-row";

/**
 * W-2470: the override notes beside the price input use readable colours. The Upsell note is
 * emerald-700 (not 600), and the struck "was" amount uses the shared `.strike` class, not a bare
 * `line-through` utility.
 */
function Harness({ price }: { price: number }) {
  return (
    <PriceEditRow
      unitWord="case"
      basePrice={12}
      unitPrice={price}
      originalUnitPrice={price}
      onPriceChange={() => {}}
      onAmountOffRefused={() => {}}
      onReasonChange={() => {}}
    />
  );
}

describe("PriceEditRow: override note contrast (W-2470)", () => {
  it("a below-base price shows the was-amount with the shared strike class, no line-through utility", () => {
    renderWithProviders(<Harness price={9} />);
    const was = screen.getByText("$12.00");
    expect(was).toHaveClass("strike");
    expect(was).not.toHaveClass("line-through");
  });

  it("the was label wrapper uses text-ink-500, not the low-contrast text-navy/50", () => {
    renderWithProviders(<Harness price={9} />);
    const wrapper = screen.getByText("$12.00").parentElement as HTMLElement;
    expect(wrapper).toHaveTextContent(/^was\s*\$12\.00$/);
    expect(wrapper).toHaveClass("text-ink-500");
    expect(wrapper).not.toHaveClass("text-navy/50");
  });

  it("an upsell price shows the note in emerald-700", () => {
    renderWithProviders(<Harness price={15} />);
    const note = screen.getByText("Upsell +$3.00");
    expect(note).toHaveClass("text-emerald-700");
    expect(note).not.toHaveClass("text-emerald-600");
  });
});
