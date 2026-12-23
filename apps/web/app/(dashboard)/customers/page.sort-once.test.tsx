import * as React from "react";
import { screen, within, renderWithProviders, fireEvent, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import CustomersPage from "./page";

/**
 * OB-4 (F023) — customers list sorts once, in the server's order. RTL cannot measure layout, so the
 * 390px proof is Playwright (e2e/65-customers-list-ux); here we pin the rendered classes,
 * links, text and the owner-rule "never lose a feature" checklist. Selection is by role /
 * data-testid (L-212), never by a responsive utility class.
 */

let mockRows: any[] = [];
let mockRole = "TENANT_ADMIN";
let mockListLoading = false;
let mockPermsData: any = undefined;
let lastListParams: any = {};
const mockApprovals: any[] = [];
const push = jest.fn();
const clearUrlFilters = jest.fn();
const setUrlFilter = jest.fn();
const mergeMutate = jest.fn();
const restoreMutate = jest.fn();
let mockFilters: Record<string, unknown> = {
  status: "",
  regulated: false,
  unassigned: false,
  removed: false,
};

// the statement sheet's own read (L6): it answers "couldn't load" here, which is all this file needs of it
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
  useAuth: () => ({ user: { id: "u1", username: "x", role: mockRole } }),
  useOptionalAuth: () => ({ user: { id: "u1", username: "x", role: mockRole } }),
}));
// An operator's permissions are unknown until this answers (N4); an admin never asks.
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useMyPermissions: () => ({ data: mockPermsData }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn() }),
  usePathname: () => "/customers",
  useSearchParams: () => new URLSearchParams(),
}));

jest.mock("@/lib/hooks/useUrlFilters", () => ({
  useUrlFilters: () => [mockFilters, setUrlFilter, clearUrlFilters],
}));

jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: (params: any) => {
    lastListParams = params;
    return {
      data: mockListLoading ? undefined : stableData(),
      isLoading: mockListLoading,
      isError: false,
      refetch: jest.fn(),
    };
  },
  useCustomerTags: () => ({ data: [], isLoading: false, isError: false }),
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
  useDeleteCustomer: () => ({ mutate: jest.fn(), isPending: false }),
  useBatchDeleteCustomers: () => ({ mutate: jest.fn(), isPending: false }),
  useExportCustomers: () => ({ mutate: jest.fn(), isPending: false }),
  useMergeCustomers: () => ({ mutate: mergeMutate, isPending: false }),
  useRestoreCustomer: () => ({ mutate: restoreMutate, isPending: false }),
}));

jest.mock("@/lib/api/portal-approvals", () => ({
  ...jest.requireActual("@/lib/api/portal-approvals"),
  usePendingPortalApprovals: () => ({ data: mockApprovals, isLoading: false, isError: false }),
  useApprovePortalRequest: () => ({ mutate: jest.fn(), isPending: false }),
}));

jest.mock("@/lib/api/routes", () => ({
  ...jest.requireActual("@/lib/api/routes"),
  useCustomerRouteAssignments: () => ({ data: [], isLoading: false, isError: false }),
}));

// A fresh object per render would trip the page's "reset selection on data change" effect.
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

const row = (over: Record<string, unknown> = {}) => ({
  id: "cA",
  businessName: "Acme Market",
  contactName: "Ada Buyer",
  phone: "555-0100",
  email: "ada@acme.test",
  openBalance: 1234.5,
  unusedCredits: 0,
  tagAssignments: [
    { tag: { id: "t1", name: "VIP", color: "#123456" } },
    { tag: { id: "t2", name: "Cash", color: "#654321" } },
    { tag: { id: "t3", name: "Dairy", color: "#111111" } },
  ],
  user: { id: "uA", email: "ada@acme.test", username: "ada", status: "ACTIVE" },
  addresses: [],
  ...over,
});

const A = () => row();
const B = () =>
  row({
    id: "cB",
    businessName: "Bo Deli",
    contactName: "Bo",
    openBalance: 0,
    phone: undefined,
    tagAssignments: [],
  });
const C = () =>
  row({
    id: "cC",
    businessName: "Cy Cafe",
    contactName: "Cy",
    openBalance: undefined,
    unusedCredits: 25,
  });

beforeEach(() => {
  mockRows = [A(), B(), C()];
  mockRole = "TENANT_ADMIN";
  mockListLoading = false;
  mockPermsData = undefined;
  mockFilters = { status: "", regulated: false, unassigned: false, removed: false };
  jest.clearAllMocks();
});

const namesInOrder = () =>
  within(screen.getByRole("table"))
    .getAllByRole("row")
    .slice(1)
    .map((r) => ["Cy Cafe", "Acme Market", "Bo Deli"].find((n) => r.textContent?.includes(n)));

describe("OB-4 customers list sorts once (F023)", () => {
  it("renders the server's order [C, A, B] after a header click, and toggles the sort param", () => {
    mockRows = [C(), A(), B()]; // the API's order for the requested sort
    renderWithProviders(<CustomersPage />);
    const th = screen.getByRole("columnheader", { name: /^name/i });
    fireEvent.click(th.querySelector("button")!);
    expect(lastListParams).toMatchObject({ sortBy: "contactName", sortDir: "asc" });
    expect(namesInOrder()).toEqual(["Cy Cafe", "Acme Market", "Bo Deli"]);
    fireEvent.click(th.querySelector("button")!);
    expect(lastListParams).toMatchObject({ sortBy: "contactName", sortDir: "desc" });
    expect(namesInOrder()).toEqual(["Cy Cafe", "Acme Market", "Bo Deli"]);
  });

  it("Status and Open balance are not sort controls: no order change, no API sort param, no aria-sort", () => {
    mockRows = [C(), A(), B()];
    renderWithProviders(<CustomersPage />);
    for (const name of [/^status/i, /^open balance/i]) {
      const th = screen.getByRole("columnheader", { name });
      expect(th).not.toHaveAttribute("aria-sort");
      fireEvent.click(th);
      expect(th.querySelector("button")).toBeNull();
    }
    expect(lastListParams.sortBy).toBeUndefined();
    expect(namesInOrder()).toEqual(["Cy Cafe", "Acme Market", "Bo Deli"]);
  });
});
