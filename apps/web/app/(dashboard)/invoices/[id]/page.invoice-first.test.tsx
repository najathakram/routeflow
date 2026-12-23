import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, renderWithProviders, waitFor, within } from "@/test-utils/render";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import InvoiceDetailPage from "./page";

/**
 * W-2627: "Issue invoice" and "Discard draft" on a saved invoice-first draft. The REAL useIssueSale and useDeleteOrder
 * run under the REAL app-wide mutation handler, so a second toast for one press cannot hide behind a mocked hook.
 */

const mockToast = jest.fn(); // the page's own toast (useToast)
const mockGlobalToast = jest.fn(); // the app-wide MutationCache handler
const mockPost = jest.fn();
const mockDelete = jest.fn();
const mockPush = jest.fn();
let mockInvoice: Record<string, unknown>;
let mockFetching = false;
let mockReadError = false;
const mockRefetch = jest.fn();
let mockDenied: string[] = [];
let mockFirst = false;

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    isAuthenticated: true,
    isLoading: false,
    user: {
      id: "u1",
      role: "TENANT_ADMIN",
      firstName: "Ada",
      lastName: "Op",
      email: "a@acme.test",
    },
    logout: jest.fn(),
  }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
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
  apiClient: {
    post: (...a: unknown[]) => mockPost(...a),
    delete: (...a: unknown[]) => mockDelete(...a),
    get: jest.fn(() => Promise.resolve({ data: {} })),
    patch: jest.fn(),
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
    useIssueSale: actual.useIssueSale,
    useVoidInvoice: actual.useVoidInvoice,
    useInvoice: () => ({
      data: mockInvoice,
      isLoading: false,
      isError: mockReadError,
      isFetching: mockFetching,
      refetch: mockRefetch,
    }),
  };
});
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
jest.mock("@/lib/invoice-first-business", () => ({
  ...jest.requireActual("@/lib/invoice-first-business"),
  useInvoiceFirstBusiness: () => mockFirst,
}));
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
jest.mock("../../orders/_components/LicenseGuardModal", () => ({
  LicenseGuardModal: (p: { orderId?: string; onResolved: () => void; onRemoveLines?: unknown }) => (
    <div role="dialog" aria-label="License guard">
      <span>order {p.orderId}</span>
      {p.onRemoveLines ? <span>remove exit</span> : null}
      <button type="button" onClick={p.onResolved}>
        License added
      </button>
    </div>
  ),
}));

const line = (id: string) => ({
  id,
  description: `Widget ${id}`,
  qty: 1,
  unitPrice: "17.50",
  lineTotal: "17.50",
});
const DRAFT = {
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "DRAFT",
  total: "35.00",
  paidAmount: "0",
  balanceDue: "35.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  updatedAt: "2026-09-01T10:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods", email: "ap@acme.test" },
  items: [line("a"), line("b")],
  payments: [],
  orderId: "o-1",
  order: { status: "DRAFT", orderNumber: "14" },
  orderRevisionNumber: 3,
  pendingMirror: true,
  sendLocked: { reason: "SENDS_AFTER_DELIVERY" },
  issueSaleOffered: true,
};
const BODY = {
  expectedUpdatedAt: "2026-09-01T10:00:00.000Z",
  expectedOrderRevisionNumber: 3,
};
const UNKNOWN = /trying again is safe/i;
const CHANGED = "This invoice changed after you opened it.";

