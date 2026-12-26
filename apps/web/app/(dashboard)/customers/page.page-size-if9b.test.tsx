import * as React from "react";
import { screen, renderWithProviders, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import CustomersPage from "./page";

// IF-9b: the customers list asks for the person's page size, else the business default, else 20.

let lastListParams: any = {};
let lastListOptions: any = {};
let mockSettings: Record<string, unknown> | Error = {};
let mockPrefs: Record<string, string> | Error = {};
const patch = jest.fn();

jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn((url: string) => {
      const pick =
        url === "/settings" ? mockSettings : url === "/users/me/preferences" ? mockPrefs : null;
      if (pick === null || pick instanceof Error) return Promise.reject(new Error("no network"));
      return Promise.resolve({ data: pick });
    }),
    post: jest.fn(),
    patch: (...args: unknown[]) => {
      patch(...args);
      return Promise.resolve({ data: {} });
    },
  },
}));

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
  useOptionalAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/customers",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/hooks/useUrlFilters", () => ({
  useUrlFilters: () => [
    { status: "", regulated: false, unassigned: false, removed: false },
    jest.fn(),
    jest.fn(),
  ],
}));

const DATA = {
  data: [
    {
      id: "cA",
      businessName: "Acme Market",
      contactName: "Ada",
      tagAssignments: [],
      addresses: [],
    },
  ],
  meta: { total: 125, page: 1, limit: 20, totalPages: 7 },
};
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: (params: any, options: any) => {
    lastListParams = params;
    lastListOptions = options ?? {};
    return { data: DATA, isLoading: false, isError: false, refetch: jest.fn() };
  },
  useCustomerTags: () => ({ data: [], isLoading: false, isError: false }),
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
  useDeleteCustomer: () => ({ mutate: jest.fn(), isPending: false }),
  useBatchDeleteCustomers: () => ({ mutate: jest.fn(), isPending: false }),
  useExportCustomers: () => ({ mutate: jest.fn(), isPending: false }),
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

beforeEach(() => {
  lastListParams = {};
  lastListOptions = {};
  mockSettings = {};
  mockPrefs = {};
  patch.mockClear();
});

/** The list read once both answers are in (the page holds the read until then). */
async function settledLimit() {
  await waitFor(() => expect(lastListOptions.enabled).not.toBe(false));
  return lastListParams.limit;
}

describe("customers list page size (IF-9b)", () => {
  it("tenant default 100 and no user preference: requests 100", async () => {
    mockSettings = { listDefaultPageSize: 100 };
    renderWithProviders(<CustomersPage />);
    expect(await settledLimit()).toBe(100);
  });

  it("user preference 20 wins over a business default of 100", async () => {
    mockSettings = { listDefaultPageSize: 100 };
    mockPrefs = { "list.customers.pageSize": "20" };
    renderWithProviders(<CustomersPage />);
    expect(await settledLimit()).toBe(20);
  });

  it("guard: a tenant with no default requests 20", async () => {
    renderWithProviders(<CustomersPage />);
    expect(await settledLimit()).toBe(20);
  });

  it("guard: unreadable settings and preferences still show the list at 20", async () => {
    mockSettings = new Error("down");
    mockPrefs = new Error("down");
    renderWithProviders(<CustomersPage />);
    expect(await settledLimit()).toBe(20);
  });

  it("picking 50 in the kit pager asks for 50 and saves it as this person's choice", async () => {
    mockSettings = { listDefaultPageSize: 100 };
    renderWithProviders(<CustomersPage />);
    await settledLimit();
    await userEvent.selectOptions(
      await screen.findByRole("combobox", { name: /Rows per page/ }),
      "50",
    );
    await waitFor(() => expect(lastListParams.limit).toBe(50));
    expect(patch).toHaveBeenCalledWith("/users/me/preferences", {
      "list.customers.pageSize": "50",
    });
  });
});
