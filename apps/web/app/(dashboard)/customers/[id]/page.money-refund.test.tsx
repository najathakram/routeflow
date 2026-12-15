import * as React from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Providers } from "@/app/providers";
import CustomerDetailPage from "./page";

// SA-1552 PR5 (R-3329 B1): the Money tab's Refund opens the one sheet, which is mounted outside the tabs.
let advances: unknown[] = [];
let statement: Record<string, unknown> = {};
const get = jest.fn();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "c1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/customers/c1",
  useSearchParams: () => new URLSearchParams(""),
}));
jest.mock("@/components/ReAuthProvider", () => ({
  ReAuthProvider: ({ children }: any) => children,
}));
jest.mock("@/components/PlanGateNotice", () => ({ PlanGateNotice: () => null }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: false, loading: false }),
  useRoutesAccess: () => ({ enabled: false, resolved: true }),
}));
jest.mock("@/lib/api/refunds", () => ({
  ...jest.requireActual("@/lib/api/refunds"),
  useMayRefundMoney: () => true,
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
  pricingTier: 1,
  user: { status: "ACTIVE" },
  addresses: [],
};
const advance = (id: string, balance: number) => ({
  id,
  customerId: "c1",
  amount: balance,
  balance,
  method: "CHECK",
  createdAt: "2026-12-01T00:00:00.000Z",
  available: true,
  unavailableReason: null,
  refunds: [],
});

const open = async () => {
  get.mockImplementation((url: string) => {
    if (url === "/customers/c1") return Promise.resolve({ data: customer });
    if (url === "/customers/c1/statement")
      return Promise.resolve({ data: { transactions: [], ...statement } });
    if (url === "/customers/c1/advance-payments/history")
      return Promise.resolve({ data: advances });
    if (url === "/customers/c1/routes") return Promise.resolve({ data: [] });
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

beforeEach(() => {
  jest.clearAllMocks();
  Element.prototype.scrollIntoView = jest.fn(); // jsdom has none (the tab strip scrolls the active tab in)
  statement = { creditTotal: 40, availableCredit: 0, advanceBalance: 40 };
});

describe("customer page: Refund on the Money tab", () => {
  it("one advance and no credit memo: Refund opens the sheet, and Billing later does not pop it", async () => {
    advances = [advance("adv-1", 40)];
    await open();
    const opener = await screen.findByRole("button", { name: "Refund" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "Refund to Acme Foods" });
    expect(dialog).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // focus goes back to the button that opened the sheet, not to the page body
    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Refund" })),
    );
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Billing/ }));
    fireEvent.click(screen.getByRole("tab", { name: /Billing/ }));
    await screen.findByText("Advance payments");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an advance plus an open credit memo: the button reads 'Refund a credit…', goes to Billing, and the memo line shows", async () => {
    advances = [advance("adv-1", 5)];
    statement = { creditTotal: 55, availableCredit: 50, advanceBalance: 5 };
    await open();
    expect(screen.getByText(/Credit memos are refunded from each memo's page\./)).toBeTruthy();
    expect(screen.getByRole("link", { name: "View credit memos" }).getAttribute("href")).toBe(
      "/credit-notes",
    );
    fireEvent.click(await screen.findByRole("button", { name: "Refund a credit…" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    const heading = await screen.findByText("Advance payments");
    await waitFor(() => expect(document.activeElement).toBe(heading));
  });

  it("credit memos only: no button, only the pointer", async () => {
    advances = [];
    statement = { creditTotal: 50, availableCredit: 50, advanceBalance: 0 };
    await open();
    expect(screen.queryByRole("button", { name: /^Refund/ })).toBeNull();
    expect(screen.getByText(/Credit memos are refunded from each memo's page\./)).toBeTruthy();
  });

  it("several advances: 'Refund a credit…' goes to Billing", async () => {
    advances = [advance("a", 5), advance("b", 6)];
    statement = { creditTotal: 11, availableCredit: 0, advanceBalance: 11 };
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Refund a credit…" }));
    expect(await screen.findByText("Advance payments")).toBeTruthy();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
