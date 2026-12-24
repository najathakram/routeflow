import * as React from "react";
import { screen, within, renderWithProviders, fireEvent, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import CustomersPage from "./page";

/**
 * OB-8 — customers list: clear filters, plain labels, search first, quiet rows. Layout is not
 * measurable in RTL; we pin rendered text, titles, classes and roles (L-212: never a responsive
 * utility class as a selector).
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

describe("OB-8 customers list", () => {
  it("F010: a Clear filters button shows only while a filter is active, and clears them all", () => {
    const { unmount } = renderWithProviders(<CustomersPage />);
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    unmount();
    mockFilters = { status: "ACTIVE", regulated: false, unassigned: false, removed: false };
    renderWithProviders(<CustomersPage />);
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(clearUrlFilters).toHaveBeenCalledTimes(1);
  });

  it("F006: Regulated and Unassigned only explain themselves on hover", () => {
    renderWithProviders(<CustomersPage />);
    expect(screen.getByRole("button", { name: "Regulated" })).toHaveAttribute(
      "title",
      expect.stringMatching(/regulated items/i),
    );
  });

  it("F011: the trash view is labelled as a view, not a filter", () => {
    renderWithProviders(<CustomersPage />);
    expect(screen.getByRole("button", { name: "Show removed" })).toBeInTheDocument();
  });

  it("F008: the Type dropdown is compact, like the chips", () => {
    renderWithProviders(<CustomersPage />);
    const type = screen.getByLabelText("Type");
    expect(type.className).toContain("h-8");
    expect(type.className).not.toContain("h-10");
  });

  it("F012/F013: search comes first in the bar and says what it searches", () => {
    renderWithProviders(<CustomersPage />);
    const search = screen.getByRole("searchbox", { name: "Search customers" });
    expect(search).toHaveAttribute("placeholder", "Search customers by name, business or phone…");
    expect(search.className).toContain("md:order-first");
    expect(search.className).not.toContain("md:ml-auto");
  });

  it("F014: a customer with no separate business name shows a dash, not the name twice", () => {
    mockRows = [row({ businessName: "Ada Buyer" })];
    renderWithProviders(<CustomersPage />);
    const r = within(screen.getByRole("table")).getAllByRole("row")[1];
    expect(within(r).getAllByText("Ada Buyer")).toHaveLength(1);
  });

  it("F016: a long email is truncated with the full text on hover", () => {
    const long = "a.very.long.mailbox.name.for.testing@subdomain.example-acme.test";
    mockRows = [row({ email: long })];
    renderWithProviders(<CustomersPage />);
    const cell = within(screen.getByRole("table")).getByTestId("email-cell");
    expect(cell.className).toContain("truncate");
    expect(cell).toHaveAttribute("title", long);
  });

  it("F020: inactive and suspended rows are dimmed, active rows are not", () => {
    mockRows = [
      row({ id: "x1", contactName: "Zed", businessName: "Zed Co", user: { status: "ACTIVE" } }),
      row({ id: "x2", contactName: "Yan", businessName: "Yan Co", user: { status: "INACTIVE" } }),
      row({ id: "x3", contactName: "Xia", businessName: "Xia Co", user: { status: "SUSPENDED" } }),
    ];
    renderWithProviders(<CustomersPage />);
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    expect(rows[1].className).not.toContain("opacity");
    expect(rows[2].className).toContain("opacity-90");
    expect(rows[3].className).toContain("opacity-90");
  });

  it("F021: the subtitle is short", () => {
    renderWithProviders(<CustomersPage />);
    expect(screen.queryByText(/copy the URL to share this view/i)).toBeNull();
    expect(screen.getByText(/3 customers · filters are saved/)).toBeInTheDocument();
  });

  it("Clear filters stays visible while the list loads", () => {
    mockListLoading = true;
    mockFilters = { status: "ACTIVE", regulated: false, unassigned: false, removed: false };
    renderWithProviders(<CustomersPage />);
    expect(screen.getAllByRole("button", { name: "Clear filters" })).toHaveLength(1);
  });

  it("filtered to zero: exactly one Clear filters (the empty state's own)", () => {
    mockRows = [];
    mockFilters = { status: "ACTIVE", regulated: false, unassigned: false, removed: false };
    renderWithProviders(<CustomersPage />);
    expect(screen.getAllByRole("button", { name: "Clear filters" })).toHaveLength(1);
  });

  it("the removed empty state keeps the toolbar Clear filters", () => {
    mockRows = [];
    mockFilters = { status: "", regulated: false, unassigned: false, removed: true };
    renderWithProviders(<CustomersPage />);
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeInTheDocument();
  });
});
