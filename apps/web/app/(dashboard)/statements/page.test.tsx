import * as React from "react";
import { screen, renderWithProviders, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import StatementsPage from "./page";

// IF-5b (AZ-005): the "Customer statements" page. One click from the menu to a customer's statement: a 100-row,
// server-searched customer list on the list kit, each row with "View statement".

let lastListParams: any = {};
let mockMay = true;
let DATA: any;
const mockReplace = jest.fn();

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(() => Promise.reject(new Error("no network"))),
    post: jest.fn(),
    patch: jest.fn(),
  },
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
  useOptionalAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: mockReplace }),
  usePathname: () => "/statements",
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: (params: any) => {
    lastListParams = params;
    return { data: DATA, isLoading: false, isError: false, refetch: jest.fn() };
  },
}));
jest.mock("@/lib/api/account-statement", () => ({
  ...jest.requireActual("@/lib/api/account-statement"),
  useMayOpenStatement: () => mockMay,
}));
// The sheet itself is pinned in its own suite; here only which customer it opens for.
jest.mock("@/components/account-statement/AccountStatementSheet", () => ({
  AccountStatementSheet: ({ customerId, open }: { customerId: string; open: boolean }) =>
    open ? <div data-testid="statement-sheet">{customerId}</div> : null,
}));

const row = (over: Record<string, unknown>) => ({
  id: "cA",
  businessName: "Acme Market",
  contactName: "Ada",
  unusedCredits: 0,
  ...over,
});

beforeEach(() => {
  mockReplace.mockClear();
  lastListParams = {};
  mockMay = true;
  DATA = {
    data: [row({ openBalance: 125 })],
    meta: { total: 1, page: 1, limit: 100, totalPages: 1 },
  };
  window.history.replaceState(null, "", "/statements");
});

describe("IF-5b Customer statements page", () => {
  it("T1: asks the customer list for 100 rows, A to Z by business name", () => {
    renderWithProviders(<StatementsPage />);
    expect(lastListParams).toMatchObject({
      limit: 100,
      page: 1,
      sortBy: "businessName",
      sortDir: "asc",
    });
  });

  it("T2: the search goes to the server, from page 1", async () => {
    renderWithProviders(<StatementsPage />);
    await userEvent.type(screen.getByRole("searchbox", { name: /search customers/i }), "acme");
    await waitFor(() => expect(lastListParams).toMatchObject({ search: "acme", page: 1 }));
  });

  it("T3: a hidden balance is a dash, never $0.00, and the Credit column still shows", () => {
    DATA.data = [row({ openBalance: undefined, unusedCredits: 15 })];
    renderWithProviders(<StatementsPage />);
    const tr = screen.getByRole("row", { name: /acme market/i });
    expect(within(tr).getByTestId("statement-balance")).toHaveTextContent("—");
    expect(within(tr).queryByText("$0.00")).toBeNull();
    expect(within(tr).getByTestId("statement-credit")).toHaveTextContent("$15.00");
  });

  it("T4: a real zero balance still reads $0.00", () => {
    DATA.data = [row({ openBalance: 0 })];
    renderWithProviders(<StatementsPage />);
    expect(screen.getByTestId("statement-balance")).toHaveTextContent("$0.00");
  });

  it("T5: View statement opens that customer's statement in one click", async () => {
    DATA.data = [row({ id: "cB", businessName: "Bay Foods" }), row({ openBalance: 125 })];
    DATA.meta.total = 2;
    renderWithProviders(<StatementsPage />);
    const tr = screen.getByRole("row", { name: /bay foods/i });
    await userEvent.click(within(tr).getByRole("button", { name: /view statement/i }));
    expect(screen.getByTestId("statement-sheet")).toHaveTextContent("cB");
  });

  it("T9 (R-1764): the bold name is the business name the list sorts by; the contact sits under it", () => {
    renderWithProviders(<StatementsPage />);
    const tr = screen.getByRole("row", { name: /acme market/i });
    const [top, under] = Array.from(within(tr).getAllByText(/acme market|ada/i)).map(
      (n) => n.textContent,
    );
    expect(top).toBe("Acme Market");
    expect(under).toBe("Ada");
  });

  it("T10: the Credit column is hidden below sm, as on /customers (no sideways scroll at 390 px)", () => {
    renderWithProviders(<StatementsPage />);
    const cell = screen.getAllByTestId("statement-credit")[0].closest("td");
    expect(cell?.className).toContain("hidden");
    expect(cell?.className).toContain("sm:table-cell");
  });

  it("T6: a viewer who may not open statements gets no View statement button", () => {
    mockMay = false;
    renderWithProviders(<StatementsPage />);
    expect(screen.queryByRole("button", { name: /view statement/i })).toBeNull();
    expect(screen.queryByText(/view statement/i)).toBeNull();
  });

  it("T7: titled Customer statements, with the periods it offers", () => {
    renderWithProviders(<StatementsPage />);
    expect(screen.getByRole("heading", { name: "Customer statements" })).toBeInTheDocument();
    expect(screen.getByText("As of today or a calendar month")).toBeInTheDocument();
  });

  it("T13: the shown columns tighten their padding below sm so the sort chevron fits at 390 px", () => {
    renderWithProviders(<StatementsPage />);
    const heads = screen.getAllByRole("columnheader");
    for (const th of heads.filter((h) => !/credit/i.test(h.textContent ?? ""))) {
      expect(th.className).toContain("px-2");
      expect(th.className).toContain("sm:px-4");
    }
  });

  it("T8: the pager counts customers 100 at a time", () => {
    DATA.meta = { total: 250, page: 1, limit: 100, totalPages: 3 };
    renderWithProviders(<StatementsPage />);
    expect(screen.getByText("Showing 1–100 of 250 customers")).toBeInTheDocument();
  });
  it("T11 (D1): the Customer header sorts; a click puts Z to A in the URL", async () => {
    renderWithProviders(<StatementsPage />);
    const th = screen.getByRole("columnheader", { name: /^customer/i });
    expect(th).toHaveAttribute("aria-sort", "ascending");
    await userEvent.click(th);
    await waitFor(() => expect(mockReplace).toHaveBeenCalled());
    expect(String(mockReplace.mock.calls[0][0])).toMatch(/dir=desc|sortDir=desc|desc/);
  });

  it("T12 (D2): a page past the last one steps back to the last page, not an empty list", async () => {
    window.history.replaceState(null, "", "/statements?page=2");
    DATA.meta = { total: 1, page: 1, limit: 100, totalPages: 1 };
    renderWithProviders(<StatementsPage />);
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith("/statements", { scroll: false }));
  });
});
