import { renderWithProviders as render, screen, waitFor, within } from "@/test-utils/render";
import { CategorySummary } from "./CategorySummary";

let mockRole = "OPERATOR";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { role: mockRole } }),
}));
let mockPlaces: string[] | undefined;
let mockLines: string[] | undefined;
const mockGet = jest.fn(async () => ({
  data: { productTotalsPlaces: mockPlaces, productLineNames: mockLines },
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: () => mockGet() } }));
beforeEach(() => {
  mockPlaces = mockLines = undefined;
  mockGet.mockClear();
});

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
  it("shows one row for two flavors, with the sum, and stays off paper", async () => {
    render(<CategorySummary invoice={{ items: [line("a", "Mango", 12), line("b", "Mint", 8)] }} />);
    const block = await screen.findByRole("region", { name: "Total by product" });
    expect(within(block).getAllByRole("listitem")).toHaveLength(1);
    expect(block).toHaveTextContent("Acme Pod20 pcs");
    expect(block.className).toContain("print:hidden");
  });

  it("two flavors with no parent are one row, by the name before the dash", async () => {
    const mint = line("ACME POD 30K 5-CT - MINT", null, 10);
    const mango = line("ACME POD 30K 5-CT - MANGO", null, 15);
    [mint, mango].forEach((l) => (l.product.name = l.id));
    const { unmount } = render(<CategorySummary invoice={{ items: [mint, mango] }} />);
    const block = await screen.findByRole("region", { name: "Total by product" });
    expect(within(block).getAllByRole("listitem")).toHaveLength(1);
    expect(block).toHaveTextContent("ACME POD 30K 5-CT25 pcs");
    unmount();
    // a product that was not read is unknown, never one of the "Other lines"
    const unread = { ...line("x", null, 1), product: null };
    const { container } = render(<CategorySummary invoice={{ items: [mint, mango, unread] }} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe("");
  });

  it("flavors with no dash are one row once their product line is picked", async () => {
    const items = ["Mango", "Lime"].map((f, i) => line(`Acme Kit 30K ${f} 5-CT`, null, 10 + i));
    items.forEach((l) => (l.product.name = l.id));
    const { container, unmount } = render(<CategorySummary invoice={{ items }} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe("");
    unmount();
    mockLines = ["Acme Kit 30K"];
    render(<CategorySummary invoice={{ items }} />);
    const block = await screen.findByRole("region", { name: "Total by product" });
    expect(within(block).getAllByRole("listitem")).toHaveLength(1);
    expect(block).toHaveTextContent("Acme Kit 30K 5CT21 pcs");
  });

  it("a row with no total says why under the list; a Qty row needs no reason", async () => {
    const WHY =
      "Where a product shows lines, its quantities can't be added up safely. Count them from the lines above.";
    const sold = (id: string, qty: number, unitsPerBox: number) => {
      const l = line(id, id, qty);
      return { ...l, unitsPerBox, product: { ...l.product, unitsPerBox: 5 } };
    };
    const { unmount } = render(
      <CategorySummary invoice={{ items: [sold("a", 3, 10), sold("b", 5, 10)] }} />,
    );
    const block = await screen.findByRole("region", { name: "Total by product" });
    expect(block).toHaveTextContent("Acme Pod2 lines");
    expect(block).toHaveTextContent(WHY);
    unmount();
    render(<CategorySummary invoice={{ items: [sold("a", 3, 1), sold("b", 5, 1)] }} />);
    expect(await screen.findByText("Qty 8")).toBeInTheDocument();
    expect(screen.queryByText(WHY)).not.toBeInTheDocument();
  });

  it("shows nothing when the business has the invoices place off", async () => {
    mockPlaces = ["orders"];
    const items = [line("a", "Mango", 12), line("b", "Mint", 8)];
    const { container } = render(<CategorySummary invoice={{ items }} />);
    await waitFor(() => expect(mockGet).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(container.textContent).toBe("");
  });

  it("a signed-in customer sees no block and asks for no settings", async () => {
    mockRole = "CUSTOMER";
    const items = [line("a", "Mango", 12), line("b", "Mint", 8)];
    const { container } = render(<CategorySummary invoice={{ items }} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.textContent).toBe("");
    expect(mockGet).not.toHaveBeenCalled();
    mockRole = "OPERATOR";
  });

  it("shows nothing for an invoice of single products", () => {
    const { container } = render(
      <CategorySummary invoice={{ items: [line("a", null, 1), line("b", null, 2)] }} />,
    );
    expect(container.textContent).toBe("");
  });
});
