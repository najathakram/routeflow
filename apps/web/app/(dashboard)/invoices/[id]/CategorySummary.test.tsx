import { render, screen } from "@testing-library/react";
import { CategorySummary } from "./CategorySummary";

/** W-1367 PR-2: the staff invoice page's "Summary by category" block (rows come from invoiceCategorySummary). */
describe("CategorySummary", () => {
  it("prints one row per category with its total", () => {
    render(
      <CategorySummary
        rows={[
          { title: "Snacks", total: 15 },
          { title: "Other items", total: 2.5 },
        ]}
      />,
    );
    expect(screen.getByText("Summary by category")).toBeTruthy();
    expect(screen.getByText("Snacks")).toBeTruthy();
    expect(screen.getByText("$15.00")).toBeTruthy();
    expect(screen.getByText("Other items")).toBeTruthy();
    expect(screen.getByText("$2.50")).toBeTruthy();
  });

  it("renders nothing when there are no rows (not reconciled, ungrouped or one category)", () => {
    const { container } = render(<CategorySummary rows={null} />);
    expect(container.textContent).toBe("");
  });
});
