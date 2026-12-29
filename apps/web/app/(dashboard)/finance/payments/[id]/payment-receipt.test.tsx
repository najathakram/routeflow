import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import PaymentDetailPage from "./page";

/**
 * T7 (REG-B80, `.claude/pipeline/2026-09-07-F16-list-caps/bug-test-plan.md`):
 * the payment-receipt page fetches ONE payment by id (`usePaymentDetail`)
 * instead of paging through `useInvoicePayments({ limit: 200 })` and
 * `.find()`-ing the id client-side — a receipt for a payment that isn't in
 * the first 200 rows currently renders "Payment not found." even though the
 * payment exists.
 *
 * TODAY: the page never calls `usePaymentDetail` at all, and calls
 * `useInvoicePayments` unconditionally — so this fails on BOTH assertions
 * below (the spy WAS called; "Payment not found." renders instead of the
 * payment number) rather than on an import/syntax error.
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

// The factories below are called WITH arguments by the module mock, so they
// declare parameters — a zero-arity `jest.fn(() => …)` fails `tsc --noEmit`
// with TS2554 / TS2556.
const usePaymentDetailMock = jest.fn((_id: string) => ({ data: payment, isLoading: false }));
const useInvoicePaymentsSpy = jest.fn((..._args: unknown[]) => ({
  data: { data: [], meta: {} },
  isLoading: false,
}));

const useInvoiceMock = jest.fn((..._args: unknown[]) => ({ data: undefined as unknown }));

jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  usePaymentDetail: (id: string) => usePaymentDetailMock(id),
  useInvoicePayments: (...args: unknown[]) => useInvoicePaymentsSpy(...args),
  useInvoice: (...args: unknown[]) => useInvoiceMock(...args),
  useVoidPayment: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useGetPaymentImageUrl: () => ({ mutateAsync: jest.fn() }),
}));

jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

describe("PaymentDetailPage — REG-B80 single-payment fetch", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useInvoiceMock.mockReturnValue({ data: undefined });
  });

  it("fetches the payment by id via usePaymentDetail, never pages useInvoicePayments, and renders the payment number", async () => {
    renderWithProviders(<PaymentDetailPage />);

    expect(await screen.findByText("PAY-000009")).toBeInTheDocument();
    expect(screen.queryByText("Payment not found.")).not.toBeInTheDocument();

    expect(usePaymentDetailMock).toHaveBeenCalledWith("pay-9");
    expect(useInvoicePaymentsSpy).not.toHaveBeenCalled();
  });
});

describe("PaymentDetailPage — W-2591 a payment moved whole to credit", () => {
  it("says so beside its $0.00, and says nothing for money still on the invoice", async () => {
    // every render of the first mount (the page may render more than once before it settles)
    usePaymentDetailMock.mockReturnValue({ data: { ...payment, amount: 0 }, isLoading: false });
    const { unmount } = renderWithProviders(<PaymentDetailPage />);
    expect(await screen.findByText("Moved to credit")).toBeInTheDocument();
    unmount();
    usePaymentDetailMock.mockReturnValue({ data: payment, isLoading: false });
    renderWithProviders(<PaymentDetailPage />);
    expect(await screen.findByText("PAY-000009")).toBeInTheDocument();
    expect(screen.queryByText("Moved to credit")).not.toBeInTheDocument();
  });
});

describe("PaymentDetailPage — UX guide B6 paid-in-advance chip", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    useInvoiceMock.mockReturnValue({ data: undefined });
  });

  it("says Paid in advance beside the badge of a fully prepaid DRAFT invoice", async () => {
    useInvoiceMock.mockReturnValue({ data: { status: "DRAFT", total: 89.77, balanceDue: 0 } });
    renderWithProviders(<PaymentDetailPage />);
    expect(await screen.findByText("Paid in advance")).toBeInTheDocument();
  });

  it("says Part paid in advance for a DRAFT invoice with a partial prepayment", async () => {
    useInvoiceMock.mockReturnValue({ data: { status: "DRAFT", total: 100, balanceDue: 40 } });
    renderWithProviders(<PaymentDetailPage />);
    expect(await screen.findByText("Part paid in advance")).toBeInTheDocument();
    expect(screen.queryByText("Paid in advance")).not.toBeInTheDocument();
  });

  it("says nothing for a DRAFT invoice settled only by a credit note", async () => {
    useInvoiceMock.mockReturnValue({
      data: { status: "DRAFT", total: 50, balanceDue: 0, creditApplied: 50 },
    });
    renderWithProviders(<PaymentDetailPage />);
    await screen.findByText("PAY-000009");
    expect(screen.queryByText(/paid in advance/i)).not.toBeInTheDocument();
  });

  it("says nothing for a settled SENT invoice (guard)", async () => {
    useInvoiceMock.mockReturnValue({ data: { status: "SENT", total: 89.77, balanceDue: 0 } });
    renderWithProviders(<PaymentDetailPage />);
    await screen.findByText("PAY-000009");
    expect(screen.queryByText(/paid in advance/i)).not.toBeInTheDocument();
  });
});

/** W-1470 PR-2, R-356 F4: this screen is staff-only, so the invoice status reads the shared staff tone (Issued is blue). */
describe("PaymentDetailPage — the invoice status reads the one staff tone (F4)", () => {
  beforeEach(() => jest.clearAllMocks());

  it.each([
    ["SENT", /bg-info-bg/, "Issued"],
    ["VOID", /bg-sunken/, "Void"],
    ["PARTIAL", /bg-warning-bg/, "Partial"],
  ])("a %s invoice shows the staff badge", async (status, cls, word) => {
    useInvoiceMock.mockReturnValue({ data: { status, total: 100, balanceDue: 100 } });
    renderWithProviders(<PaymentDetailPage />);
    await screen.findByText("PAY-000009");
    const badge = screen.getByTestId("invoice-status-badge");
    expect(badge.className).toMatch(cls);
    expect(badge).toHaveTextContent(word);
  });
});
