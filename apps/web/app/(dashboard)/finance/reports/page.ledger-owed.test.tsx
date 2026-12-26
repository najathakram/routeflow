import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import FinanceReportsPage from "./page";

/** W-2951: Balance and Record payment are total less cash, credit AND advance applied, as the invoice page counts them. */
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("report=ledger"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/reports",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: true, loading: false }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data:
          url === "/bookkeeping/transactions"
            ? {
                data: [
                  {
                    id: "tx-1",
                    orderId: "o-1",
                    customerId: "c-1",
                    customer: { id: "c-1", businessName: "Acme Foods" },
                    status: "PARTIAL",
                    totalOwed: 100,
                    totalPaid: 60,
                    creditApplied: 20,
                    advanceApplied: 10,
                    createdAt: "2026-10-01T00:00:00.000Z",
                  },
                ],
                meta: { total: 1, page: 1, limit: 20, totalPages: 1 },
              }
            : [],
      }),
    ),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

describe("finance/reports Ledger: what is owed counts credit and advance (W-2951)", () => {
  it("Balance and the Record payment amount are the 10 still owed, not total less cash", async () => {
    renderWithProviders(<FinanceReportsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Record payment" }));
    expect(screen.getByRole("spinbutton")).toHaveValue(10);
    expect(screen.getByText(/Acme Foods · Balance:/)).toHaveTextContent("Balance: $10.00");
    expect(screen.getAllByRole("cell").map((c) => c.textContent)).toContain("$10.00");
  });
});
