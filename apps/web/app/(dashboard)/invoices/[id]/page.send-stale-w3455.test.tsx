import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, screen, renderWithProviders, waitFor, within } from "@/test-utils/render";
import { API_ERROR_CODES } from "@routeflow/types";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import InvoiceDetailPage from "./page";

/**
 * W-3455: each send door of the invoice page names the version the person was shown. When the invoice changed since,
 * the page says so once and the next press sends the latest. The REAL read and send hooks run here.
 */
const mockToast = jest.fn(); // the page-local toast (useToast)
const mockGlobalToast = jest.fn(); // the app-wide MutationCache handler
const post = jest.fn();
let mockServer: Record<string, unknown>;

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
      role: "OPERATOR",
      firstName: "Ada",
      lastName: "Op",
      email: "a@example.com",
    },
    logout: jest.fn(),
  }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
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
    post: (...a: unknown[]) => post(...a),
    get: (url: string) =>
      url === "/invoices/inv-1"
        ? Promise.resolve({ data: mockServer })
        : Promise.reject(new Error("not stubbed")),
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
    useInvoice: actual.useInvoice,
    useSendInvoice: actual.useSendInvoice,
    useSendInvoiceEmail: actual.useSendInvoiceEmail,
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

const V1 = "2026-12-01T10:00:00.000Z";
const V2 = "2026-12-01T11:00:00.000Z";
const SENTENCE =
  "This invoice changed after you opened it, so this press sent nothing. Here is the latest.";
const EMAILED = { state: "unchanged", lastSentAt: V1, lastSentTo: "ap@acme.test" };
const invoice = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "DRAFT",
  updatedAt: V1,
  total: "20.00",
  paidAmount: "0",
  balanceDue: "20.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods", email: "ap@acme.test" },
  items: [],
  payments: [],
  orderId: "o-1",
  ...over,
});
const changed = (over: Record<string, unknown> = {}) =>
  invoice({ updatedAt: V2, total: "15.00", balanceDue: "15.00", ...over });

/** The first post is refused as stale; by then the server holds the newer invoice. */
const staleOnce = (latest: Record<string, unknown>) =>
  post
    .mockImplementationOnce(async () => {
      mockServer = latest;
      throw refusal(409, { code: API_ERROR_CODES.INVOICE_STALE, message: "RAW SERVER TEXT" });
    })
    .mockResolvedValue({ data: { sentTo: "ap@acme.test" } });

const mount = () => {
  const client = queryClientWithGlobalErrorToast(mockGlobalToast);
  renderWithProviders(<InvoiceDetailPage />, { queryClient: client });
  return client;
};
const press = async (name: RegExp) =>
  userEvent.setup().click(await screen.findByRole("button", { name }));
const confirmEmailAgain = async () =>
  userEvent
    .setup()
    .click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Email again" }));
const expectOneStoppedToast = async () => {
  await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
  expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: SENTENCE }));
  expect(mockGlobalToast).not.toHaveBeenCalled();
  expect(JSON.stringify(mockToast.mock.calls)).not.toMatch(/someone else|RAW SERVER TEXT/);
  expect(post).toHaveBeenCalledTimes(1);
};
const versions = () => post.mock.calls.map((c) => c[1]?.expectedUpdatedAt);

