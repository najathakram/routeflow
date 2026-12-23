import * as React from "react";
import { screen, within, renderWithProviders } from "@/test-utils/render";
import CustomersPage from "./page";

/**
 * IF-5a (invoice-first PR 3): the API leaves `openBalance` off the row for a caller who may not open the statement
 * (FINANCE or CUSTOMERS). The list then shows a dash, the same "—" the customer page uses for an unknown balance (B1005),
 * with no statement button: never a made-up $0.00. A real zero from the server is still "$0.00".
 */

let mockRows: any[] = [];
let mockTags: any[] = [];
let mockFilters: Record<string, unknown> = {};
const push = jest.fn();
const setUrlFilter = jest.fn();
const exportMutate = jest.fn();

jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockRejectedValue(new Error("no network in this test")),
    post: jest.fn(),
  },
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
  useOptionalAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useMyPermissions: () => ({ data: undefined }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn() }),
  usePathname: () => "/customers",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/hooks/useUrlFilters", () => ({
  useUrlFilters: () => [mockFilters, setUrlFilter, jest.fn()],
}));

let cachedRows: any[] | null = null;
let cachedData: any = null;
function stableData() {
  if (cachedRows !== mockRows) {
    cachedRows = mockRows;
    cachedData = {
      data: mockRows,
      meta: { total: mockRows.length, page: 1, limit: 20, totalPages: 1 },
    };
  }
  return cachedData;
}
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => {
    return { data: stableData(), isLoading: false, isError: false, refetch: jest.fn() };
  },
  useCustomerTags: () => ({ data: mockTags, isLoading: false, isError: false }),
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
  useDeleteCustomer: () => ({ mutate: jest.fn(), isPending: false }),
  useBatchDeleteCustomers: () => ({ mutate: jest.fn(), isPending: false }),
  useExportCustomers: () => ({ mutate: exportMutate, isPending: false }),
  useMergeCustomers: () => ({ mutate: jest.fn(), isPending: false }),
  useRestoreCustomer: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/portal-approvals", () => ({
  ...jest.requireActual("@/lib/api/portal-approvals"),
  usePendingPortalApprovals: () => ({ data: [], isLoading: false, isError: false }),
  useApprovePortalRequest: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/routes", () => ({
  ...jest.requireActual("@/lib/api/routes"),
  useCustomerRouteAssignments: () => ({ data: [], isLoading: false, isError: false }),
}));

const row = (over: Record<string, unknown> = {}) => ({
  id: "cA",
  businessName: "Acme Market",
  contactName: "Ada Buyer",
  phone: "555-0100",
  email: "ada@acme.test",
  unusedCredits: 0,
  tagAssignments: [],
  user: { id: "uA", email: "ada@acme.test", username: "ada", status: "ACTIVE" },
  addresses: [],
  ...over,
});

const cards = (container: HTMLElement) =>
  within(container.querySelector("ul.md\\:hidden") as HTMLElement).getAllByRole("listitem");

beforeEach(() => {
  // cA: hidden (no key at all, as the API sends it); cB: a real zero.
  mockRows = [row(), row({ id: "cB", businessName: "Bo Deli", contactName: "Bo", openBalance: 0 })];
  mockTags = [];
  mockFilters = { status: "", regulated: false, unassigned: false, removed: false };
  jest.clearAllMocks();
});

describe("CustomersPage — a hidden open balance (IF-5a)", () => {
  it("absent balance renders a dash", () => {
    const { container } = renderWithProviders(<CustomersPage />);
    const cell = screen.getAllByTestId("open-balance-cell")[0];
    expect(cell).toHaveTextContent(/^—$/);
    expect(within(cell).queryByTestId("open-balance-button")).toBeNull();
    expect(cell).not.toHaveClass("text-danger");
    const card = cards(container)[0];
    expect(within(card).getByText("—")).toBeInTheDocument();
    expect(within(card).queryByText("$0.00")).toBeNull();
    expect(within(card).queryByTestId("open-balance-button")).toBeNull();
  });

  it("a real zero balance still renders $0.00", () => {
    const { container } = renderWithProviders(<CustomersPage />);
    const cell = screen.getAllByTestId("open-balance-cell")[1];
    expect(within(cell).getByTestId("open-balance-button")).toHaveTextContent("$0.00");
    expect(within(cards(container)[1]).getByTestId("open-balance-button")).toHaveTextContent(
      "$0.00",
    );
  });
});
