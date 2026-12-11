import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { RecurringInvoiceForm } from "./RecurringInvoiceForm";

/** W-1918 / W-1925: the recurring-invoice customer search names a hidden (inactive or suspended) match. */
const ACME = { id: "c-acme", businessName: "Acme Foods" };
const none = { data: { data: [], meta: { total: 0 } } };
let mockActive: unknown = none;
let mockInactive: unknown = none;
let mockSuspended: unknown = none;
const mockActivate = jest.fn();
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: (p: { status?: string }, o?: { enabled?: boolean }) => {
    if (o?.enabled === false) return { data: undefined };
    if (p.status === "ACTIVE") return mockActive;
    if (p.status === "INACTIVE") return mockInactive;
    if (p.status === "SUSPENDED") return mockSuspended;
    return none;
  },
  useUpdateCustomerStatus: () => ({ mutate: mockActivate, isPending: false }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "TENANT_ADMIN" } }),
}));

function search(term: string) {
  renderWithProviders(
    <RecurringInvoiceForm
      mode="create"
      onSubmit={jest.fn()}
      isPending={false}
      submitLabel="Save"
    />,
  );
  fireEvent.change(screen.getByPlaceholderText("Search customers…"), { target: { value: term } });
}

describe("recurring invoice customer search states (W-1918)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockActive = none;
    mockInactive = none;
    mockSuspended = none;
  });

  it("inactive match: one row names it, with Activate", async () => {
    mockInactive = { data: { data: [ACME], meta: { total: 1 } } };
    search("Acme");
    expect(await screen.findByText("Acme Foods is inactive.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Activate" }));
    expect(mockActivate).toHaveBeenCalledWith({ id: "c-acme", status: "ACTIVE" });
  });

  it("suspended match: one row names the state", async () => {
    mockSuspended = { data: { data: [ACME], meta: { total: 1 } } };
    search("Acme");
    expect(await screen.findByText("Acme Foods is suspended.")).toBeInTheDocument();
  });

  it("W-1934: an exact held name beside an active partial match is still named", async () => {
    mockActive = {
      data: { data: [{ id: "c-w", businessName: "Acme Foods Wholesale" }], meta: { total: 1 } },
    };
    mockInactive = { data: { data: [ACME], meta: { total: 1 } } };
    search("Acme Foods");
    expect(await screen.findByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(screen.getByText("Acme Foods Wholesale")).toBeInTheDocument();
  });

  it("no match: 'No customers found.'", async () => {
    search("Zzz");
    expect(await screen.findByText("No customers found.")).toBeInTheDocument();
  });

  it("long search: says so and suggests a shorter one", async () => {
    search("q".repeat(60));
    expect(
      await screen.findByText("No customers found. Try a shorter search."),
    ).toBeInTheDocument();
  });
});