describe("InvoiceDetailPage: a send of an invoice that changed stops (W-3455)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    post.mockReset();
  });

  it("Issue and email: one toast; the next press posts the latest version", async () => {
    mockServer = invoice();
    staleOnce(changed());
    mount();
    await press(/^issue and email$/i);
    await expectOneStoppedToast();

    await press(/^issue and email$/i);
    await waitFor(() => expect(versions()).toEqual([V1, V2]));
  });

  it("Email again: posts the version the dialog opened with, though the page moved on", async () => {
    mockServer = invoice({ status: "SENT", sendState: EMAILED });
    const latest = changed({ status: "SENT", sendState: EMAILED });
    staleOnce(latest);
    const client = mount();

    await press(/^email again$/i);
    await screen.findByRole("dialog");
    mockServer = latest;
    act(() => {
      client.setQueryData(["invoices", "inv-1"], latest);
    });
    await confirmEmailAgain();
    await expectOneStoppedToast();
    expect(versions()).toEqual([V1]);

    await press(/^email again$/i);
    await confirmEmailAgain();
    await waitFor(() => expect(versions()).toEqual([V1, V2]));
  });

  it("marked overdue since it was opened: goes out without a stop", async () => {
    mockServer = invoice({ status: "SENT", isOverdue: false, sendState: EMAILED });
    staleOnce(invoice({ status: "OVERDUE", isOverdue: true, updatedAt: V2, sendState: EMAILED }));
    mount();

    await press(/^email again$/i);
    await confirmEmailAgain();

    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: expect.stringMatching(/invoice emailed$/),
        variant: "success",
      }),
    );
    expect(versions()).toEqual([V1, V2]);
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });

  it("Issue invoice with no email on file: one toast; the next press posts the latest", async () => {
    const customer = { id: "c1", businessName: "Acme Foods", email: null };
    mockServer = invoice({ customer });
    staleOnce(changed({ customer }));
    mount();
    await press(/^issue invoice$/i);
    await expectOneStoppedToast();

    await press(/^issue invoice$/i);
    await waitFor(() => expect(versions()).toEqual([V1, V2]));
  });
});

