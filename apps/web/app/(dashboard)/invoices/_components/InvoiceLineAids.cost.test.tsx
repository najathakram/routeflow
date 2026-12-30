import * as React from "react";
import { render, screen } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import { InvoiceLineCost } from "./InvoiceLineAids";

/** W-1870 PR-9 (owner Q2 "Remove it"): the cost follows the page's one eye; no line has its own. */

jest.mock("@/lib/api/cost-history", () => ({
  useCostHistory: () => ({ data: [], isLoading: false }),
}));

const item = { key: "k1", productId: "p1", unitPrice: 20, avgCost: 1.5, unitsPerBox: 12 };
const props = { item, floor: 0.15, acked: false, onSetToFloor: jest.fn(), onSellAnyway: jest.fn() };

describe("InvoiceLineCost costShown", () => {
  it("false: no cost text and no eye", () => {
    render(<InvoiceLineCost {...props} costShown={false} />);
    expect(screen.queryByText(/^cost \$/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /(show|hide) cost/i })).toBeNull();
  });

  it("true: the cost text, no eye either way", () => {
    render(<InvoiceLineCost {...props} costShown />);
    expect(screen.getByText(/^cost \$18.00/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /(show|hide) cost/i })).toBeNull();
  });

  it("false and below the floor: the warning and its actions still show", () => {
    render(<InvoiceLineCost {...props} item={{ ...item, unitPrice: 1 }} costShown={false} />);
    expect(screen.getByRole("button", { name: /^Set to floor/ })).toBeVisible();
    expect(screen.queryByText(/^cost \$/)).not.toBeInTheDocument();
  });

  it("PR-10 F12: a revealed cue scrolls clear of the sticky bar (scroll margin = the bar's height variable)", () => {
    const { container } = render(<InvoiceLineCost {...props} costShown />);
    expect(container.firstElementChild!.className).toContain("scroll-mb-[var(--invoice-bar-h");
  });

  it.each([
    ["New sale (costShown)", { costShown: true }],
    ["Edit", {}],
  ])(
    "PR-10 F12: %s: below-floor lines on load, or cost data arriving later, never scroll",
    (_n, mode) => {
      const spy = jest.fn();
      Element.prototype.scrollIntoView = spy;
      const ui = (avgCost: number) => (
        <InvoiceLineCost {...props} item={{ ...item, unitPrice: 1, avgCost }} {...mode} />
      );
      const { rerender } = render(ui(1.5));
      rerender(ui(1.6));
      expect(spy).not.toHaveBeenCalled();
    },
  );

  it("PR-10 F12: a price edit that makes the cue appear scrolls once, and only once", () => {
    const spy = jest.fn();
    Element.prototype.scrollIntoView = spy;
    const ui = (unitPrice: number) => (
      <InvoiceLineCost {...props} item={{ ...item, unitPrice }} costShown />
    );
    const { rerender } = render(ui(30));
    rerender(ui(1));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ block: "nearest" });
    rerender(ui(1.1));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("Edit: hidden with the page, shown with it, 44px wide targets on a phone", () => {
    const { container, unmount } = render(
      <CostPage>
        <InvoiceLineCost {...props} />
      </CostPage>,
    );
    expect(container.innerHTML).not.toContain("18.00");
    expect(container.firstElementChild!.className).toContain("max-md:[&_button]:min-w-11");
    unmount();
    render(
      <CostPage start="shown">
        <InvoiceLineCost {...props} />
      </CostPage>,
    );
    expect(screen.getByText(/^cost \$18.00/)).toBeVisible();
  });
});
