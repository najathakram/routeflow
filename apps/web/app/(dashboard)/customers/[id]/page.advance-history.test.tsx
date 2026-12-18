import * as React from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { seedSession } from "@/test-utils/session";
import { renderWithProviders } from "@/test-utils/render";
import CustomerDetailPage from "./page";

/**
 * B1397: the staff "Advance payments" history card must list an advance whose source payment is not confirmed
 * (the history route returns it with `available: false`) and say why it can't be applied. The filtered route (the
 * apply picker's list) omits that row, so a page still reading it loses the row.
 * SA-C 7316766137: a pending source waits to clear; a voided one never will, so it never says "Waiting to clear".
 */
const PENDING_LINE = "Waiting to clear. It can be applied once the payment clears.";
const VOID_LINE = "Its payment was voided, so it can't be applied.";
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
const voided = advance("adv-void", 150, "REF-150", "2026-10-30T00:00:00.000Z");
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
        { ...ok, available: true, unavailableReason: null },
        { ...draft, available: false, unavailableReason: "pending" },
        { ...voided, available: false, unavailableReason: "void" },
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

  it("SA-1552 PR3b: Refund sits on the available advance only, and only for staff who may", async () => {
    seedSession("TENANT_ADMIN");
    const first = renderWithProviders(<CustomerDetailPage />);
    const okRow = (await screen.findByText(/REF-300/)).closest("li") as HTMLElement;
    expect(
      within(okRow).getByRole("button", { name: /^Refund \$300\.00 left on the advance of / }),
    ).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^Refund / })).toHaveLength(1);
    fireEvent.click(within(okRow).getByRole("button", { name: /^Refund / }));
    expect(screen.getByLabelText("Amount ($)")).toHaveValue(300);
    first.unmount();
    seedSession("DRIVER");
    renderWithProviders(<CustomerDetailPage />);
    await screen.findByText(/REF-300/);
    expect(screen.queryByRole("button", { name: /^Refund / })).toBeNull();
    seedSession(null);
  });

  it("W-1649 beta: every field of the Record advance payment modal is found by its label", async () => {
    seedSession("TENANT_ADMIN");
    renderWithProviders(<CustomerDetailPage />);
    await screen.findByText(/REF-300/);
    fireEvent.click(screen.getByRole("button", { name: "Record advance payment" }));
    expect(await screen.findByLabelText("Payment Method")).toBeInstanceOf(HTMLSelectElement);
    expect(screen.getByLabelText("Amount ($)")).toBeInstanceOf(HTMLInputElement);
    expect(screen.getByLabelText("Reference # (optional)")).toBeInstanceOf(HTMLInputElement);
    expect(screen.getByLabelText("Notes (optional)")).toBeInstanceOf(HTMLTextAreaElement);
    seedSession(null);
  });

  it("lists both unavailable advances, each with its own reason, once", async () => {
    renderWithProviders(<CustomerDetailPage />);
    const row = (await screen.findByText(/REF-200/)).closest("li") as HTMLElement;
    expect(row).toBeTruthy();
    expect(row.textContent).toContain(PENDING_LINE);
    expect(screen.getAllByText(PENDING_LINE)).toHaveLength(1);
    const voidRow = screen.getByText(/REF-150/).closest("li") as HTMLElement;
    expect(voidRow.textContent).toContain(VOID_LINE);
    expect(voidRow.textContent).not.toContain("Waiting to clear");
    expect(screen.getAllByText(VOID_LINE)).toHaveLength(1);
    const okRow = screen.getByText(/REF-300/).closest("li") as HTMLElement;
    expect(okRow.textContent).not.toContain(PENDING_LINE);
    expect(okRow.textContent).not.toContain(VOID_LINE);
    expect(mockGet).toHaveBeenCalledWith("/customers/c1/advance-payments/history");
  });
});
