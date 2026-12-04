import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, renderWithProviders, waitFor } from "@/test-utils/render";
import { API_ERROR_CODES } from "@routeflow/types";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import InvoiceDetailPage from "./page";

/**
 * B1659 PR-A (r2-a's BETA FAIL): Send on the invoice page of an out-of-step DRAFT toasts ONCE, with the route's own
 * sentence ("Update it from the order, then send it again."). The app-wide handler's generic "Open the invoice and update it
 * from the order" would point at the page the clerk is already on, and stacked with the page's own toast. The REAL send
 * hooks and the REAL app-wide handler run here.
 */
const mockToast = jest.fn(); // the page-local toast (useToast)
const mockGlobalToast = jest.fn(); // the app-wide MutationCache handler
const post = jest.fn();
let mockInvoice: Record<string, unknown>;

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    isAuthenticated: true,
    isLoading: false,
    user: { id: "u1", role: "OPERATOR", firstName: "Ada", lastName: "Op", email: "a@example.com" },
    logout: jest.fn(),
  }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { post: (...a: unknown[]) => post(...a), get: jest.fn(), patch: jest.fn() },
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
    // the two REAL send hooks: the page's own opt-in decides whether the app-wide toast also fires
    useSendInvoice: actual.useSendInvoice,
    useSendInvoiceEmail: actual.useSendInvoiceEmail,
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  };
});
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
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

const SEND_SENTENCE =
  "This invoice doesn't match its order, so it can't be sent. Update it from the order, then send it again.";
const draft = (email: string | null) => ({
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "DRAFT",
  total: "35.00",
  paidAmount: "0",
  balanceDue: "35.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods", email },
  items: [],
  payments: [],
});
const outOfStep = () =>
  refusal(409, {
    code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
    message: SEND_SENTENCE,
    invoiceId: "inv-1",
  });

describe("InvoiceDetailPage: an out-of-step Send is one message, in the route's words (B1659)", () => {
  beforeEach(() => jest.clearAllMocks());

  it("Send (email): the page's one toast carries the route's sentence; the app-wide toast stays quiet", async () => {
    mockInvoice = draft("ap@acme.test");
    post.mockRejectedValue(outOfStep());
    renderWithProviders(<InvoiceDetailPage />, {
      queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
    });
    await userEvent.setup().click(screen.getByRole("button", { name: /^send$/i }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "error", description: SEND_SENTENCE }),
    );
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });

  it("Mark as sent: the one toast says the route's sentence, not 'Request failed'; the app-wide toast stays quiet", async () => {
    mockInvoice = draft(null); // no email on file: Send opens the blocked dialog that offers Mark as Sent
    post.mockRejectedValue(outOfStep());
    renderWithProviders(<InvoiceDetailPage />, {
      queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^send$/i }));
    await user.click(await screen.findByRole("button", { name: /mark as sent/i }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: "error", description: SEND_SENTENCE }),
    );
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });
});
