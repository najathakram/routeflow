import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import {
  expectOnlyThePageToasted,
  queryClientWithGlobalErrorToast,
  refusal,
} from "@/test-utils/global-error-toast";
import { API_ERROR_CODES } from "@routeflow/types";
import { previewRoute } from "@/test-utils/payment-preview-fake";
import FinancePaymentsPage from "./page";

/**
 * W-1797 (#5391 fix round): a Void from the payments LIST that a written-off invoice refuses toasts the door's sentence,
 * once, not a bare "Failed to void payment". When the refusal carries the amount (the invoice was written off after the
 * page loaded: owner box 1 (a)), the staff see the confirm line and the void is re-sent once with the acknowledgement.
 */
const mockToast = jest.fn(); // the page-local toast (useToast)
const mockGlobalToast = jest.fn(); // the app-wide MutationCache handler
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/finance/payments",
  useSearchParams: () => new URLSearchParams(),
}));
const mockPost = jest.fn();
const mockPreview = jest.fn(
  previewRoute(() => [
    { id: "inv-1", invoiceNumber: "INV-1", issueDate: "2026-09-01T00:00:00.000Z", balanceDue: 100 },
  ]),
);
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: (url: string, ...a: unknown[]) =>
      url === "/invoices/payments/preview" ? mockPreview(url, ...a) : mockPost(url, ...a),
    patch: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoicePayments: () => ({
    data: {
      data: [
        {
          id: "pay-1",
          amount: 40,
          method: "CASH",
          status: "PAID",
          paymentNumber: "PAY-000001",
          createdAt: "2026-10-01T10:00:00.000Z",
          paidAt: "2026-10-01T10:00:00.000Z",
          invoice: {
            id: "inv-1",
            invoiceNumber: "INV-1",
            customerId: "cust-1",
            customer: { id: "cust-1", businessName: "Acme Foods" },
          },
        },
      ],
      meta: { total: 1, page: 1, limit: 25, totalPages: 1 },
    },
    isLoading: false,
  }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Foods" }] } }),
}));

const locked = (extra: Record<string, unknown> = {}) =>
  refusal(409, {
    code: API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED,
    message: "RAW",
    door: "payment-void",
    invoiceNumber: "INV-1",
    ...extra,
  });
const render = () =>
  renderWithProviders(<FinancePaymentsPage />, {
    queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
  });
const openVoidConfirm = async () => {
  fireEvent.keyDown(screen.getByRole("button", { name: /^More actions for/ }), { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: "Void" }));
  fireEvent.click(await screen.findByRole("button", { name: "Void payment" }));
};
const SENTENCE =
  "This payment is on invoice INV-1, which was written off, so it can't be voided. The payment stays as recorded. To change that, take the write-off back on the invoice first.";
const CONFIRM =
  "Invoice INV-1 is written off, so the 40.00 goes onto its write-off. The customer will not owe it again.";

describe("finance/payments list: Void on a written-off invoice (W-1797)", () => {
  let confirmSpy: jest.SpyInstance;
  beforeEach(() => {
    jest.clearAllMocks();
    confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);
  });

  it("a refusal with no amount toasts the door sentence once, the global toast quiet, and sends nothing again", async () => {
    mockPatch.mockRejectedValue(locked());
    render();
    await openVoidConfirm();
    await expectOnlyThePageToasted(mockToast, mockGlobalToast, {
      title: "Failed to void payment",
      description: SENTENCE,
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });

  it("a refusal with the amount asks the confirm line, then re-sends once with the acknowledgement", async () => {
    mockPatch.mockRejectedValueOnce(locked({ amount: 40 })).mockResolvedValueOnce({ data: {} });
    render();
    await openVoidConfirm();
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(2));
    expect(confirmSpy).toHaveBeenCalledWith(CONFIRM);
    expect(mockPatch).toHaveBeenNthCalledWith(1, "/invoices/inv-1/payments/pay-1/void");
    expect(mockPatch).toHaveBeenNthCalledWith(2, "/invoices/inv-1/payments/pay-1/void", {
      ackWriteOffGrow: true,
    });
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Payment voided" })),
    );
  });

  it("declining the confirm sends nothing again and toasts nothing", async () => {
    confirmSpy.mockReturnValue(false);
    mockPatch.mockRejectedValue(locked({ amount: 40 }));
    render();
    await openVoidConfirm();
    await waitFor(() => expect(confirmSpy).toHaveBeenCalledTimes(1));
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockToast).not.toHaveBeenCalled();
  });

  it("a second refusal after the acknowledgement toasts once and never sends a third request", async () => {
    mockPatch.mockRejectedValue(locked({ amount: 40 }));
    render();
    await openVoidConfirm();
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockPatch).toHaveBeenCalledTimes(2);
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: "Failed to void payment", description: SENTENCE }),
    );
  });
});
