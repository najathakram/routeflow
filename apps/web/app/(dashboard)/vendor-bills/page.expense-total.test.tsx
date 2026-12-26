import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import ExpensesPage from "./page";

/** W-2953: the expense total is the server's figure for the whole filter, never this page's rows. */

let mockQuery = "tab=other";
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams(mockQuery),
}));
jest.mock("@/lib/page-title-context", () => ({
  usePageTitle: () => ({ setTitle: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));

const mockUseExpenses = jest.fn();
jest.mock("@/lib/api/finance", () => ({
  ...jest.requireActual("@/lib/api/finance"),
  useExpenses: (...a: unknown[]) => mockUseExpenses(...a),
}));

const rows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `e${i}`, amount: 10, date: "2026-03-10" }));

function show(page: number, meta: object | undefined, isLoading = false) {
  mockQuery = `tab=other&page=${page}`;
  window.history.replaceState({}, "", `/vendor-bills?${mockQuery}`);
  mockUseExpenses.mockReturnValue({
    data: meta && { data: rows(page === 1 ? 25 : 2), meta: { page, limit: 25, ...meta } },
    isLoading,
  });
  renderWithProviders(<ExpensesPage />);
}

describe("Other expenses total (W-2953)", () => {
  it.each([1, 2])("shows the whole filter's total on page %i", (page) => {
    show(page, { total: 27, totalPages: 2, totalAmount: 270 });
    expect(screen.getByText("27 expenses · $270.00 total")).toBeInTheDocument();
  });

  it("shows the count with no figure when the answer carries no total", () => {
    show(1, { total: 27, totalPages: 2 });
    expect(screen.getByText("27 expenses")).toBeInTheDocument();
    expect(screen.queryByText(/\$[\d,.]+ total/)).not.toBeInTheDocument();
  });

  it.each([true, false])("shows no figure with no answer (loading: %s)", (loading) => {
    show(1, undefined, loading);
    expect(screen.queryByText(/expenses ·|\$[\d,.]+ total/)).not.toBeInTheDocument();
  });
});
