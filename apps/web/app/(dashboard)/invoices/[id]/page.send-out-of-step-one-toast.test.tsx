import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, screen, renderWithProviders, waitFor, within } from "@/test-utils/render";
import { API_ERROR_CODES } from "@routeflow/types";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import InvoiceDetailPage from "./page";

/**
 * B1659 PR-A (r2-a's O-18 walk, lens-0845): a refused Send on the invoice page raises ONE toast, the page's own fixed copy.
 * The app-wide "Open the invoice and update it from the order" would point at the page the clerk is already on, and the raw
 * "Request failed with status code 409" is no answer. The REAL send hooks and the REAL app-wide handler run here, so a second
 * toast cannot hide behind a mocked hook.
 */
const mockToast = jest.fn(); // the page-local toast (useToast)
const mockGlobalToast = jest.fn(); // the app-wide MutationCache handler
const post = jest.fn();
const mockRouterPush = jest.fn();
const mockRouterReplace = jest.fn();
let mockInvoice: Record<string, unknown>;
let mockRole = "OPERATOR";

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    isAuthenticated: true,
    isLoading: false,
    user: { id: "u1", role: mockRole, firstName: "Ada", lastName: "Op", email: "a@example.com" },
    logout: jest.fn(),
  }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockRouterPush, replace: mockRouterReplace }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
