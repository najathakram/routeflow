import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import {
  expectOnlyThePageToasted,
  queryClientWithGlobalErrorToast,
  refusal,
} from "@/test-utils/global-error-toast";
import { API_ERROR_CODES } from "@routeflow/types";
import PaymentDetailPage from "./page";

/**
 * W-1797 PR-2 (test 22, owner box 1 "Allow, and grow the write-off"): on a WRITTEN_OFF invoice the Void card of a cash or
 * check payment stays, behind a confirm that says the amount joins the write-off; on confirm the void is re-sent with
 * `ackWriteOffGrow: true`. A credit or advance row (an internal move, refused under every answer) gets no card. A refused
 * void toasts the door's sentence, once. Master: the confirm is the generic one and no flag is sent (the RED).
 */
const mockToast = jest.fn();
const mockGlobalToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "pay-9" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: (...a: unknown[]) => mockPatch(...a) },
}));
let mockMethod = "CHECK";
let mockInvoiceStatus = "WRITTEN_OFF";
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  usePaymentDetail: () => ({
    data: {
      id: "pay-9",
      paymentNumber: "PAY-000009",
      amount: 40,
      method: mockMethod,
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
      status: mockInvoiceStatus,
      total: "100.00",
      balanceDue: "60.00",
      payments: [],
    },
  }),
  useGetPaymentImageUrl: () => ({ mutateAsync: jest.fn() }),
}));

const CONFIRM =
  "Invoice INV-1042 is written off, so the 40.00 goes onto its write-off. The customer will not owe it again.";

describe("finance/payments/[id]: Void on a written-off invoice (W-1797)", () => {
  let confirmSpy: jest.SpyInstance;
  beforeEach(() => {
    jest.clearAllMocks();
    mockMethod = "CHECK";
    mockInvoiceStatus = "WRITTEN_OFF";
    confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);
  });

  it("the Void card stays for a check; the confirm is the write-off line; the void is re-sent with the acknowledgement", async () => {
    mockPatch.mockResolvedValue({ data: { success: true } });
    renderWithProviders(<PaymentDetailPage />);
    fireEvent.click(screen.getByRole("button", { name: "Void payment" }));
    expect(confirmSpy).toHaveBeenCalledWith(CONFIRM);
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/invoices/inv-1/payments/pay-9/void", {
        ackWriteOffGrow: true,
      }),
    );
  });

  it("declining the confirm sends nothing", () => {
    confirmSpy.mockReturnValue(false);
    renderWithProviders(<PaymentDetailPage />);
    fireEvent.click(screen.getByRole("button", { name: "Void payment" }));
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("a cash payment keeps the card too", () => {
    mockMethod = "CASH";
    renderWithProviders(<PaymentDetailPage />);
    expect(screen.getByRole("button", { name: "Void payment" })).toBeInTheDocument();
  });

  it.each(["CREDIT_NOTE", "ADVANCE"])("a %s row has no Void card on a written-off invoice", (m) => {
    mockMethod = m;
    renderWithProviders(<PaymentDetailPage />);
    expect(screen.queryByRole("button", { name: "Void payment" })).toBeNull();
  });

  it("an open invoice voids as before: the generic confirm, no body", async () => {
    mockInvoiceStatus = "PARTIAL";
    mockPatch.mockResolvedValue({ data: { success: true } });
    renderWithProviders(<PaymentDetailPage />);
    fireEvent.click(screen.getByRole("button", { name: "Void payment" }));
    expect(confirmSpy).toHaveBeenCalledWith(
      "Void this payment? This reverses its effect on the invoice and cannot be undone.",
    );
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/invoices/inv-1/payments/pay-9/void"),
    );
  });

  it("a refused void toasts the door's sentence once, the global toast quiet", async () => {
    mockPatch.mockRejectedValue(
      refusal(409, {
        code: API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED,
        message: "RAW",
        door: "payment-void",
        invoiceNumber: "INV-1042",
      }),
    );
    renderWithProviders(<PaymentDetailPage />, {
      queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
    });
    fireEvent.click(screen.getByRole("button", { name: "Void payment" }));
    await expectOnlyThePageToasted(mockToast, mockGlobalToast, {
      title: "Failed to void payment",
      description:
        "This payment is on invoice INV-1042, which was written off, so it can't be voided. The payment stays as recorded.",
    });
  });
});
