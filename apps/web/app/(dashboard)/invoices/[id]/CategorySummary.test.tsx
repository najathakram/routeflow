import { render, screen } from "@testing-library/react";
import { CategorySummary } from "./CategorySummary";

/** W-1367 PR-2: the staff invoice page's "Summary by category" block, under the same reconcile guard as the section subtotals. */
const item = (id: string, productCategoryLabel: string | null, subtotal: number) => ({
  id,
  productCategoryLabel,
  subtotal,
});
const items = [item("a", "Snacks", 10.1), item("b", "Snacks", 4.9), item("c", null, 2.5)];

describe("CategorySummary", () => {
  it("prints one row per category when grouped and reconciled", () => {
    render(<CategorySummary items={items} lineGrouping="category" subtotal={17.5} />);
    expect(screen.getByText("Summary by category")).toBeTruthy();
    expect(screen.getByText("Snacks")).toBeTruthy();
    expect(screen.getByText("$15.00")).toBeTruthy();
    expect(screen.getByText("Other items")).toBeTruthy();
    expect(screen.getByText("$2.50")).toBeTruthy();
  });

  it("renders nothing when not reconciled or not grouped by category", () => {
    for (const [grouping, subtotal] of [
      ["category", 17.51],
      [null, 17.5],
      ["flat", 17.5],
    ] as const) {
      const { container } = render(
        <CategorySummary items={items} lineGrouping={grouping} subtotal={subtotal} />,
      );
      expect(container.textContent).toBe("");
    }
  });
});
