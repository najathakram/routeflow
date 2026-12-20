import * as React from "react";
import { act, fireEvent } from "@testing-library/react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import MovementsPage from "./page";
import { viewAsZone } from "@/test-utils/viewer-zone";

viewAsZone("America/Chicago");

// W-2440: a chosen day (stored at exactly 00:00:00.000Z) prints as that day; rows that move no pieces say so;
// the table sits in the shared scroller.
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/inventory/movements",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }) },
}));
jest.mock("@/lib/hooks/useUrlPage", () => ({
  useUrlPage: () => [1, jest.fn()],
  useClampPage: jest.fn(),
}));
jest.mock("@/lib/api/products", () => ({ useProducts: () => ({ data: { data: [] } }) }));
jest.mock("./_components/MovementsExportButton", () => ({ MovementsExportButton: () => null }));

const product = { id: "p1", name: "Acme Soda", sku: "SODA-1", unit: "each" };
const row = (id: string, over: Record<string, unknown>) => ({
  id,
  type: "PURCHASE",
  quantity: 10,
  unitCost: "1.5",
  costValue: null,
  createdAt: "2026-11-05T15:00:00.000Z",
  notes: null,
  reference: id,
  product,
  ...over,
});
let mockRows: Array<Record<string, unknown>> = [];
let mockMeta: Record<string, unknown> = {};
jest.mock("@/lib/api/inventory", () => ({
  useStockMovements: () => ({
    isLoading: false,
    data: {
      data: mockRows,
      meta: { total: mockRows.length, page: 1, limit: 50, totalPages: 1 },
      ...mockMeta,
    },
  }),
}));

const rowOf = (ref: string) => screen.getByText(ref).closest("tr") as HTMLElement;
const cells = (tr: HTMLElement) => within(tr).getAllByRole("cell");

beforeEach(() => {
  mockMeta = {};
  mockRows = [];
});

describe("Stock movements dates (W-2440)", () => {
  it("a chosen day reads as that day with no time; a real moment keeps local date and time", () => {
    mockRows = [
      row("chosen", { effectiveAt: "2026-11-01T00:00:00.000Z" }),
      row("sale", { type: "SALE", quantity: -3, effectiveAt: "2026-11-04T02:30:00.000Z" }),
      row("old", { effectiveAt: null, createdAt: "2026-11-04T02:30:00.000Z" }),
    ];
    renderWithProviders(<MovementsPage />);
    expect(cells(rowOf("chosen"))[0]).toHaveTextContent(/^Nov 1, 2026$/);
    expect(cells(rowOf("sale"))[0]).toHaveTextContent(/^Nov 3, 2026, 08:30 PM$/);
    expect(cells(rowOf("old"))[0]).toHaveTextContent(/^Nov 3, 2026, 08:30 PM$/);
  });
});

describe("Stock movements rows that move no pieces (W-2440)", () => {
  it("quantity 0 shows a dash in muted text, not +0.000", () => {
    mockRows = [row("upd", { type: "COST_BASIS", quantity: 0, unitCost: "2.5" })];
    renderWithProviders(<MovementsPage />);
    const qty = cells(rowOf("upd"))[3];
    expect(qty).toHaveTextContent(/^—$/);
    expect(qty.className).toContain("text-navy/70");
    expect(qty.className).not.toContain("text-success");
    expect(qty.className).not.toContain("text-danger");
    expect(screen.queryByText(/\+0\.000/)).toBeNull();
  });

  it("a normal + and - row keep their text and colour", () => {
    mockRows = [row("in", { quantity: 10 }), row("out", { type: "SALE", quantity: -3 })];
    renderWithProviders(<MovementsPage />);
    expect(cells(rowOf("in"))[3]).toHaveTextContent("+10.000 each");
    expect(cells(rowOf("in"))[3].className).toContain("text-success");
    expect(cells(rowOf("out"))[3]).toHaveTextContent("-3.000 each");
    expect(cells(rowOf("out"))[3].className).toContain("text-danger");
  });

  it("a purchase charge shows its money and what it did to stock value", () => {
    mockRows = [
      row("chg", { type: "LANDED_COST", quantity: 0, unitCost: null, costValue: "120.5" }),
    ];
    renderWithProviders(<MovementsPage />);
    const cost = cells(rowOf("chg"))[4];
    expect(cost).toHaveTextContent("$120.50");
    const note = within(cost).getByText("added to stock value");
    expect(note.className).toContain("text-xs");
    expect(note.className).toContain("text-navy/70");
  });

  it("a reversal shows the absolute money and 'taken off stock value'", () => {
    mockRows = [
      row("rev", { type: "LANDED_COST", quantity: 0, unitCost: null, costValue: "-120.5" }),
    ];
    renderWithProviders(<MovementsPage />);
    const cost = cells(rowOf("rev"))[4];
    expect(cost).toHaveTextContent("$120.50");
    expect(cost).not.toHaveTextContent("-");
    expect(within(cost).getByText("taken off stock value")).toBeInTheDocument();
  });

  it("a purchase charge with cost hidden shows the hidden-cost mark and no money", () => {
    mockRows = [row("hid", { type: "LANDED_COST", quantity: 0, unitCost: null, costValue: null })];
    mockMeta = { costVisible: false };
    renderWithProviders(<MovementsPage />);
    const cost = cells(rowOf("hid"))[4];
    expect(within(cost).getByText("Cost hidden")).toBeInTheDocument();
    expect(cost).not.toHaveTextContent("stock value");
  });

  it("a purchase charge with no cost and not hidden shows a dash", () => {
    mockRows = [row("nul", { type: "LANDED_COST", quantity: 0, unitCost: null, costValue: null })];
    renderWithProviders(<MovementsPage />);
    expect(cells(rowOf("nul"))[4]).toHaveTextContent(/^—$/);
  });

  it("a cost update keeps its per-unit cost", () => {
    mockRows = [row("upd", { type: "COST_BASIS", quantity: 0, unitCost: "2.5" })];
    renderWithProviders(<MovementsPage />);
    expect(cells(rowOf("upd"))[4]).toHaveTextContent("$2.5000");
  });
});

describe("Stock movements table scroller (W-2440)", () => {
  it("sits in the shared scroller, a named region once it overflows", () => {
    mockRows = [row("a", {})];
    const { container } = renderWithProviders(<MovementsPage />);
    const table = container.querySelector("table") as HTMLElement;
    const scroller = table.parentElement as HTMLElement;
    expect(scroller.className).toContain("overflow-x-auto");
    expect(scroller.parentElement?.className).not.toContain("overflow-hidden");
    expect(scroller.parentElement?.className).toContain("rounded-xl");
    act(() => {
      Object.defineProperty(scroller, "scrollWidth", { configurable: true, value: 900 });
      Object.defineProperty(scroller, "clientWidth", { configurable: true, value: 390 });
      fireEvent.scroll(scroller);
    });
    expect(screen.getByRole("region", { name: "Stock movements" })).toBe(scroller);
  });

  it("does not clip the scroller's focus ring: outer box not overflow-hidden, scroller rounded", () => {
    mockRows = [row("a", {})];
    const { container } = renderWithProviders(<MovementsPage />);
    const scroller = (container.querySelector("table") as HTMLElement).parentElement as HTMLElement;
    expect(scroller.parentElement?.className).not.toMatch(/overflow-hidden/);
    expect(scroller.className).toMatch(/rounded-\[15px\]/);
  });
});