const mount = () => {
  const view = renderWithProviders(<InvoiceDetailPage />, {
    queryClient: queryClientWithGlobalErrorToast(mockGlobalToast),
  });
  return { ...view, user: userEvent.setup() };
};
const bar = () => screen.getByTestId("invoice-action-bar");
const issueButton = () => screen.queryByRole("button", { name: "Issue invoice" });
const confirm = () => screen.queryByRole("dialog", { name: /^issue invoice INV-0014/i });
const confirmIssue = () => within(confirm()!).getByRole("button", { name: /^issue invoice$/i });
async function openConfirm(user: ReturnType<typeof userEvent.setup>) {
  await user.click(issueButton()!);
  return screen.findByRole("dialog", { name: /^issue invoice INV-0014/i });
}
async function issue(user: ReturnType<typeof userEvent.setup>) {
  await openConfirm(user);
  await user.click(confirmIssue());
}
const toasts = () => mockToast.mock.calls.length + mockGlobalToast.mock.calls.length;
const moreItems = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(within(bar()).getByRole("button", { name: "More actions" }));
  return screen.getAllByRole("menuitem").map((m) => m.textContent!.trim());
};

beforeEach(() => {
  jest.clearAllMocks();
  mockInvoice = { ...DRAFT };
  mockFetching = false;
  mockReadError = false;
  mockDenied = [];
  mockFirst = false;
  mockPost.mockResolvedValue({ data: { ...DRAFT, status: "SENT", issueSaleOffered: false } });
  mockDelete.mockResolvedValue({ data: {} });
  mockRefetch.mockResolvedValue({ data: DRAFT, isError: false });
});