// IF-8b: the CC list read answers at once with no list, so the send is not held for it (R-1766)
jest.mock("@/lib/api/invoice-cc", () => ({
  ...jest.requireActual("@/lib/api/invoice-cc"),
  useInvoiceCc: () => ({
    data: { recipients: [], automaticSends: false },
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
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

const PAGE_TOAST = {
  title: "This invoice can't be sent yet",
  description: "It doesn't match its order. Update it from the order, then send it again.",
  variant: "error",
  // lens-0845 (a): one control, which opens the update sheet in place; never "Open the invoice".
  action: { label: "Update from order", onClick: expect.any(Function) },
};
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
  orderId: "o-1",
});
const outOfStep = () =>
  refusal(409, {
    code: API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW,
    message: "RAW SERVER TEXT",
    invoiceId: "inv-1",
  });

const allToastText = () => JSON.stringify([...mockToast.mock.calls, ...mockGlobalToast.mock.calls]);
const mount = () =>
  renderWithProviders(<InvoiceDetailPage />, {
    queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
  });

describe("InvoiceDetailPage: an out-of-step Send is one toast, in fixed copy (B1659, lens-0845)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRole = "OPERATOR";
  });

  it("(i) Send by email: exactly the page's toast; the app-wide one stays quiet; nothing says 'open the invoice'", async () => {
    mockInvoice = draft("ap@acme.test");
    post.mockRejectedValue(outOfStep());
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: /^send$/i }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast).toHaveBeenCalledWith(PAGE_TOAST);
    expect(mockGlobalToast).not.toHaveBeenCalled();
    expect(allToastText()).not.toMatch(/open the invoice/i);
    expect(allToastText()).not.toContain("RAW SERVER TEXT");
  });

  it("(ii) Mark as sent: the same one toast, never 'Request failed'", async () => {
    mockInvoice = draft(null); // no email on file: Send opens the blocked dialog that offers Mark as Sent
    post.mockRejectedValue(outOfStep());
    mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^send$/i }));
    await user.click(await screen.findByRole("button", { name: /mark as sent/i }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast).toHaveBeenCalledWith(PAGE_TOAST);
    expect(mockGlobalToast).not.toHaveBeenCalled();
    expect(allToastText()).not.toMatch(/open the invoice|request failed/i);
  });

  it("(iv) the toast's Update from order opens the sheet in place: no navigation, still one toast", async () => {
    mockInvoice = draft("ap@acme.test");
    post.mockRejectedValue(outOfStep());
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: /^send$/i }));
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    act(() => mockToast.mock.calls[0][0].action.onClick());

    expect(await screen.findByRole("dialog", { name: "Update from order" })).toBeInTheDocument();
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(mockRouterReplace).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });

  it("(iii) a 500 with no code still reaches the app-wide handler", async () => {
    mockInvoice = draft("ap@acme.test");
    post.mockRejectedValue(refusal(500, { message: "boom" }));
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: /^send$/i }));

    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    expect(mockToast).not.toHaveBeenCalled();
  });
  it("(v) W-2528: a throttled Send shows the throttle sentence, not the generic 429 line", async () => {
    mockInvoice = draft("ap@acme.test");
    post.mockRejectedValue(
      refusal(429, { code: "EMAIL_SEND_THROTTLED", message: "RAW SERVER TEXT" }),
    );
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: /^send$/i }));

    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    expect(allToastText()).toContain(
      "Too many email tries for this one just now. Wait 15 minutes, then send it again.",
    );
    expect(mockToast).not.toHaveBeenCalled();
  });

  it("(vi) W-2529: an unhandled code is exactly one toast, never the raw server text", async () => {
    mockInvoice = draft("ap@acme.test");
    post.mockRejectedValue(refusal(400, { code: "SOMETHING_NEW", message: "RAW SERVER TEXT" }));
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: /^send$/i }));

    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    expect(mockToast).not.toHaveBeenCalled();
    expect(allToastText()).not.toContain("RAW SERVER TEXT");
  });

  const clickSend = async () => {
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: /^send$/i }));
  };
  const rejectSend = (code: string) =>
    post.mockRejectedValue(
      refusal(400, { code, message: "The invoice couldn't be emailed (smtp-fake-535)." }),
    );

  it.each([
    ["OPERATOR", "Ask an account admin to set up email.", []],
    ["TENANT_ADMIN", "Opening Email settings so you can configure it…", [["/settings?tab=email"]]],
  ])(
    "(vii) W-2549: EMAIL_NOT_CONFIGURED as %s is one toast, the page's",
    async (role, description, pushes) => {
      mockRole = role;
      mockInvoice = draft("ap@acme.test");
      rejectSend(API_ERROR_CODES.EMAIL_NOT_CONFIGURED);
      await clickSend();

      await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Email isn't set up yet", description }),
      );
      expect(mockGlobalToast).not.toHaveBeenCalled();
      expect(mockRouterPush.mock.calls).toEqual(pushes);
    },
  );

  const ADMIN_WORDS =
    "The email couldn't be sent. Check your email settings under Settings → Email, then try again. Also check that the customer's email address is right. You can also print or download the invoice, then mark it as sent.";
  const STAFF_WORDS =
    "The email couldn't be sent. Ask an account admin to check the email settings. Also check that the customer's email address is right. You can also print or download the invoice, then mark it as sent.";

  // Already sent: there is nothing to mark, so the modal neither offers it nor mentions it.
  const ADMIN_SENT_WORDS = ADMIN_WORDS.replace(", then mark it as sent", "");
  const STAFF_SENT_WORDS = STAFF_WORDS.replace(", then mark it as sent", "");

  it.each([
    ["TENANT_ADMIN", "DRAFT", "Email failed — invoice not sent", ADMIN_WORDS],
    ["OPERATOR", "DRAFT", "Email failed — invoice not sent", STAFF_WORDS],
    ["TENANT_ADMIN", "SENT", "Email failed", ADMIN_SENT_WORDS],
    ["OPERATOR", "SENT", "Email failed", STAFF_SENT_WORDS],
  ])(
    "(viii) W-2549: EMAIL_SEND_FAILED as %s on a %s invoice opens the modal only, no transport text",
    async (role, status, title, words) => {
      mockRole = role;
      mockInvoice = { ...draft("ap@acme.test"), status };
      rejectSend(API_ERROR_CODES.EMAIL_SEND_FAILED);
      await clickSend();

      const dialog = await screen.findByRole("dialog", { name: title });
      expect(dialog).toHaveAccessibleDescription(words);
      const offered = status === "DRAFT" ? 1 : 0;
      const modal = within(dialog);
      expect(modal.queryAllByRole("button", { name: "Mark as Sent" })).toHaveLength(offered);
      expect(
        modal.queryAllByText(
          "Marking as sent only updates the invoice status — no email goes out.",
        ),
      ).toHaveLength(offered);
      for (const name of ["Cancel", "Print", "Download PDF"])
        expect(modal.getByRole("button", { name })).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent("smtp-fake-535");
      expect(mockToast).not.toHaveBeenCalled();
      expect(mockGlobalToast).not.toHaveBeenCalled();
    },
  );

  it("(ix) W-2549: the delivery-lock refusal is one toast that says what to do", async () => {
    mockInvoice = draft("ap@acme.test");
    rejectSend("INVOICE_SENDS_AFTER_DELIVERY");
    await clickSend();

    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    expect(allToastText()).toContain(
      "You can send this invoice once its order is delivered or picked up. To change what's billed, edit the order. If the invoice doesn't match the order, choose Update from order.",
    );
    expect(allToastText()).not.toContain("smtp-fake-535");
    expect(mockToast).not.toHaveBeenCalled();
  });

  it.each([API_ERROR_CODES.EMAIL_SEND_FAILED, API_ERROR_CODES.EMAIL_NOT_CONFIGURED])(
    "(x) W-2549: %s after the page is left is the app-wide toast, exactly once",
    async (code) => {
      mockInvoice = draft("ap@acme.test");
      let reject!: (error: Error) => void;
      post.mockReturnValue(new Promise((_resolve, rej) => (reject = rej)));
      const view = mount();
      await userEvent.setup().click(screen.getByRole("button", { name: /^send$/i }));
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1));

      view.unmount();
      await act(async () => reject(refusal(400, { code, message: "RAW SERVER TEXT" })));

      await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
      expect(mockToast).not.toHaveBeenCalled();
      expect(allToastText()).not.toContain("RAW SERVER TEXT");
    },
  );

  it("(vii) W-2529: an unhandled Mark as Sent error is exactly one toast, the app-wide one", async () => {
    mockInvoice = draft(null);
    post.mockRejectedValue(refusal(500, { message: "boom" }));
    mount();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /^send$/i }));
    await user.click(await screen.findByRole("button", { name: /mark as sent/i }));

    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    expect(mockToast).not.toHaveBeenCalled();
  });
});