describe("InvoiceDetailPage: issue a draft without emailing it (W-3600)", () => {
  const button = (name: string) => screen.findByRole("button", { name });
  const urls = () => post.mock.calls.map((c) => c[0]);
  const emailedBefore = { state: "changedSinceSent", lastSentAt: V1, lastSentTo: "ap@acme.test" };

  beforeEach(() => {
    jest.clearAllMocks();
    post.mockReset().mockResolvedValue({ data: { sentTo: "ap@acme.test" } });
    mockServer = invoice();
  });

  it.each([
    ["with an address", "ap@acme.test"],
    ["with no address", null],
  ])("Issue invoice %s: one press, issued, nothing emailed", async (_name, email) => {
    mockServer = invoice({ customer: { id: "c1", businessName: "Acme Foods", email } });
    mount();
    const issue = await button("Issue invoice");
    fireEvent.click(issue);
    fireEvent.click(issue); // before the first press is even drawn
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(urls()).toEqual(["/invoices/inv-1/send"]);
    expect(mockToast).toHaveBeenCalledWith({
      title: "Invoice issued",
      description: "No email was sent.",
      variant: "success",
    });
  });

  it("Issue invoice from the keyboard: focus moves on to Record payment", async () => {
    post.mockImplementation(async () => {
      mockServer = invoice({ status: "SENT", updatedAt: V2 });
      return { data: {} };
    });
    mount();
    (await button("Issue invoice")).focus();
    await userEvent.setup().keyboard("{Enter}");
    await waitFor(() => expect(screen.getByTestId("record-payment-trigger")).toHaveFocus());
  });

  it("Issue and email: one email, and it is the second button", async () => {
    mount();
    const email = await button("Issue and email");
    const issue = await button("Issue invoice");
    expect(issue.compareDocumentPosition(email)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    fireEvent.click(email);
    fireEvent.click(email);
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(urls()).toEqual(["/invoices/inv-1/send-email"]);
  });

  it("the page still shows the old address: no address is sent, and the toast names the one it went to (W-3745)", async () => {
    post.mockResolvedValue({ data: { sentTo: "new@acme.test" } });
    mount();
    fireEvent.click(await button("Issue and email"));
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][1]).not.toHaveProperty("email");
    expect(JSON.stringify(mockToast.mock.calls)).toContain("new@acme.test");
  });

  it("issues the version on the screen, not the one first opened", async () => {
    const client = queryClientWithGlobalErrorToast(mockGlobalToast);
    client.setQueryData(["invoices", "inv-1"], mockServer);
    renderWithProviders(<InvoiceDetailPage />, { queryClient: client });
    await button("Issue invoice");
    mockServer = changed();
    act(() => {
      client.setQueryData(["invoices", "inv-1"], mockServer);
    });
    await press(/^issue invoice$/i);
    await waitFor(() => expect(versions()).toEqual([V2]));
  });

  it.each([
    ["Issue invoice", "Issue and email"],
    ["Issue and email", "Issue invoice"],
  ])("while %s runs, %s is greyed and posts nothing", async (first, second) => {
    post.mockReturnValue(new Promise(() => {}));
    mount();
    const user = userEvent.setup();
    await user.click(await button(first));
    await waitFor(() => expect(screen.getByRole("button", { name: first })).toBeDisabled());
    const other = screen.getByRole("button", { name: second });
    expect(other).toBeDisabled();
    expect(other).toHaveAttribute("aria-busy", "false");
    await user.click(other);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("a reopened draft that was emailed: Issue and email still asks first", async () => {
    mockServer = invoice({ sendState: emailedBefore });
    mount();
    await press(/^issue and email$/i);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("It has changed since it was sent.");
    expect(post).not.toHaveBeenCalled();
    await userEvent.setup().click(within(dialog).getByRole("button", { name: "Issue and email" }));
    await waitFor(() => expect(urls()).toEqual(["/invoices/inv-1/send-email"]));
  });

  it("already issued, no address: the window offers nothing to issue", async () => {
    mockServer = invoice({
      status: "SENT",
      customer: { id: "c1", businessName: "Acme Foods", email: null },
    });
    mount();
    expect(screen.queryByRole("button", { name: "Issue invoice" })).toBeNull();
    await press(/^email invoice$/i);
    const dialog = await screen.findByRole("dialog", { name: "No email on file" });
    expect(within(dialog).queryByRole("button", { name: /issue|mark as sent/i })).toBeNull();
    expect(dialog).not.toHaveTextContent(/issue|mark/i);
  });
});

describe("InvoiceDetailPage: the email had already gone (W-3664)", () => {
  const never = { state: "never", lastSentAt: null, lastSentTo: null };
  const theirs = { state: "unchanged", lastSentAt: V2, lastSentTo: "ap@acme.test" };
  const shownSent = () => post.mock.calls.map((c) => c[1]?.shownLastSentAt);

  beforeEach(() => {
    jest.clearAllMocks();
    post.mockReset();
  });

  it("a colleague emailed it, this old page presses Email: nothing new; Email again sends a second", async () => {
    mockServer = invoice({ status: "SENT", sendState: never });
    post
      .mockImplementationOnce(async () => {
        mockServer = invoice({ status: "SENT", updatedAt: V2, sendState: theirs });
        return { data: { success: true, sentTo: "ap@acme.test", alreadyEmailed: true } };
      })
      .mockResolvedValue({ data: { success: true, sentTo: "ap@acme.test" } });
    mount();
    await press(/^email invoice$/i);
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast).toHaveBeenCalledWith({
      title: "Already emailed to ap@acme.test. Nothing new was sent.",
      variant: "info",
    });
    // the page already knows of their email when it speaks, so the next press is a wanted second one
    expect(screen.queryByRole("button", { name: "Email invoice" })).toBeNull();

    await press(/^email again$/i);
    await confirmEmailAgain();
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(2));
    expect(shownSent()).toEqual([null, V2]);
    expect(versions()).toEqual([V1, V2]);
    expect(mockToast).toHaveBeenLastCalledWith(
      expect.objectContaining({ title: "Final invoice emailed", variant: "success" }),
    );
  });

  it.each([
    ["DRAFT", /^issue and email$/i, "The email went out. The invoice is not issued yet."],
    ["SENT", /^email invoice$/i, "The email went out."],
  ])("the email went, a %s invoice did not follow: one true toast", async (status, name, title) => {
    mockServer = invoice({ status });
    const message = "Emailed to ap@acme.test. The next step.";
    post.mockRejectedValue(
      refusal(503, { code: API_ERROR_CODES.INVOICE_SENT_STATUS_PENDING, message }),
    );
    mount();
    await press(name);
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title, description: message, variant: "warning" }),
    );
    expect(mockGlobalToast).not.toHaveBeenCalled();
  });
});
