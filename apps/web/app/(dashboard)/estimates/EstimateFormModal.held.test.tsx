import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { CreateEstimateModal } from "./EstimateFormModal";

/**
 * W-1918 / W-1925: the estimate form's customer search answers every case the order modal does: a hidden (inactive or
 * suspended) match is named with Activate, a no-match search says so, and a long search says so and offers a shorter one.
 * Harness: EstimateFormModal.edit-price.test.tsx.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/estimates",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/units-v2", () => ({ usePricesV2Enabled: () => false }));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => true,
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: jest.fn(() => Promise.reject(new Error("nope"))), post: jest.fn() },
}));
const ACME = { id: "c-acme", businessName: "Acme Foods" };
const none = { data: { data: [], meta: { total: 0 } } };
let mockActive: unknown = none;
let mockInactive: unknown = none;
let mockSuspended: unknown = none;
let mockRole = "OPERATOR";
const mockActivate = jest.fn();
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
  useCustomer: () => ({ data: undefined, isLoading: false, isError: false }),
  useCustomerPrices: () => ({ data: [], isLoading: false, isError: false, refetch: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: mockRole } }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] }, isLoading: false, isError: false }),
}));
jest.mock("@/lib/api/tier-labels", () => ({
  ...jest.requireActual("@/lib/api/tier-labels"),
  useTierLabels: () => ({ data: {}, isLoading: false, isError: false }),
}));

async function search(term: string) {
  renderWithProviders(<CreateEstimateModal isOpen onClose={jest.fn()} onSuccess={jest.fn()} />);
  const dialog = await screen.findByRole("dialog");
  await userEvent.setup().type(within(dialog).getByPlaceholderText(/search customers/i), term);
  return dialog;
}

describe("estimate form: customer search states (W-1918)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRole = "OPERATOR";
    mockActive = none;
    mockInactive = none;
    mockSuspended = none;
  });

  it("inactive match: one row names it, with Activate", async () => {
    mockInactive = { data: { data: [ACME], meta: { total: 1 } } };
    const dialog = await search("Acme");
    expect(await within(dialog).findByText("Acme Foods is inactive.")).toBeInTheDocument();
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Activate" }));
    expect(mockActivate).toHaveBeenCalledWith({ id: "c-acme", status: "ACTIVE" });
  });

  it("suspended match: one row names the state", async () => {
    mockSuspended = { data: { data: [ACME], meta: { total: 1 } } };
    const dialog = await search("Acme");
    expect(await within(dialog).findByText("Acme Foods is suspended.")).toBeInTheDocument();
  });

  it("W-1934: an exact held name beside an active partial match is still named", async () => {
    mockActive = {
      data: { data: [{ id: "c-w", businessName: "Acme Foods Wholesale" }], meta: { total: 1 } },
    };
    mockInactive = { data: { data: [ACME], meta: { total: 1 } } };
    const dialog = await search("Acme Foods");
    expect(await within(dialog).findByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(within(dialog).getByText("Acme Foods Wholesale")).toBeInTheDocument();
  });

  it("no match: says 'No customers found.'", async () => {
    const dialog = await search("Zzz");
    expect(await within(dialog).findByText("No customers found.")).toBeInTheDocument();
  });

  it("long search: says so and suggests a shorter one", async () => {
    const dialog = await search("q".repeat(60));
    expect(
      await within(dialog).findByText("No customers found. Try a shorter search."),
    ).toBeInTheDocument();
  });
});
