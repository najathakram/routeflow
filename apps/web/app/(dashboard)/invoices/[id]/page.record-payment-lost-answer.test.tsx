import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import InvoiceDetailPage from "./page";

/**
 * W-1930: a payment PATCH refused 409 INVOICE_CHANGED_CONCURRENTLY (edit save, or the row Void) shows the payment sentence,
 * fixed words in web; the same code from an invoice surface keeps the invoice sentence.
 */
const mockToast = jest.fn();
const mockGlobalToast = jest.fn();
const mockPatch = jest.fn();
const mockPost = jest.fn();
// An unknown payment outcome is kept per invoice for the tab, so each case uses its own id.
let mockId = "inv-1";
let mockInvoiceStatus = "PARTIALLY_PAID";
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
// W-1504 R16: the staff-only History panel reads its own endpoint; this spec counts the page's other calls.
jest.mock("@/lib/read-only-gate", () => ({
  ...jest.requireActual("@/lib/read-only-gate"),
  useReadOnlyGate: () => ({ readOnly: false, line: null, hintId: "ro-line" }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: () => ({ isPending: true, isError: false }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: mockId }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: (...a: unknown[]) => mockPost(...a),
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
    useRecordInvoicePayment: actual.useRecordInvoicePayment,
    useUpdateInvoicePayment: actual.useUpdateInvoicePayment, // the REAL hook: its meta and body are under test
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0014",
        status: mockInvoiceStatus,
        total: "35.00",
        paidAmount: "0.00",
        balanceDue: "35.00",
        issueDate: "2026-09-01T00:00:00.000Z",
        customerId: "c1",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [],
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

describe("invoices/[id]: the answer to a recorded payment is lost (W-2977)", () => {
  afterEach(() => seedSession(null));

  it.each([
    ["no answer", new Error("Network Error")],
    ["a 500", Object.assign(new Error("x"), { response: { status: 500, data: {} } })],
    ["a refusal", refusal(409, { code: "ANY", message: "Refused." })],
  ])("%s: no 'failed' toast unless it was refused", async (name, error) => {
    seedSession("OPERATOR");
    mockId = `inv-${name}`;
    mockInvoiceStatus = "SENT";
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (q: string) => {
        const max = /max-width:\s*(\d+)px/.exec(q);
        return {
          matches: max ? 1440 <= Number(max[1]) : false,
          media: q,
          onchange: null,
          addEventListener: jest.fn(),
          removeEventListener: jest.fn(),
          addListener: jest.fn(),
          removeListener: jest.fn(),
          dispatchEvent: () => false,
        };
      },
    });
    mockPost.mockReset();
    mockPost.mockRejectedValue(error);
    mockToast.mockClear();
    renderWithProviders(<InvoiceDetailPage />, {
      queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
    });
    fireEvent.click(screen.getAllByRole("button", { name: "Record payment" })[0]);
    const form = await waitFor(() => {
      const f = document.getElementById("invoice-payment-form");
      expect(f).not.toBeNull();
      return f as HTMLFormElement;
    });
    fireEvent.submit(form);
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    const titles = () => mockToast.mock.calls.map((c) => c[0].title);
    if (name === "a refusal") {
      await waitFor(() => expect(titles()).toContain("Failed to record payment"));
      return;
    }
    expect(await screen.findByRole("button", { name: "Check payment status" })).toBeInTheDocument();
    expect(titles()).not.toContain("Failed to record payment");
    fireEvent.submit(form);
    expect(mockPost).toHaveBeenCalledTimes(1);
  });
});
