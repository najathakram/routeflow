import { render, screen, within } from "@testing-library/react";
import { CategorySummary } from "./CategorySummary";

/** W-2719: the staff invoice page's "Total by product" rows, under the lines and never printed. */
const line = (id: string, variant: string | null, qty: number) => ({
  id,
  subtotal: 1,
  qty: String(qty),
  boxes: null,
  pieces: null,
  productId: id,
  product: {
    id,
    name: variant ?? `Acme ${id}`,
    unit: "each",
    unitsPerBox: null,
    parentProductId: variant ? "fam" : null,
    parent: variant ? { name: "Acme Pod" } : null,
  },
});

describe("Total by product on a sent invoice", () => {
  it("shows one row for two flavors, with the sum, and stays off paper", () => {
    render(<CategorySummary invoice={{ items: [line("a", "Mango", 12), line("b", "Mint", 8)] }} />);
    const block = screen.getByRole("region", { name: "Total by product" });
    expect(within(block).getAllByRole("listitem")).toHaveLength(1);
    expect(block).toHaveTextContent("Acme Pod20 pcs");
    expect(block.className).toContain("print:hidden");
  });

  it("shows nothing when the business has the invoices place off", () => {
    const items = [line("a", "Mango", 12), line("b", "Mint", 8)];
    const { container } = render(<CategorySummary invoice={{ showProductTotals: false, items }} />);
    expect(container.textContent).toBe("");
  });

  it("shows nothing for an invoice of single products", () => {
    const { container } = render(
      <CategorySummary invoice={{ items: [line("a", null, 1), line("b", null, 2)] }} />,
    );
    expect(container.textContent).toBe("");
  });
});