describe("W-2627: a saved invoice-first draft", () => {
  it("leads with Issue invoice and drops the order and send controls", () => {
    mount();
    expect(within(bar()).getByRole("button", { name: "Issue invoice" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /email|send/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /update from order/i })).toBeNull();
    expect(within(bar()).getByRole("link", { name: "Edit" })).toBeInTheDocument();
    expect(screen.queryByText("Linked Order")).toBeNull();
    expect(screen.queryByText(/this invoice follows/i)).toBeNull();
    expect(screen.getByTestId("whats-next-banner")).toHaveTextContent(/issue this invoice/i);
    expect(screen.getByTestId("whats-next-banner")).not.toHaveTextContent(/send it/i);
  });

  it("offers Edit but no Send even where the server sends no pending-mirror lock", () => {
    mockInvoice = { ...DRAFT, pendingMirror: false, sendLocked: null };
    mount();
    expect(within(bar()).getByRole("link", { name: "Edit" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /email|send/i })).toBeNull();
  });

  it("a draft whose goods already left keeps Edit, has no Discard, and says stock went out", async () => {
    // a repeating run that could not email leaves one (recurring-sale.db.spec.ts T15)
    mockInvoice = {
      ...DRAFT,
      order: { ...DRAFT.order, status: "DELIVERED" },
      pendingMirror: false,
      sendLocked: null,
    };
    const { user } = mount();
    expect(within(bar()).getByRole("link", { name: "Edit" })).toHaveAttribute(
      "href",
      "/invoices/inv-1/edit",
    );
    const dialog = await openConfirm(user);
    expect(dialog).toHaveTextContent("Stock already went out. The invoice is marked sent");
    expect(dialog).not.toHaveTextContent(/stock goes out now/i);
    await user.click(within(dialog).getByRole("button", { name: "Not yet" }));
    expect(await moreItems(user)).not.toContain("Discard draft");
  });

  // W-2672 with W-2627: the server opens the lines AND offers the issue on the same draft
  const SAVED = { ...DRAFT, editAction: "EDIT_ORDER", linesEditableBeforeDelivery: true };

  it("W-2672: a saved draft offers Edit (the invoice's own page) beside Issue, nothing about an order", () => {
    mockInvoice = SAVED;
    mount();
    expect(issueButton()).toBeInTheDocument();
    expect(within(bar()).getByRole("link", { name: "Edit" })).toHaveAttribute(
      "href",
      "/invoices/inv-1/edit",
    );
    expect(screen.queryByText(/edit on order|this invoice follows|update from order/i)).toBeNull();
  });

  it("W-2672: after a save on Edit, Issue is still offered and sends the saved version", async () => {
    const after = { ...SAVED, total: "29.00", updatedAt: "2026-09-02T09:00:00.000Z" };
    mockInvoice = after;
    mockRefetch.mockResolvedValue({ data: after, isError: false });
    const { user } = mount();
    expect(await openConfirm(user)).toHaveTextContent("$29.00");
    await user.click(confirmIssue());
    expect(mockPost).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ expectedUpdatedAt: after.updatedAt }),
    );
  });

  it("W-2672: an issued one has neither the draft words nor Discard", async () => {
    mockInvoice = {
      ...SAVED,
      status: "SENT",
      issueSaleOffered: false,
      linesEditableBeforeDelivery: false,
      pendingMirror: false,
      sendLocked: null,
    };
    const { user } = mount();
    expect(issueButton()).toBeNull();
    expect(screen.queryByTestId("whats-next-banner")?.textContent ?? "").not.toMatch(
      /issue this invoice/i,
    );
    expect(await moreItems(user)).not.toContain("Discard draft");
  });

  it("flag off is today's page", async () => {
    mockInvoice = { ...DRAFT, issueSaleOffered: false };
    const { user } = mount();
    expect(issueButton()).toBeNull();
    expect(screen.getByText("Linked Order")).toBeInTheDocument();
    expect(screen.getByText(/this invoice follows/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /update from order/i })).toBeInTheDocument();
    expect(await moreItems(user)).not.toContain("Discard draft");
  });

  it("the server's flag on a SENT invoice shows nothing", () => {
    mockInvoice = { ...DRAFT, status: "SENT", pendingMirror: false, sendLocked: null };
    mount();
    expect(issueButton()).toBeNull();
  });

  it("asks first, naming customer, total and line count, then posts those values once", async () => {
    const { user } = mount();
    const dialog = await openConfirm(user);
    expect(dialog).toHaveTextContent("Acme Foods");
    expect(dialog).toHaveTextContent("$35.00");
    expect(dialog).toHaveTextContent("2 lines");
    expect(dialog).toHaveTextContent(
      "Stock goes out now, the invoice is marked sent, and the customer gets your usual invoice notice.",
    );
    expect(within(dialog).getByRole("button", { name: "Not yet" })).toBeInTheDocument();
    expect(mockPost).not.toHaveBeenCalled();
    await user.dblClick(confirmIssue());
    await waitFor(() => expect(confirm()).toBeNull());
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledWith("/invoices/inv-1/issue-sale", BODY);
    expect(mockToast).toHaveBeenCalledWith({ title: "Invoice issued", variant: "success" });
    expect(toasts()).toBe(1);
  });

  it("promises no email when none is on record", async () => {
    mockInvoice = { ...DRAFT, customer: { id: "c1", businessName: "Acme Foods", email: null } };
    const { user } = mount();
    const dialog = await openConfirm(user);
    expect(dialog).toHaveTextContent("marked sent. This customer has no email on file.");
    expect(dialog).not.toHaveTextContent(/notice/);
  });

  it("the words and the body stay on the read it opened with", async () => {
    const view = mount();
    await openConfirm(view.user);
    mockInvoice = {
      ...DRAFT,
      total: "99.00",
      items: [line("a")],
      updatedAt: "2026-09-02T10:00:00.000Z",
      orderRevisionNumber: 4,
    };
    view.rerender(<InvoiceDetailPage />);
    expect(confirm()).toHaveTextContent("$35.00");
    expect(confirm()).toHaveTextContent("2 lines");
    await view.user.click(confirmIssue());
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    expect(mockPost).toHaveBeenCalledWith("/invoices/inv-1/issue-sale", BODY);
  });

  it("waits for a running read, joining it, and opens on its answer", async () => {
    mockFetching = true;
    let done!: (r: unknown) => void;
    mockRefetch.mockReturnValue(new Promise((r) => (done = r)));
    const { user } = mount();
    await user.click(issueButton()!);
    expect(confirm()).toBeNull();
    expect(mockRefetch).toHaveBeenCalledWith({ cancelRefetch: false });
    done({ data: { ...DRAFT, total: "40.00" }, isError: false });
    expect(await screen.findByRole("dialog", { name: /INV-0014/ })).toHaveTextContent("$40.00");
  });

  it("a failed read does not open, and says so once though the page turns to not found", async () => {
    mockFetching = true;
    mockRefetch.mockImplementation(async () => {
      mockReadError = true; // the joined read is this page's own query: its failure flips the page too
      return { data: DRAFT, isError: true, error: refusal(500, {}) };
    });
    const { user } = mount();
    await user.click(issueButton()!);
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast).toHaveBeenCalledWith({
      title: "Couldn't read this invoice. Refresh and try again.",
      variant: "error",
    });
    expect(screen.getByText("Invoice not found.")).toBeInTheDocument();
    expect(confirm()).toBeNull();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it("does not open when it can no longer be issued, and says so once on the page", async () => {
    mockFetching = true;
    mockRefetch.mockResolvedValue({ data: { ...DRAFT, status: "SENT" }, isError: false });
    const { user } = mount();
    await user.click(issueButton()!);
    expect(await screen.findByRole("alert")).toHaveTextContent("This invoice can't be issued now.");
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(toasts()).toBe(0);
    expect(confirm()).toBeNull();
  });

  it.each([
    "INVOICE_STALE",
    "ORDER_REVISION_STALE",
    "CONCURRENT_UPDATE",
    "ORDER_CHANGED_DURING_EDIT",
  ])("%s closes the confirm, says it changed, and re-reads once", async (code) => {
    const error = refusal(409, { code, message: "RAW" });
    mockPost.mockRejectedValueOnce(error);
    const { user } = mount();
    await issue(user);
    expect(await screen.findByRole("alert")).toHaveTextContent(CHANGED);
    // The shared sentence never shows: it has no words for INVOICE_STALE or ORDER_REVISION_STALE (a bare 409 reads
    // "clashes with something that already exists"), so the page owns these.
    expect(document.body).not.toHaveTextContent(genericToastCopy(error));
    expect(confirm()).toBeNull();
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(toasts()).toBe(0);
    await openConfirm(user);
    expect(screen.queryByText(CHANGED)).toBeNull();
  });

  it("INVOICE_ISSUE_NOT_AVAILABLE shows its own line the same way", async () => {
    mockPost.mockRejectedValueOnce(
      refusal(409, { code: "INVOICE_ISSUE_NOT_AVAILABLE", message: "RAW" }),
    );
    const { user } = mount();
    await issue(user);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This invoice can't be issued from here. Refresh the page and check it.",
    );
    expect(confirm()).toBeNull();
    expect(mockRefetch).toHaveBeenCalledTimes(1);
    expect(toasts()).toBe(0);
  });

  it.each([
    ["a stock refusal", refusal(400, { code: "INSUFFICIENT_STOCK", message: "RAW" }), /quantity/i],
    ["a refusal with no code", refusal(400, { message: "RAW" }), /didn't go through/i],
    ["a refusal with an unmapped code", refusal(409, { code: "NEW_ONE", message: "RAW" }), /./],
  ])("%s is one message inside the confirm, which stays", async (_why, error, words) => {
    mockPost.mockRejectedValueOnce(error);
    const { user } = mount();
    await issue(user);
    const alert = await within(confirm()!).findByRole("alert");
    expect(alert).toHaveTextContent(words);
    expect(alert).not.toHaveTextContent("RAW");
    expect(toasts()).toBe(0);
  });

  it.each([
    ["a 5xx", refusal(502, {})],
    ["no answer", Object.assign(new Error("Network Error"), { code: "ERR_NETWORK", request: {} })],
  ])("after %s it says trying again is safe, and re-reads on close", async (_why, error) => {
    mockPost.mockRejectedValueOnce(error);
    const { user, queryClient } = mount();
    const invalidate = jest.spyOn(queryClient, "invalidateQueries");
    await issue(user);
    expect(await within(confirm()!).findByRole("alert")).toHaveTextContent(UNKNOWN);
    expect(toasts()).toBe(0);
    expect(invalidate).not.toHaveBeenCalled();
    await user.click(within(confirm()!).getByRole("button", { name: "Not yet" }));
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["invoices", "inv-1"] });
  });

  it("a restriction warning: Sell anyway resends the same values plus the reason", async () => {
    mockPost.mockRejectedValueOnce(
      refusal(409, {
        code: "RESTRICTION_WARNING",
        message: "x",
        warningHash: "rw1:abc",
        lines: [
          {
            lineKey: "n:0",
            productId: "p-1",
            displayName: "Widget",
            outcome: "BLOCK",
            rules: [{ id: "r1", states: ["CA"], legal: true, reasonText: "Restricted in CA." }],
          },
        ],
      }),
    );
    const view = mount();
    await issue(view.user);
    await view.user.type(await screen.findByLabelText(/reason/i), "Owner approved");
    mockInvoice = { ...DRAFT, updatedAt: "2026-09-02T10:00:00.000Z", orderRevisionNumber: 4 };
    view.rerender(<InvoiceDetailPage />);
    await view.user.click(screen.getByRole("button", { name: "Sell anyway" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(mockPost).toHaveBeenLastCalledWith("/invoices/inv-1/issue-sale", {
      ...BODY,
      restrictionOverrides: [{ lineKey: "n:0", reason: "Owner approved" }],
      warningHash: "rw1:abc",
    });
    await waitFor(() => expect(toasts()).toBe(1));
  });

  it("a licence refusal opens the shared dialog for the order, with no remove exit", async () => {
    mockPost.mockRejectedValueOnce(
      refusal(409, {
        code: "REGULATED_AUTH_REQUIRED",
        message: "x",
        blockedCategories: [{ categoryId: "cat-1", name: "Tobacco", reason: "MISSING" }],
      }),
    );
    const { user } = mount();
    await issue(user);
    const guard = await screen.findByRole("dialog", { name: "License guard" });
    expect(guard).toHaveTextContent("order o-1");
    expect(guard).not.toHaveTextContent("remove exit");
    expect(confirm()).toBeNull();
    await user.click(within(guard).getByRole("button", { name: "License added" }));
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(mockPost).toHaveBeenLastCalledWith("/invoices/inv-1/issue-sale", BODY);
  });

  it("over the credit limit opens the credit dialog this page's Send opens", async () => {
    mockPost.mockRejectedValueOnce(
      refusal(409, { code: "CREDIT_LIMIT_EXCEEDED", limit: 1000, exposure: 1100, message: "x" }),
    );
    const { user } = mount();
    await issue(user);
    expect(await screen.findByText("Credit limit exceeded")).toBeInTheDocument();
    expect(confirm()).toBeNull();
    expect(toasts()).toBe(0);
  });

  it("a read-only workspace refusal is said once", async () => {
    mockPost.mockRejectedValueOnce(refusal(403, { code: "READ_ONLY", message: "x" }));
    const { user } = mount();
    await issue(user);
    await waitFor(() => expect(mockGlobalToast).toHaveBeenCalledTimes(1));
    expect(mockToast).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a read-only workspace has Issue and Discard switched off", async () => {
    renderWithProviders(
      <ReadOnlyGateProvider view={{ status: "READ_ONLY" } as never}>
        <InvoiceDetailPage />
      </ReadOnlyGateProvider>,
    );
    expect(issueButton()).toBeDisabled();
    await moreItems(userEvent.setup());
    expect(screen.getByRole("menuitem", { name: /discard draft/i })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("Discard draft confirms, deletes the order and goes to the list", async () => {
    const { user } = mount();
    expect(await moreItems(user)).toContain("Discard draft");
    await user.click(screen.getByRole("menuitem", { name: "Discard draft" }));
    const dialog = await screen.findByRole("dialog", { name: /discard draft INV-0014/i });
    expect(dialog).toHaveTextContent("This deletes the draft invoice. You can't undo this.");
    expect(within(dialog).getByRole("button", { name: "Keep draft" })).toBeInTheDocument();
    expect(mockDelete).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Discard draft" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/invoices"));
    expect(mockDelete).toHaveBeenCalledWith("/orders/o-1");
    expect(mockToast).toHaveBeenCalledWith({ title: "Draft discarded", variant: "success" });
    expect(toasts()).toBe(1);
  });

  it.each([
    ["coded", refusal(409, { code: "CONCURRENT_UPDATE", message: "RAW" })],
    ["uncoded", refusal(400, { message: "This order can't be deleted." })],
  ])("a %s Discard error shows once, in the dialog", async (_kind, error) => {
    mockDelete.mockRejectedValueOnce(error);
    const { user } = mount();
    await moreItems(user);
    await user.click(screen.getByRole("menuitem", { name: "Discard draft" }));
    const dialog = await screen.findByRole("dialog", { name: /discard draft/i });
    await user.click(within(dialog).getByRole("button", { name: "Discard draft" }));
    expect(await within(dialog).findByRole("alert")).toBeInTheDocument();
    expect(toasts()).toBe(0);
    expect(mockPush).not.toHaveBeenCalled();
  });
});

describe("W-2860: a deliver-later draft (its goods went out when it was saved)", () => {
  const LATER = {
    ...DRAFT,
    order: { ...DRAFT.order, status: "PENDING" },
    deliverLater: true,
    voidCancelsSale: true,
  };
  const markDelivered = () => screen.getByRole("button", { name: "Mark delivered" });
  const box = () => screen.findByRole("dialog", { name: "Mark invoice INV-0014 delivered?" });

  it("leads with Mark delivered; the order stays reachable, nothing says to wait for the order", () => {
    mockInvoice = LATER;
    mount();
    expect(within(bar()).getByRole("button", { name: "Mark delivered" })).toBeInTheDocument();
    expect(issueButton()).toBeNull();
    expect(screen.queryByText(/this invoice follows|sends after delivery/i)).toBeNull();
    expect(screen.getByText("Linked Order")).toBeInTheDocument();
    expect(screen.getByTestId("whats-next-banner")).toHaveTextContent(
      "Mark this invoice delivered when the customer has the goods.",
    );
  });

  it.each([
    ["ap@acme.test", "The customer gets your usual invoice notice."],
    [null, "This customer has no email on file."],
  ])(
    "asks first in plain words (email %s), then posts what the box showed",
    async (email, says) => {
      mockInvoice = { ...LATER, customer: { ...DRAFT.customer, email } };
      const { user } = mount();
      await user.click(markDelivered());
      const dialog = await box();
      expect(dialog).toHaveTextContent(
        `The goods count as delivered today and the invoice is issued. Stock already went out when you saved it. ${says}`,
      );
      expect(within(dialog).getByRole("button", { name: "Not yet" })).toBeInTheDocument();
      await user.click(within(dialog).getByRole("button", { name: "Mark delivered" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(mockPost).toHaveBeenCalledWith("/invoices/inv-1/issue-sale", BODY);
      expect(mockToast).toHaveBeenCalledWith({
        title: "Marked delivered and invoice issued",
        variant: "success",
      });
      expect(toasts()).toBe(1);
    },
  );

  it("put on a route meanwhile: the refusal in the box names the stop", async () => {
    mockInvoice = LATER;
    mockPost.mockRejectedValueOnce(
      refusal(409, { code: "ORDER_DELIVERED_ON_ROUTE_STOP", message: "RAW" }),
    );
    const { user } = mount();
    await user.click(markDelivered());
    await user.click(within(await box()).getByRole("button", { name: "Mark delivered" }));
    expect(await within(await box()).findByRole("alert")).toHaveTextContent(
      "This order is on a delivery run. Complete its stop on the route",
    );
    expect(toasts()).toBe(0);
  });

  it("a promoted saved draft (issue later) keeps its own words", async () => {
    mockInvoice = { ...LATER, deliverLater: false, voidCancelsSale: false };
    const { user } = mount();
    expect(screen.queryByRole("button", { name: "Mark delivered" })).toBeNull();
    await user.click(issueButton()!);
    expect(await screen.findByRole("dialog", { name: "Issue invoice INV-0014" })).toHaveTextContent(
      "Stock already went out. The invoice is marked sent",
    );
  });

  it("Void invoice stays beside Discard draft and says what it does; its question is the same", async () => {
    mockInvoice = LATER;
    const { user } = mount();
    expect(await moreItems(user)).toEqual(
      expect.arrayContaining(["Void invoice", "Discard draft"]),
    );
    await user.click(screen.getByRole("menuitem", { name: "Void invoice" }));
    expect(await screen.findByRole("dialog", { name: "Void invoice?" })).toHaveTextContent(
      "The sale is cancelled too, and the goods go back in stock.",
    );
  });

  it("Discard draft says the goods go back", async () => {
    mockInvoice = LATER;
    const { user } = mount();
    const items = await moreItems(user);
    expect(items).toContain("Discard draft");
    await user.click(screen.getByRole("menuitem", { name: "Discard draft" }));
    const dialog = await screen.findByRole("dialog", { name: /discard draft INV-0014/i });
    expect(dialog).toHaveTextContent(
      "This deletes the draft invoice and puts the goods back in stock. You can't undo this.",
    );
    await user.click(within(dialog).getByRole("button", { name: "Discard draft" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/invoices"));
    expect(mockDelete).toHaveBeenCalledWith("/orders/o-1");
  });

  it("Discard draft is not shown to a person who can't delete orders", async () => {
    mockInvoice = LATER;
    mockDenied = ["ORDERS"];
    const { user } = mount();
    const items = await moreItems(user);
    expect(items).toContain("Void invoice");
    expect(items).not.toContain("Discard draft");
  });

  it("the voided invoice's goods come back on a draft: the message names both invoices", async () => {
    mockInvoice = LATER;
    mockPost.mockResolvedValue({
      data: {
        ...LATER,
        status: "SENT",
        leftAsDraft: [{ id: "inv-2", invoiceNumber: "INV-0015", total: 22 }],
      },
    });
    const { user } = mount();
    await user.click(markDelivered());
    await user.click(within(await box()).getByRole("button", { name: "Mark delivered" }));
    await waitFor(() => expect(toasts()).toBe(1));
    expect(mockToast).toHaveBeenCalledWith({
      title: "Marked delivered and invoice issued",
      description: "INV-0014 was issued. $22.00 on this sale isn't billed yet, see draft INV-0015.",
      variant: "success",
    });
  });

  it.each([
    [true, true, true],
    [true, undefined, false],
    [false, true, false],
  ])(
    "Void: the box promised a cancel %s, the server answers not cancelled %s: the message says so %s",
    async (promised, saleNotCancelled, says) => {
      mockInvoice = { ...LATER, voidCancelsSale: promised };
      mockPost.mockResolvedValue({ data: { ...LATER, status: "VOID", saleNotCancelled } });
      const { user } = mount();
      await moreItems(user);
      await user.click(screen.getByRole("menuitem", { name: "Void invoice" }));
      const dialog = await screen.findByRole("dialog", { name: "Void invoice?" });
      await user.type(within(dialog).getByRole("textbox"), "Wrong customer");
      await user.click(within(dialog).getByRole("button", { name: "Void invoice" }));
      await waitFor(() => expect(toasts()).toBe(1));
      expect(mockToast).toHaveBeenCalledWith(
        says
          ? {
              title: "Invoice voided",
              description:
                "The sale was not cancelled and its goods are still out. To cancel it, open its order.",
              variant: "warning",
            }
          : {
              title: "Invoice voided",
              description: "Invoice INV-0014 has been voided.",
              variant: "info",
            },
      );
    },
  );

  // The server offers it while the order is PENDING only, so everywhere else this is the page any order's draft has.
  const controls = async () => {
    const { user, unmount } = mount();
    const all = [
      ...within(bar())
        .getAllByRole("button")
        .map((b) => b.textContent),
      ...(await moreItems(user)),
      screen.queryByText("Linked Order") ? "Linked Order" : "",
      screen.getByTestId("whats-next-banner").textContent,
      screen.queryByText(/this invoice follows/i)?.textContent,
    ];
    unmount();
    return all;
  };
  it.each(
    [
      "DRAFT",
      "CONFIRMED",
      "OUT_FOR_DELIVERY",
      "PARTIALLY_DELIVERED",
      "DELIVERED",
      "REFUSED",
      "CANCELLED",
    ].flatMap((s) => [
      [s, true],
      [s, false],
    ]),
  )(
    "order %s, starts with invoices %s: every control of an ordinary draft",
    async (status, first) => {
      mockFirst = first as boolean;
      const waits = !["DELIVERED", "PARTIALLY_DELIVERED"].includes(status as string);
      const plain = {
        ...DRAFT,
        order: { ...DRAFT.order, status },
        issueSaleOffered: false,
        pendingMirror: waits,
        sendLocked: waits ? DRAFT.sendLocked : null,
      };
      mockInvoice = plain;
      const ordinary = await controls();
      mockInvoice = { ...plain, deliverLater: true, voidCancelsSale: status === "CONFIRMED" };
      expect(await controls()).toEqual(ordinary);
      if (!first && status === "DELIVERED")
        expect(ordinary).toEqual(
          expect.arrayContaining(["Linked Order", expect.stringMatching(/send|email/i)]),
        );
    },
  );
});

it("W-2860: a deliver-later sale cancelled by Void has no Unvoid; Sell again opens it as a new sale", async () => {
  mockInvoice = {
    ...DRAFT,
    status: "VOID",
    issueSaleOffered: false,
    pendingMirror: false,
    sendLocked: null,
    customerId: "c-1",
    order: { ...DRAFT.order, status: "CANCELLED" },
  };
  const { user } = mount();
  expect(await moreItems(user)).not.toContain("Unvoid");
  await user.click(screen.getByRole("menuitem", { name: "Sell again" }));
  expect(mockPush).toHaveBeenCalledWith("/invoices/new?customerId=c-1&orderId=o-1");
});

describe("W-2857: Unvoid on a void invoice", () => {
  const realMatchMedia = window.matchMedia;
  const setNarrow = (narrow: boolean) =>
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: narrow && query.includes("max-width"),
        media: query,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
      }),
    });
  afterEach(() =>
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: realMatchMedia,
    }),
  );

  it.each([
    ["CANCELLED", false],
    ["DELIVERED", true],
  ])("order %s: offered %s, in the bar and in the folded menu", async (status, offered) => {
    mockInvoice = {
      ...DRAFT,
      status: "VOID",
      issueSaleOffered: false,
      pendingMirror: false,
      sendLocked: null,
      order: { ...DRAFT.order, status },
    };
    setNarrow(false);
    const wide = mount();
    expect(within(bar()).queryByRole("button", { name: "Unvoid" }) !== null).toBe(offered);
    wide.unmount();
    setNarrow(true);
    const { user } = mount();
    expect((await moreItems(user)).includes("Unvoid")).toBe(offered);
  });
});
