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

const PAYMENT_SENTENCE = "This payment changed. Refresh the page and try again.";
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
    mockInvoiceStatus = "WRITTEN_OFF"; // no Edit there, so the flagged row shows its own Void (W-769, W-3635)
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

/**
 * W-1933: a payment PATCH refusal the page's own copy does not know is shown as the fixed sentence for its code, never the
 * server's text, in one toast (the edit save and the row Void alike).
 */
describe("invoices/[id]: any other coded payment PATCH refusal shows fixed copy (W-1933)", () => {
  const locked = () =>
    refusal(409, { code: API_ERROR_CODES.PAYMENT_VOID_LOCKED, message: "RAW server text" });

  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceStatus = "PARTIALLY_PAID";
  });
  afterEach(() => seedSession(null));

  it("the edit save shows the code's fixed sentence, never the raw server text, in one toast", async () => {
    seedSession("OPERATOR");
    mockPatch.mockRejectedValueOnce(locked());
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
    expect(t.description).toBe(genericToastCopy(locked()));
    expect(t.description).not.toContain("RAW");
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });
});

/** W-1933: the page toasts every payment PATCH failure itself, so an uncoded one (a 404) is ONE toast, not two. */
describe("invoices/[id]: an uncoded payment PATCH failure is one toast (W-1933)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceStatus = "PARTIALLY_PAID";
  });
  afterEach(() => seedSession(null));

  it("the edit save shows the page toast and the global toast stays quiet", async () => {
    seedSession("OPERATOR");
    mockPatch.mockRejectedValueOnce(refusal(404, { message: "Payment not found" }));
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
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });
});

/** W-1933: every other failure shape of the edit save is also ONE page toast in fixed copy, and nothing goes silent. */
describe("invoices/[id]: no failure of the edit save is silent or doubled (W-1933)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceStatus = "PARTIALLY_PAID";
  });
  afterEach(() => seedSession(null));

  const RAW = "RAW server text";
  it.each([
    [
      "a 409 CREDIT_LIMIT_EXCEEDED",
      () => refusal(409, { code: API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED, message: RAW }),
    ],
    ["a bare 409", () => refusal(409, { message: RAW })],
    [
      "a 500 with a day-closed code",
      () => refusal(500, { code: API_ERROR_CODES.COUNTER_SALE_DAY_CLOSED, message: RAW }),
    ],
    ["a network Error", () => new Error(RAW)],
  ])("%s: one page toast in fixed copy, the global toast not called", async (_n, make) => {
    seedSession("OPERATOR");
    mockPatch.mockRejectedValueOnce(make());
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
    const failed = mockToast.mock.calls.map((c) => c[0]).filter((x) => x.variant === "error");
    expect(failed).toHaveLength(1);
    expect(failed[0].description).toEqual(expect.any(String));
    expect(failed[0].description).not.toContain("RAW");
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });
});

/** W-1933: the row Void is one PATCH; while a save is pending its button is disabled, so a second click cannot send another. */
describe("invoices/[id]: the row Void is disabled while a payment save is pending (W-1933)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceStatus = "WRITTEN_OFF"; // no Edit there, so the flagged row shows its own Void (W-769, W-3635)
  });
  afterEach(() => seedSession(null));

  it("a second click sends nothing while the first PATCH is in flight", async () => {
    seedSession("OPERATOR");
    mockPatch.mockReturnValue(new Promise(() => undefined)); // never settles
    renderWithProviders(<InvoiceDetailPage />, {
      queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
    });
    fireEvent.click(screen.getByTitle("Void payment"));
    await waitFor(() => expect(screen.getByTitle("Void payment")).toBeDisabled());
    fireEvent.click(screen.getByTitle("Void payment"));
    expect(mockPatch).toHaveBeenCalledTimes(1);
  });
});

/** W-1933 (R-3137 #2): the kept-credit undo's two refusals (they come from the row Void / DELETE path, and any payment PATCH can see them) are fixed sentences, one toast. */
describe("invoices/[id]: the credit-undo refusals a payment PATCH can return (W-1933)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceStatus = "PARTIALLY_PAID";
  });
  afterEach(() => seedSession(null));

  it.each([
    [
      API_ERROR_CODES.ADVANCE_BALANCE_CHANGED,
      "The customer's credit changed while you were working. Refresh the page and try again.",
    ],
    [
      API_ERROR_CODES.WALLET_LOCK_BUSY,
      "Another change to this customer's credit is in progress. Try again in a moment.",
    ],
  ])("%s shows its fixed sentence, never the server text", async (code, sentence) => {
    seedSession("OPERATOR");
    mockPatch.mockRejectedValueOnce(refusal(409, { code, message: "RAW server text" }));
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
    expect(t.description).toBe(sentence);
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });
});
