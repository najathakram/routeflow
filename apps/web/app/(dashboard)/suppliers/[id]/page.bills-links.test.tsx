import * as React from "react";
import { screen, renderWithProviders } from "@/test-utils/render";
import SupplierDetailPage from "./page";

/**
 * W-2214 B (and B1677). Supplier-page bill rows open the bill, "See all bills" opens the supplier's filtered
 * list, and the header money and open-bill count are the statement's and per-status counts', not a 50-row sum.
 */

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "s1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
  usePathname: () => "/suppliers/s1",
}));
jest.mock("@/lib/api/suppliers", () => ({
  useSupplier: () => ({
    data: { id: "s1", name: "Acme Foods", isActive: true },
    isLoading: false,
    isError: false,
  }),
  useUpdateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeactivateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

const bill = {
  id: "b1",
  billNumber: "BILL-1",
  status: "RECEIVED",
  billDate: "2026-11-01T00:00:00.000Z",
  totalOwed: 100,
  totalPaid: 0,
  notes: null,
};
// 120 bills in all; 37 of them open (RECEIVED 30, PARTIAL 5, OVERDUE 2, DRAFT 0). Only 1 comes back in the table read.
const OPEN_BY_STATUS: Record<string, number> = { RECEIVED: 30, PARTIAL: 5, OVERDUE: 2, DRAFT: 0 };
jest.mock("@/lib/api/vendor-bills", () => ({
  useVendorBills: (p: { status?: string; limit?: number }) => {
    if (p.limit === 1) {
      return { data: { data: [], meta: { total: OPEN_BY_STATUS[p.status ?? ""] ?? 120 } } };
    }
    return { data: { data: [bill], meta: { total: 120, page: 1, limit: 50, totalPages: 3 } } };
  },
}));
let mockStatementLoading = false;
jest.mock("@/lib/api/supplier-payments", () => ({
  useSupplierStatement: () => ({
    data: mockStatementLoading
      ? undefined
      : {
          supplierId: "s1",
          timeline: [],
          totalOwed: 9999,
          totalPaid: 8764.5,
          outstanding: 1234.5,
          creditBalance: 0,
        },
  }),
}));

describe("W-2214 B supplier page bills", () => {
  it("bill rows open the bill and See all bills opens the filtered list", () => {
    renderWithProviders(<SupplierDetailPage />);
    expect(screen.getByRole("link", { name: "BILL-1" })).toHaveAttribute(
      "href",
      "/vendor-bills/b1",
    );
    expect(screen.getByRole("link", { name: /See all bills/ })).toHaveAttribute(
      "href",
      "/vendor-bills?supplier=s1",
    );
  });

  it("B1677: header outstanding, total billed and open count come from the statement and counts", () => {
    renderWithProviders(<SupplierDetailPage />);
    expect(screen.getAllByText("$1,234.50").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText("$9,999.00")).toBeInTheDocument();
    expect(screen.getByText("37 open bills")).toBeInTheDocument();
  });

  it("B1677: while the statement loads (120 bills, 1 row read) the header shows no 50-row sum", () => {
    mockStatementLoading = true;
    try {
      renderWithProviders(<SupplierDetailPage />);
      const card = (label: string) => screen.getByText(label).closest("div.rounded-xl");
      expect(card("Total billed")).toHaveTextContent("—");
      expect(card("Total paid")).toHaveTextContent("—");
      expect(card("Outstanding")).toHaveTextContent("—");
      // Account activity header: no $0.00 before the statement arrives.
      expect(screen.getByText(/^Outstanding:/)).toHaveTextContent("Outstanding: —");
    } finally {
      mockStatementLoading = false;
    }
  });
});
