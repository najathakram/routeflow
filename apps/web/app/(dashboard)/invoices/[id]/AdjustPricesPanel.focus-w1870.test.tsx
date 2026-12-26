/**
 * W-1870 PR-8: "Adjust prices" opens at the bottom of the invoice, below the fold (panel top 938 vs a 900 px
 * viewport; 1301 vs 844 on a phone) and focus stayed on the trigger. On open the panel scrolls itself into view
 * (block "nearest", the house pattern) and focus moves to its first price field.
 */
import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AdjustPricesPanel } from "./AdjustPricesPanel";

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn(), dismiss: jest.fn() }),
}));

const invoice: any = {
  id: "inv-1",
  customer: { businessName: "Acme Foods" },
  items: [
    { id: "l1", description: "Widget", qty: 1, unitPrice: 50 },
    { id: "l2", description: "Gadget", qty: 2, unitPrice: 5 },
  ],
};

describe("AdjustPricesPanel: opens in view with focus inside (W-1870 PR-8)", () => {
  const original = Element.prototype.scrollIntoView;
  const scrollIntoView = jest.fn();
  beforeEach(() => {
    scrollIntoView.mockClear();
    Element.prototype.scrollIntoView = scrollIntoView;
  });
  afterAll(() => {
    Element.prototype.scrollIntoView = original;
  });

  function mount() {
    return render(
      <QueryClientProvider client={new QueryClient()}>
        <AdjustPricesPanel invoice={invoice} onClose={jest.fn()} />
      </QueryClientProvider>,
    );
  }

  it("scrolls the panel into view with block nearest", () => {
    mount();
    expect(scrollIntoView).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest" }));
  });

  it("moves focus to the first price field", () => {
    mount();
    const first = screen.getAllByRole("spinbutton")[0];
    expect(first).toHaveFocus();
  });
});
