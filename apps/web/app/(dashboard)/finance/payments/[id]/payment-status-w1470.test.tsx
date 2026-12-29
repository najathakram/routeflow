import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import PaymentDetailPage from "./page";

/** W-1578: the payment detail's invoice status is the server's two-fact word, never the client's day. */
let mockInvoice: Record<string, unknown> = {};
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "pay-9" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantToday: () => "2026-12-11",
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  usePaymentDetail: () => ({
    data: {
      id: "pay-9",
      paymentNumber: "PAY-000009",
      amount: 40,
      method: "CHECK",
      status: "PAID",
      paidAt: "2026-10-01T12:00:00.000Z",
      createdAt: "2026-10-01T12:00:00.000Z",
      invoice: {
        id: "inv-1",
        invoiceNumber: "INV-1042",
        customerId: "cust-1",
        customer: { id: "cust-1", businessName: "Acme Foods" },
      },
    },
    isLoading: false,
  }),
  useInvoice: () => ({
    data: {
      id: "inv-1",
      invoiceNumber: "INV-1042",
      status: "SENT",
      total: "100.00",
      balanceDue: "100.00",
      payments: [],
      ...mockInvoice,
    },
  }),
  useGetPaymentImageUrl: () => ({ mutateAsync: jest.fn() }),
}));

const badge = () => screen.getByTestId("invoice-status-badge");

describe("finance/payments/[id]: invoice status reads the server's isOverdue (W-1578)", () => {
  it("isOverdue true shows Overdue even before the client's due date", () => {
    mockInvoice = { isOverdue: true, dueDate: "2999-01-01T00:00:00.000Z" };
    renderWithProviders(<PaymentDetailPage />);
    expect(badge()).toHaveTextContent(/Issued · Overdue/);
  });

  it("isOverdue false shows no Overdue even after the client's due date", () => {
    mockInvoice = { isOverdue: false, dueDate: "2020-01-01T00:00:00.000Z" };
    renderWithProviders(<PaymentDetailPage />);
    expect(badge()).not.toHaveTextContent(/Overdue/);
  });

  it("a read without isOverdue keeps the stored word", () => {
    mockInvoice = { dueDate: "2020-01-01T00:00:00.000Z" };
    renderWithProviders(<PaymentDetailPage />);
    expect(badge()).toHaveTextContent("Issued");
  });
});
