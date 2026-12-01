import * as React from "react";
import { screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import CustomerDetailPage from "./page";

/**
 * B1397: the staff "Advance payments" history card must list an advance whose source payment is not confirmed
 * (the history route returns it with `available: false`) and say it can't be applied yet. The filtered route (the
 * apply picker's list) omits that row, so a page still reading it loses the row.
 */
const NOT_CONFIRMED = "Not confirmed — can't be applied";
const mockGet = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "c1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/customers/c1",
  useSearchParams: () => new URLSearchParams("tab=billing"),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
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
  pricingTier: 1,
  user: { status: "ACTIVE" },
  addresses: [],
};
const advance = (id: string, amount: number, reference: string, createdAt: string) => ({
  id,
  customerId: "c1",
  amount,
  balance: amount,
  method: "ACH",
  reference,
  createdAt,
});
const ok = advance("adv-ok", 300, "REF-300", "2026-11-02T00:00:00.000Z");
const draft = advance("adv-draft", 200, "REF-200", "2026-11-01T00:00:00.000Z");
const route = (url: string) => {
  if (url === "/customers/c1") return Promise.resolve({ data: customer });
  if (url === "/customers/c1/statement") {
    return Promise.resolve({ data: { transactions: [], creditExposure: 0 } });
  }
  if (url === "/customers/c1/routes") return Promise.resolve({ data: [] });
  if (url === "/policies") return Promise.resolve({ data: { policies: [] } });
  if (url === "/customers/c1/advance-payments/history") {
    return Promise.resolve({
      data: [
        { ...ok, available: true },
        { ...draft, available: false },
      ],
    });
  }
  if (url === "/customers/c1/advance-payments") return Promise.resolve({ data: [ok] });
  return Promise.resolve({ data: [] });
};

describe("customers/[id] Advance payments history (B1397)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGet.mockImplementation(route);
  });

  it("lists the unconfirmed advance and says it can't be applied, once", async () => {
    renderWithProviders(<CustomerDetailPage />);
    const row = (await screen.findByText(/REF-200/)).closest("li") as HTMLElement;
    expect(row).toBeTruthy();
    expect(row.textContent).toContain(NOT_CONFIRMED);
    expect(screen.getAllByText(NOT_CONFIRMED)).toHaveLength(1);
    const okRow = screen.getByText(/REF-300/).closest("li") as HTMLElement;
    expect(okRow.textContent).not.toContain(NOT_CONFIRMED);
    expect(mockGet).toHaveBeenCalledWith("/customers/c1/advance-payments/history");
  });
});
