import { renderWithProviders as render, screen } from "@/test-utils/render";
import { CategorySummary } from "./CategorySummary";

jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(async () => ({ data: {} })) } }));

/** W-1367 PR-2/3: the staff invoice page's "Summary by category" block: the tenant switch, then the reconcile guard. */
const item = (id: string, productCategoryLabel: string | null, subtotal: number) => ({
  id,
  productCategoryLabel,
  subtotal,
});
const items = [item("a", "Snacks", 10.1), item("b", "Snacks", 4.9), item("c", null, 2.5)];
const invoice = (over: Record<string, unknown> = {}) => ({
  items,
  lineGrouping: "category",
  subtotal: 17.5,
  showCategorySummary: true,
  ...over,
});

describe("CategorySummary", () => {
  it("prints one row per category when the switch is on, grouped and reconciled", () => {
    render(<CategorySummary invoice={invoice()} />);
    expect(screen.getByText("Summary by category")).toBeTruthy();
    expect(screen.getByText("Snacks")).toBeTruthy();
    expect(screen.getByText("$15.00")).toBeTruthy();
    expect(screen.getByText("Other items")).toBeTruthy();
    expect(screen.getByText("$2.50")).toBeTruthy();
  });

  it("prints nothing when the switch is off or absent (the default)", () => {
    for (const over of [{ showCategorySummary: false }, { showCategorySummary: undefined }]) {
      const { container } = render(<CategorySummary invoice={invoice(over)} />);
      expect(container.textContent).toBe("");
    }
  });

  it("prints nothing when not reconciled, not grouped, or there is no invoice yet", () => {
    for (const over of [{ subtotal: 17.51 }, { lineGrouping: null }, { lineGrouping: "flat" }]) {
      const { container } = render(<CategorySummary invoice={invoice(over)} />);
      expect(container.textContent).toBe("");
    }
    expect(render(<CategorySummary invoice={null} />).container.textContent).toBe("");
  });
});
