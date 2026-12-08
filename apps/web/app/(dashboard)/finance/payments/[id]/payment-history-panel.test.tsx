import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import PaymentDetailPage from "./page";

/**
 * W-1504 PR1: the payment detail page mounts the shared History panel for THIS payment. `apiClient` is mocked at the
 * module boundary; the panel and its hook run for real, so the request it sends is the contract under test.
 */
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "pay-9" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));

const payment = {
  id: "pay-9",
  paymentNumber: "PAY-000009",
  amount: 42,
  method: "ACH",
  status: "PAID" as const,
  paidAt: "2026-08-26T12:00:00.000Z",
  createdAt: "2026-08-26T12:00:00.000Z",
  invoice: {
    id: "inv-1",
    invoiceNumber: "INV-000001",
    customerId: "cust-1",
    customer: { id: "cust-1", businessName: "Acme Foods" },
  },
};

jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  usePaymentDetail: () => ({ data: payment, isLoading: false }),
  useInvoice: () => ({ data: undefined }),
  useVoidPayment: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useGetPaymentImageUrl: () => ({ mutateAsync: jest.fn() }),
}));

const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: jest.fn(), patch: jest.fn() },
}));

const historyEntry = {
  id: "e1",
  at: "2026-12-02T15:04:00.000Z",
  action: "payment.voided",
  label: "Payment voided",
  area: "PAYMENTS",
  actor: { id: "u1", name: "Pat Admin" },
  bySupport: false,
  via: null,
  before: { status: "PAID" },
  after: { status: "VOID" },
  reason: null,
  refs: [],
  source: "AUDIT",
  legacy: false,
};

describe("PaymentDetailPage: History panel (W-1504 PR1)", () => {
  beforeEach(() => mockGet.mockReset());

  it("shows this payment's history, asked by the payment entity type and id", async () => {
    mockGet.mockResolvedValue({ data: { entries: [historyEntry], nextCursor: null } });
    renderWithProviders(<PaymentDetailPage />);
    expect(await screen.findByText("Payment voided")).toBeInTheDocument();
    expect(screen.getByTestId("audit-history")).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledWith("/audit/history", {
      params: { entityType: "payment", entityId: "pay-9" },
    });
  });

  it("renders no History card for a reader without the FINANCE group (403)", async () => {
    mockGet.mockRejectedValue({ response: { status: 403 } });
    renderWithProviders(<PaymentDetailPage />);
    expect(await screen.findByText("PAY-000009")).toBeInTheDocument();
    await new Promise((r) => setTimeout(r, 0));
    expect(screen.queryByTestId("audit-history")).not.toBeInTheDocument();
  });
});
