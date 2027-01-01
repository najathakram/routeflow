import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, within, waitFor, renderWithProviders } from "@/test-utils/render";
import { CUSTOMER_COLUMNS } from "./customer-columns";
import CustomersPage from "./page";

/** W-2863: the business's choice of columns on the customers list (a TENANT_ADMIN chooses, everyone sees it). */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/customers",
  useSearchParams: () => new URLSearchParams(window.location.search),
}));
jest.mock("@/components/account-statement/AccountStatementSheet", () => ({
  AccountStatementSheet: ({ open, customerId }: { open: boolean; customerId: string }) =>
    open ? <div data-testid="statement-open">{customerId}</div> : null,
}));
let mockRole = "TENANT_ADMIN";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: mockRole } }),
  useOptionalAuth: () => ({ user: { id: "u1", role: mockRole } }),
}));
const mockGet = jest.fn();
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
    post: jest.fn(),
  },
}));
const mockResult = {
  data: [
    {
      id: "c1",
      businessName: "Acme Market",
      contactName: "Ada Acme",
      customerNumber: "1001",
      phone: "555-0100",
      email: "ada@acme.test",
      openBalance: 1234.5,
      unusedCredits: 25,
      tagAssignments: [{ tag: { id: "t1", name: "Dairy", color: "#123456" } }],
      user: { id: "u9", status: "ACTIVE" },
      addresses: [],
    },
  ],
  meta: { total: 1, page: 1, limit: 20, totalPages: 1 },
};
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: mockResult, isLoading: false, isError: false, refetch: jest.fn() }),
  useCustomerTags: () => ({ data: [] }),
}));
jest.mock("@/lib/api/portal-approvals", () => ({
  usePendingPortalApprovals: () => ({ data: [] }),
  useApprovePortalRequest: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/routes", () => ({
  ...jest.requireActual("@/lib/api/routes"),
  useCustomerRouteAssignments: () => ({ data: [] }),
}));

/** The server's stored choice. */
let stored: string[] = [];
beforeEach(() => {
  mockRole = "TENANT_ADMIN";
  stored = [];
  mockGet.mockReset();
  mockPatch.mockReset();
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({ data: url === "/settings" ? { listColumns: { customers: stored } } : {} }),
  );
  mockPatch.mockImplementation((_url: string, body: { hidden: string[] }) => {
    stored = body.hidden;
    return Promise.resolve({ data: body });
  });
});

const headers = () =>
  within(screen.getByRole("table"))
    .getAllByRole("columnheader")
    .map((th) => th.textContent?.trim() ?? "")
    .filter(Boolean);
const card = (c: HTMLElement) => c.querySelector("[data-record-card]") as HTMLElement;
const ALL = CUSTOMER_COLUMNS.filter((c) => c.hideable).map((c) => c.id);

describe("customers list: the business's columns", () => {
  it("every table header has its entry in the column list", async () => {
    renderWithProviders(<CustomersPage />);
    await screen.findByRole("table");
    expect(headers()).toEqual(CUSTOMER_COLUMNS.map((c) => c.label));
  });

  it("shows the customer number in the table and, after the business name, on the card (W-3827)", async () => {
    const { container } = renderWithProviders(<CustomersPage />);
    expect(await screen.findByRole("cell", { name: "1001" })).toBeInTheDocument();
    expect(card(container)).toHaveTextContent("Acme Market · #1001");
  });

  it("hides the stored columns from table, card and name line, never Name or Business name", async () => {
    stored = ["contactName", "businessName", ...ALL];
    const { container } = renderWithProviders(<CustomersPage />);
    await screen.findByRole("table");
    expect(headers()).toEqual(["Name", "Business name"]);
    const row = within(screen.getByRole("table")).getAllByRole("row")[1]!;
    for (const where of [row, card(container)]) {
      expect(where).toHaveTextContent("Ada Acme");
      expect(where).toHaveTextContent("Acme Market");
      expect(where).not.toHaveTextContent(
        /1001|555-0100|Dairy|1,234|\$25|ada@acme|Active|Open balance/,
      );
    }
  });

  it("an admin's ticks are saved for the customers list", async () => {
    const user = userEvent.setup();
    renderWithProviders(<CustomersPage />);
    await user.click(await screen.findByRole("button", { name: "Columns" }));
    const seen = screen.getAllByText(
      "Choose what this list shows. Saved for everyone in your business. Name and Business name always show.",
    );
    expect(seen.filter((el) => !el.closest(".sr-only"))).toHaveLength(1);
    await user.click(screen.getByRole("checkbox", { name: "Phone" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenLastCalledWith("/settings/list-columns", {
        list: "customers",
        hidden: ["phone"],
      }),
    );
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(headers()).not.toContain("Phone");
    expect(screen.queryByTestId("name-secondary-phone")).toBeNull();
    expect(screen.getAllByTestId("name-secondary-tag").length).toBeGreaterThan(0);
  });

  it("a ?statement= link still opens the statement with Open balance hidden", async () => {
    stored = ["receivables"];
    window.history.pushState({}, "", "/customers?statement=c1");
    renderWithProviders(<CustomersPage />);
    expect(await screen.findByTestId("statement-open")).toHaveTextContent("c1");
    window.history.pushState({}, "", "/customers");
  });

  it("staff without the admin role get the choice and no button", async () => {
    mockRole = "OPERATOR";
    stored = ["credits"];
    renderWithProviders(<CustomersPage />);
    await screen.findByRole("table");
    expect(headers()).toContain("Email");
    expect(headers()).not.toContain("Credit");
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
  });
});
