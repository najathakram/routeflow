import * as React from "react";
import { renderWithProviders, screen, waitFor, fireEvent } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import type { SubscriptionView } from "@routeflow/types";
import { CounterSaleScreen } from "./CounterSaleScreen";

/**
 * W-1918 round 2 (S3): the Counter screen with a held (inactive) match. The inline Add and the New customer button hide only on an exact business name (W-1935). Scaffold: CounterSaleScreen.new-customer.test.tsx. (W-1041 original note: a customer made inside the sale. The empty search offers `Add "<typed>" as a new
 * customer`, "New customer" in the buyer question opens the same window, a save picks the new customer (the cart stays
 * and re-prices, Pay waits for the answer) and a cancel changes nothing. Read-only hides the way in for good.
 */
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { id: "u-o", tenantSlug: "acme", role: "OPERATOR" } }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
const COLA = {
  id: "p-cola",
  name: "Cola",
  pricePerUnit: 2.5,
  priceTier2: 2,
  unit: "each",
  unitsPerBox: null,
};
jest.mock("@/lib/barcode-resolve", () => ({
  ...jest.requireActual("@/lib/barcode-resolve"),
  resolveProductByCode: async (code: string) =>
    code === "COLA" ? { product: COLA, source: "sku" } : { notFound: true },
}));
const NEW_CUSTOMER = {
  id: "c-new",
  businessName: "Acme Cafe",
  pricingTier: 2,
  fulfillPath: "ROUTE",
  isWalkIn: false,
};
const createCustomer = jest.fn();
let mockOfferShip = false;
const mockSaleMutate = jest.fn();
jest.mock("@/lib/api/drafts", () => ({
  useDrafts: () => ({ data: [] }),
  useDeleteDraft: () => ({ mutate: jest.fn(), isPending: false }),
  ...jest.requireActual("@/lib/api/drafts"),
  useCreateDraft: () => ({ mutateAsync: jest.fn(), mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
let mockInactiveRows: unknown[] = [];
let mockActiveRows: unknown[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: (p: { status?: string }, o?: { enabled?: boolean }) => {
    if (o?.enabled === false) return { data: undefined };
    if (p.status === "ACTIVE")
      return { data: { data: mockActiveRows, meta: { total: mockActiveRows.length } } };
    if (p.status === "INACTIVE")
      return { data: { data: mockInactiveRows, meta: { total: mockInactiveRows.length } } };
    return { data: { data: [], meta: { total: 0 } } };
  },
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
  useCustomerPrices: (customerId: string | undefined) =>
    jest.requireActual("@tanstack/react-query").useQuery({
      queryKey: ["customer-prices", customerId],
      queryFn: () =>
        jest
          .requireMock("@/lib/api-client")
          .apiClient.get(`/customers/${customerId}/prices`)
          .then((r: { data: unknown }) => r.data),
      enabled: !!customerId,
    }),
  useCreateCustomer: () => ({
    mutate: (payload: unknown, opts?: { onSuccess?: (d: unknown) => void }) => {
      createCustomer(payload);
      opts?.onSuccess?.({ customer: NEW_CUSTOMER, user: {}, tempPassword: "x" });
    },
    isPending: false,
    error: null,
    reset: jest.fn(),
  }),
  useUpdateCustomer: () => ({ mutate: jest.fn(), isPending: false, error: null, reset: jest.fn() }),
}));
jest.mock("@/lib/api/tobacco", () => ({
  ...jest.requireActual("@/lib/api/tobacco"),
  useHasAddon: () => false,
}));
jest.mock("@/lib/api/sales-agents", () => ({ useSalesAgents: () => ({ data: undefined }) }));
jest.mock("../../sales-agents/_components/AgentFormModal", () => ({ AgentFormModal: () => null }));
jest.mock("@/components/AddressAutocomplete", () => ({
  AddressAutocomplete: () => <input aria-label="Street" />,
}));
jest.mock("@/lib/api/counter-sale", () => ({
  useCounterSaleGate: () => ({
    showButton: true,
    opensAsCounter: true,
    offerShipInstead: mockOfferShip,
    capability: { counter: "always" },
  }),
  useCreateCounterSale: () => {
    const [pending, setPending] = jest.requireActual("react").useState(false);
    return {
      mutateAsync: (...args: unknown[]) => {
        setPending(true);
        return mockSaleMutate(...args);
      },
      isPending: pending,
    };
  },
  useCounterSaleByKey: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));

const get = apiClient.get as unknown as jest.Mock;
let releasePrices: (() => void) | undefined;

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  window.sessionStorage.clear();
  releasePrices = undefined;
  mockOfferShip = false;
  mockSaleMutate.mockReset();
  get.mockImplementation((url: string) =>
    url.endsWith("/prices")
      ? new Promise((resolve) => {
          releasePrices = () => resolve({ data: [] });
        })
      : Promise.resolve({ data: { taxRate: 0 } }),
  );
});

const scanCola = async () => {
  const field = screen.getByLabelText("Scan or search items");
  fireEvent.change(field, { target: { value: "COLA" } });
  fireEvent.submit(field.closest("form")!);
  await screen.findByRole("button", { name: "Remove Cola" });
};
const search = (text: string) =>
  fireEvent.change(screen.getByLabelText("Find a customer"), { target: { value: text } });

describe("CounterSaleScreen: a held match (W-1918)", () => {
  beforeEach(() => {
    mockInactiveRows = [{ id: "c-acme", businessName: "Acme Foods" }];
    mockActiveRows = [];
  });

  it("W-1934: an active partial match does not bring New customer back on an exact held name", async () => {
    mockActiveRows = [{ id: "c-w", businessName: "Acme Foods Wholesale", isWalkIn: false }];
    renderWithProviders(<CounterSaleScreen />);
    search("acme foods");
    expect(await screen.findByText("Acme Foods Wholesale")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New customer" })).toBeNull();
  });

  it("exact name: held row, no inline Add, New customer hidden", async () => {
    renderWithProviders(<CounterSaleScreen />);
    search("acme foods");
    expect(await screen.findByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "New customer" })).toBeNull();
  });

  it("partial name: held row, the inline Add, and New customer", async () => {
    renderWithProviders(<CounterSaleScreen />);
    search("acme");
    expect(await screen.findByText("Acme Foods is inactive.")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: 'Add "acme" as a new customer' }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "New customer" })).toBeInTheDocument();
  });

  it("R-3124: an exact held name never draws 'No customers found' or Add, not even for one render", async () => {
    const seen: boolean[] = [];
    const watcher = new MutationObserver(() => {
      seen.push(
        !!screen.queryByText(/No customers found/) ||
          !!screen.queryByRole("button", { name: /as a new customer/ }),
      );
    });
    renderWithProviders(<CounterSaleScreen />);
    watcher.observe(document.body, { childList: true, subtree: true, characterData: true });
    search("Acme Foods");
    expect(await screen.findByText("Acme Foods is inactive.")).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 400)); // past any settle window
    watcher.disconnect();
    expect(seen.some(Boolean)).toBe(false);
    expect(screen.queryByRole("button", { name: /as a new customer/ })).toBeNull();
  });
});
