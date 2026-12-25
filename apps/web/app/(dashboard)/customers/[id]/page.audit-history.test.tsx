import * as React from "react";
import { render, screen, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import CustomerDetailPage from "./page";

// W-3030: the customer page shows this customer's History to staff; a 403 (no price access) renders no section.
const get = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "c1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/customers/c1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("../_components/CustomerFormModal", () => ({ CustomerFormModal: () => null }));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/units-v2", () => ({ usePricesV2Enabled: () => false }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: false, loading: false }),
  useRoutesAccess: () => ({ enabled: false, resolved: true }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => get(...a),
    patch: jest.fn(),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

const customer = {
  id: "c1",
  businessName: "Acme Foods",
  contactName: "Pat Lee",
  customerType: "BUSINESS",
  createdAt: "2026-01-01T00:00:00.000Z",
  status: "ACTIVE",
  pricingTier: 3,
  user: { status: "ACTIVE" },
  addresses: [],
};
const line = {
  id: "a1",
  at: "2026-12-24T10:00:00.000Z",
  actor: { id: "u1", name: "Pat" },
  action: "customer.price-tier-changed",
  label: "Price tier changed",
  before: { pricingTier: 1 },
  after: { pricingTier: 3 },
  refs: [{ type: "Customer", id: "c1", label: "Acme Foods" }],
  reason: null,
};

const open = async (history: () => Promise<unknown>) => {
  get.mockImplementation((url: string) => {
    if (url === "/audit/history") return history();
    if (url === "/customers/c1") return Promise.resolve({ data: customer });
    if (url === "/customers/c1/statement")
      return Promise.resolve({ data: { transactions: [], creditExposure: 0 } });
    if (url === "/policies") return Promise.resolve({ data: { policies: [] } });
    return Promise.resolve({ data: [] });
  });
  render(
    <Providers>
      <CustomerDetailPage />
    </Providers>,
  );
  await screen.findAllByText("Acme Foods");
};
const historyCall = () => get.mock.calls.find((c) => c[0] === "/audit/history");

beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
  get.mockReset();
});

describe("Customer page History (W-3030)", () => {
  it("asks for this customer's History, 5 rows first, and shows the tier line", async () => {
    await open(() => Promise.resolve({ data: { entries: [line], nextCursor: null } }));
    expect(await screen.findByText("Price tier: Tier 1 → Tier 3")).toBeInTheDocument();
    expect(historyCall()![1]).toEqual({
      params: { entityType: "Customer", entityId: "c1", limit: 5 },
    });
  });

  it("a 403 renders no History section", async () => {
    await open(() => Promise.reject({ response: { status: 403 } }));
    await waitFor(() => expect(historyCall()).toBeDefined());
    await waitFor(() => expect(screen.queryByTestId("audit-history")).not.toBeInTheDocument());
  });
});
