import * as React from "react";
import { fireEvent, waitFor } from "@testing-library/react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import MovementsPage from "./page";

/**
 * W-3464: the page shows the stock after a movement and its reason, and a count's rows are found by the server.
 * `apiClient` is the only stand-in: it answers like the list endpoint (filter, newest first, page).
 */
let mockSearch = "";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(mockSearch),
  usePathname: () => "/inventory/movements",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/products", () => ({ useProducts: () => ({ data: { data: [] } }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "TENANT_ADMIN" } }),
}));
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { get: (...a: unknown[]) => mockGet(...a) } }));
jest.mock("@/lib/export", () => ({
  ...jest.requireActual("@/lib/export"),
  downloadCsvBlob: jest.fn(),
}));

type Row = Record<string, unknown> & { id: string; reference: string | null };
const row = (id: string, over: Record<string, unknown> = {}): Row => ({
  id,
  type: "ADJUSTMENT",
  quantity: "-5",
  unitCost: null,
  stockAfter: null,
  reason: null,
  reasonNote: null,
  notes: null,
  createdAt: "2026-11-05T15:00:00.000Z",
  product: { id: `prod-${id}`, name: `Item ${id}`, sku: null, unit: "each" },
  ...over,
  reference: (over.reference as string) ?? null,
});

/** Newest first, as the server returns them. */
let stored: Row[] = [];
beforeEach(() => {
  mockSearch = "";
  mockGet.mockReset();
  mockGet.mockImplementation(async (url: string, opts: { params: Record<string, any> }) => {
    if (url.endsWith("export.csv")) return { data: new Blob(["a\r\n"]) };
    const { reference, page = 1, limit = 50 } = opts.params;
    const hit = stored.filter((r) => !reference || r.reference === reference);
    return {
      data: {
        data: hit.slice((page - 1) * limit, page * limit),
        meta: { total: hit.length, page, limit, totalPages: Math.ceil(hit.length / limit) },
      },
    };
  });
});

const cell = async (id: string, column: string) => {
  const tr = (await screen.findByText(`Item ${id}`)).closest("tr") as HTMLElement;
  const at = screen.getAllByRole("columnheader").findIndex((h) => h.textContent === column);
  expect(at).toBeGreaterThanOrEqual(0);
  return within(tr).getAllByRole("cell")[at];
};

describe("Stock movements: stock after and reason (W-3464)", () => {
  it("-5, damaged, note wet, 95 left: reads 95 and Damaged: wet", async () => {
    stored = [row("a", { stockAfter: "95", reason: "DAMAGED", reasonNote: "wet" })];
    renderWithProviders(<MovementsPage />);
    expect(await cell("a", "Stock after")).toHaveTextContent(/^95$/);
    expect(await cell("a", "Reason")).toHaveTextContent(/^Damaged: wet$/);
  });

  it("nothing left is 0; an old row without the figure is a dash, never 0", async () => {
    stored = [row("zero", { stockAfter: "0" }), row("old")];
    renderWithProviders(<MovementsPage />);
    expect(await cell("zero", "Stock after")).toHaveTextContent(/^0$/);
    expect(await cell("old", "Stock after")).toHaveTextContent(/^—$/);
    expect(await cell("old", "Reason")).toHaveTextContent(/^—$/);
  });

  it("below zero, part pieces, and a reason without a note", async () => {
    stored = [
      row("minus", { stockAfter: "-3", reason: "THEFT" }),
      row("part", { stockAfter: "12.500", reason: "COUNT_CORRECTION" }),
    ];
    renderWithProviders(<MovementsPage />);
    expect(await cell("minus", "Stock after")).toHaveTextContent(/^-3$/);
    expect(await cell("minus", "Reason")).toHaveTextContent(/^Theft or loss$/);
    expect(await cell("part", "Stock after")).toHaveTextContent(/^12.5$/);
    expect(await cell("part", "Reason")).toHaveTextContent(/^Count correction$/);
  });
});

describe("Stock movements opened from a count (W-3464)", () => {
  const COUNT = "STOCK_COUNT-1";
  const newer = Array.from({ length: 500 }, (_, i) => row(`n${i}`));

  it("shows the count's 3 rows when 500 newer movements exist", async () => {
    mockSearch = `reference=${COUNT}`;
    stored = [...newer, ...["x", "y", "z"].map((id) => row(id, { reference: COUNT }))];
    renderWithProviders(<MovementsPage />);
    for (const id of ["x", "y", "z"]) expect(await screen.findByText(`Item ${id}`)).toBeVisible();
    expect(screen.getAllByRole("link", { name: /^Item / })).toHaveLength(3);
    expect(screen.getByText("3 records")).toBeInTheDocument();
  });

  it("a count of more than one page keeps its pages", async () => {
    mockSearch = `reference=${COUNT}&page=2`;
    stored = Array.from({ length: 60 }, (_, i) => row(`c${i}`, { reference: COUNT }));
    renderWithProviders(<MovementsPage />);
    expect(await screen.findByText("Item c59")).toBeInTheDocument();
    expect(screen.getAllByRole("link", { name: /^Item / })).toHaveLength(10);
    expect(screen.getByText("Page 2 of 2")).toBeInTheDocument();
  });

  it("Export asks for the same count", async () => {
    mockSearch = `reference=${COUNT}`;
    stored = [row("x", { reference: COUNT })];
    renderWithProviders(<MovementsPage />);
    await screen.findByText("Item x");
    fireEvent.click(screen.getByRole("button", { name: "Export" }));
    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith(
        "/inventory/movements/export.csv",
        expect.objectContaining({ params: expect.objectContaining({ reference: COUNT }) }),
      ),
    );
  });
});
