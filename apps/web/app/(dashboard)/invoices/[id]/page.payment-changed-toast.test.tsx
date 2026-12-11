import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { API_ERROR_CODES } from "@routeflow/types";
import InvoiceDetailPage from "./page";
import { genericToastCopy } from "@/lib/generic-toast-copy";

/**
 * W-1930: a payment PATCH refused 409 INVOICE_CHANGED_CONCURRENTLY (edit save, or the row Void) shows the payment sentence,
 * fixed words in web; the same code from an invoice surface keeps the invoice sentence.
 */
const mockToast = jest.fn();
const mockGlobalToast = jest.fn();
const mockPatch = jest.fn();
let mockInvoiceStatus = "PARTIALLY_PAID";
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
// W-1504 R16: the staff-only History panel reads its own endpoint; this spec counts the page's other calls.
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: () => ({ isPending: true, isError: false }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/invoices", () => {
  const actual = jest.requireActual("@/lib/api/invoices");
  const idle = () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    isPending: false,
    mutate: jest.fn(),
    mutateAsync: jest.fn(),
  });
  const hooks: Record<string, unknown> = {};
  for (const key of Object.keys(actual)) {
    if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  }
  return {
    ...actual,
    ...hooks,
    useUpdateInvoicePayment: actual.useUpdateInvoicePayment, // the REAL hook: its meta and body are under test
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: mockInvoiceStatus,
        total: "35.00",
        paidAmount: "10.00",
        balanceDue: "25.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [
          {
            id: "pay-1",
            method: "CHECK",
            amount: "10.00",
            status: "PAID",
            reference: "1042",
            paidAt: "2026-10-01T00:00:00.000Z",
            createdAt: "2026-10-01T00:00:00.000Z",
          },
          {
            id: "pay-d",
            method: "CHECK",
            amount: "25.00",
            status: "DRAFT",
            reference: "2207",
            paidAt: "2026-10-02T00:00:00.000Z",
            createdAt: "2026-10-02T00:00:00.000Z",
            noLongerFits: true,
          },
        ],
        orderId: "o1",
      },
      isLoading: false,
      isError: false,
    }),
  };
});
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/use-duplicate-invoice-action", () => ({
  useDuplicateInvoiceAction: () => ({ duplicate: jest.fn() }),
}));

const PAYMENT_SENTENCE =
  "This payment changed while you were editing it. Refresh the page and try again.";
const INVOICE_SENTENCE = "The invoice changed while this was happening. Refresh and try again.";
const changed = () =>
  refusal(409, { code: API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY, message: "RAW server text" });

describe("invoices/[id]: a payment PATCH refused INVOICE_CHANGED_CONCURRENTLY (W-1930)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceStatus = "PARTIALLY_PAID";
  });
  afterEach(() => seedSession(null));

  it("the edit save shows the payment sentence, never the raw server text", async () => {
    seedSession("OPERATOR");
    mockPatch.mockRejectedValueOnce(changed());
    renderWithProviders(<InvoiceDetailPage />, {
      queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
    });
    fireEvent.click(screen.getAllByTitle("Edit payment")[0]);
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() =>
      expect(mockToast.mock.calls.some((c) => c[0].title === "Failed to update payment")).toBe(
        true,
      ),
    );
    const t = mockToast.mock.calls
      .map((c) => c[0])
      .find((x) => x.title === "Failed to update payment");
    expect(t.description).toBe(PAYMENT_SENTENCE);
    expect(mockGlobalToast).not.toHaveBeenCalled(); // one toast: the app-wide handler stays quiet
  });

  it("the row Void shows the payment sentence", async () => {
    seedSession("OPERATOR");
    mockInvoiceStatus = "PAID"; // a PAID invoice offers no edit, so the flagged row shows Void (W-769)
    mockPatch.mockRejectedValueOnce(changed());
    renderWithProviders(<InvoiceDetailPage />, {
      queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
    });
    fireEvent.click(screen.getByTitle("Void payment"));
    expect(screen.queryByRole("dialog")).toBeNull(); // the row Void sends the PATCH at once (W-769)
    await waitFor(() =>
      expect(mockToast.mock.calls.some((c) => c[0].title === "Couldn't void this payment")).toBe(
        true,
      ),
    );
    const t = mockToast.mock.calls
      .map((c) => c[0])
      .find((x) => x.title === "Couldn't void this payment");
    expect(t.description).toBe(PAYMENT_SENTENCE);
    expect(mockGlobalToast).not.toHaveBeenCalled(); // one toast: the app-wide handler stays quiet
  });

  it("control: the same code from an invoice surface keeps the invoice sentence", () => {
    expect(genericToastCopy(changed())).toBe(INVOICE_SENTENCE);
  });
});
