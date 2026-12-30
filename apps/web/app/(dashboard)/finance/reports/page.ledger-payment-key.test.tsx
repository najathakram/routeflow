import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import FinanceReportsPage from "./page";

/** W-3715: the Ledger report's payment is keyed, and more than is owed is kept as the customer's credit, said out loud. */
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("report=ledger"),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/reports",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet: true, loading: false }),
}));
const mockPost = jest.fn();
let mockCustomerId = "";
let mockWalkIn = false;
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: jest.fn((url: string) =>
      Promise.resolve({
        data:
          url === "/bookkeeping/transactions"
            ? {
                data: [
                  {
                    id: "tx-1",
                    customerId: mockCustomerId,
                    customer: { id: mockCustomerId, businessName: "Acme Foods" },
                    status: "PARTIAL",
                    totalOwed: 100,
                    totalPaid: 60,
                    creditApplied: 10,
                    createdAt: "2026-10-01T00:00:00.000Z",
                  },
                ],
                meta: { total: 1, page: 1, limit: 20, totalPages: 1 },
              }
            : url === `/customers/${mockCustomerId}`
              ? { id: mockCustomerId, isWalkIn: mockWalkIn }
              : [],
      }),
    ),
    post: (...a: unknown[]) => mockPost(...a),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

let n = 0;
beforeEach(() => {
  jest.clearAllMocks();
  mockPost.mockReset();
  mockCustomerId = `c-${++n}`; // the key is held per customer for the session
  mockWalkIn = false;
});
const open = async () =>
  fireEvent.click(await screen.findByRole("button", { name: "Record payment" }));
const type = (value: string) =>
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value } });
const record = () => fireEvent.click(screen.getByRole("button", { name: "Record" }));
const key = (i: number) => mockPost.mock.calls[i][2].headers["Idempotency-Key"];

it("sends one keyed payment for this invoice, with the balance the page showed", async () => {
  mockPost.mockResolvedValue({ data: { payments: [], excess: 0 } });
  renderWithProviders(<FinanceReportsPage />);
  await open();
  type("12.5");
  record();
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
  const [url, body] = mockPost.mock.calls[0];
  expect(url).toBe("/invoices/payments/record");
  expect(body).toMatchObject({
    customerId: mockCustomerId,
    totalAmount: 12.5,
    allocations: [{ invoiceId: "tx-1", amount: 12.5, seenBalance: 30 }],
    scopeInvoiceIds: ["tx-1"],
  });
  expect(key(0)).toBeTruthy();
  await waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith({ title: "Payment recorded", variant: "success" }),
  );
});

it("answer lost: Record waits for the status check, also after Cancel and reopen", async () => {
  mockPost.mockRejectedValue(Object.assign(new Error("Network Error"), { request: {} }));
  renderWithProviders(<FinanceReportsPage />);
  await open();
  record();
  expect(await screen.findByRole("button", { name: "Check payment status" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Record" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await open();
  expect(screen.getByRole("button", { name: "Record" })).toBeDisabled();
  expect(mockPost).toHaveBeenCalledTimes(1);
});

it("above the balance: the form says the rest is kept as credit, the invoice gets what is owed", async () => {
  mockPost.mockResolvedValue({ data: { payments: [], excess: 20 } });
  renderWithProviders(<FinanceReportsPage />);
  await open();
  type("50");
  expect(screen.getByText(/\$20\.00 more than is owed.*kept as credit/)).toBeInTheDocument();
  record();
  await waitFor(() => expect(mockToast).toHaveBeenCalled());
  expect(mockPost.mock.calls[0][1]).toMatchObject({
    totalAmount: 50,
    allocations: [{ invoiceId: "tx-1", amount: 30, seenBalance: 30 }],
  });
  expect(mockToast.mock.calls[0][0].title).toBe(
    "Payment of $50.00 recorded. $20.00 is kept as credit for this customer.",
  );
});

it("a walk-in keeps no credit, so more than is owed is not sent", async () => {
  mockWalkIn = true;
  renderWithProviders(<FinanceReportsPage />);
  await open();
  type("50");
  await waitFor(() => expect(screen.queryByText(/kept as credit/)).not.toBeInTheDocument());
  record();
  expect(await screen.findByRole("alert")).toHaveTextContent("This is more than the $30.00 owed.");
  expect(mockPost).not.toHaveBeenCalled();
});
