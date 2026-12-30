import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, renderWithProviders, waitFor } from "@/test-utils/render";
import { API_ERROR_CODES } from "@routeflow/types";
import { refusal } from "@/test-utils/global-error-toast";
import { SendInvoiceModal } from "./SendInvoiceModal";

/** W-3455: the window after delivery sends the version behind the total it shows. */
const mockToast = jest.fn();
const mockPush = jest.fn();
const post = jest.fn();
const get = jest.fn();

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("next/navigation", () => ({
  ...jest.requireActual("next/navigation"),
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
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
    get: (...a: unknown[]) => get(...a),
    patch: jest.fn(),
  },
}));

const V1 = "2026-12-01T10:00:00.000Z";
const V2 = "2026-12-01T11:00:00.000Z";
const DATA = {
  invoiceId: "inv-1",
  updatedAt: V1,
  customerId: "c-1",
  invoiceNumber: "INV-0014",
  total: 20,
  customerName: "Acme Foods",
  customerEmail: "ap@acme.test",
};
const onClose = jest.fn();
const mount = (issuePrompt = false) =>
  renderWithProviders(<SendInvoiceModal data={{ ...DATA, issuePrompt }} onClose={onClose} />);
const press = async (name: RegExp) =>
  userEvent.setup().click(await screen.findByRole("button", { name }));

describe("SendInvoiceModal: the invoice changed since the window opened (W-3455)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    post.mockReset();
  });

  it("Email stopped: says so, closes and opens the invoice", async () => {
    post.mockRejectedValue(refusal(409, { code: API_ERROR_CODES.INVOICE_STALE }));
    get.mockResolvedValue({ data: { id: "inv-1", updatedAt: V2, total: "15" } });
    mount();
    await press(/^email invoice/i);

    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/invoices/inv-1"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledTimes(1);
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title:
          "This invoice changed after you opened it, so this press sent nothing. Here is the latest.",
      }),
    );
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1].expectedUpdatedAt).toBe(V1);
  });

  it.each([
    ["emailed earlier, now overdue: goes out", "c-1", 2],
    ["now another customer's: nothing goes out", "c-2", 1],
  ])("the same total, %s", async (_why, customerId, posts) => {
    post
      .mockRejectedValueOnce(refusal(409, { code: API_ERROR_CODES.INVOICE_STALE }))
      .mockResolvedValue({ data: { sentTo: "ap@acme.test" } });
    const sendState = { state: "unchanged", lastSentAt: "2026-12-01T09:00:00.000Z" };
    const now = { id: "inv-1", updatedAt: V2, total: "20", customerId, sendState };
    get.mockResolvedValue({ data: now });
    mount();
    await press(/^email invoice/i);
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledTimes(posts);
    expect(mockPush).toHaveBeenCalledTimes(posts === 1 ? 1 : 0);
  });

  it("Issue, then Email: nothing is emailed before, and the email names the version the issue answered with", async () => {
    post
      .mockResolvedValueOnce({ data: { updatedAt: V2, sentAt: V2 } })
      .mockResolvedValue({ data: { sentTo: "ap@acme.test" } });
    mount(true);
    expect(screen.getByRole("button", { name: /^issue and email/i })).toBeInTheDocument();
    await press(/^issue invoice/i);
    await screen.findByText("Invoice issued. No email was sent.");
    expect(post.mock.calls.map((c) => c[0])).toEqual(["/invoices/inv-1/send"]);
    await press(/^email invoice/i);

    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls.map((c) => c[1].expectedUpdatedAt)).toEqual([V1, V2]);
    await screen.findByText("Email sent to ap@acme.test");
    expect(screen.queryByText(/No email was sent/)).toBeNull();
  });

  it("the address was corrected after the window opened: none is sent, and it names the one it went to (W-3745)", async () => {
    post.mockResolvedValue({ data: { sentTo: "new@acme.test" } });
    mount();
    await press(/^email invoice/i);
    await screen.findByText("Email sent to new@acme.test");
    expect(post.mock.calls[0][1]).not.toHaveProperty("email");
  });

  it.each([
    [/^issue invoice/i, /^issue and email/i],
    [/^issue and email/i, /^issue invoice/i],
  ])("while %s runs, %s is greyed", async (first, second) => {
    post.mockReturnValue(new Promise(() => {}));
    mount(true);
    await press(first);
    await waitFor(() => expect(screen.getByRole("button", { name: second })).toBeDisabled());
    expect(post).toHaveBeenCalledTimes(1);
  });
});

describe("SendInvoiceModal: the email had already gone (W-3664)", () => {
  const already = { success: true, sentTo: "ap@acme.test", alreadyEmailed: true };
  const latest = {
    id: "inv-1",
    updatedAt: V2,
    total: "20",
    customerId: "c-1",
    sendState: { state: "unchanged", lastSentAt: V2, lastSentTo: "ap@acme.test" },
  };
  /** The server's rule: a repeat until the press names the last email; then only at the current version. */
  const server = async (_url: string, body: Record<string, unknown>) => {
    if (body.shownLastSentAt !== V2) return { data: already };
    if (body.expectedUpdatedAt !== V2) throw refusal(409, { code: API_ERROR_CODES.INVOICE_STALE });
    return { data: { success: true, sentTo: "ap@acme.test" } };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    post.mockReset().mockImplementation(server);
    get.mockReset().mockResolvedValue({ data: latest });
  });

  it.each([
    ["issued", false, /^email invoice/i],
    ["a draft", true, /^issue and email/i],
  ])(
    "a colleague emailed it, %s: nothing new; Email again sends a second",
    async (_n, draft, name) => {
      mount(draft);
      await press(name);
      const again = await screen.findByRole("button", { name: /^email again/i });
      expect(mockToast.mock.calls).toEqual([
        [{ title: "Already emailed to ap@acme.test. Nothing new was sent.", variant: "info" }],
      ]);
      expect(screen.queryByText(/^Email sent to|No email was sent/)).toBeNull();
      expect(screen.queryByRole("button", { name: /^issue/i })).toBeNull();

      await userEvent.setup().click(again);
      await screen.findByText("Email sent to ap@acme.test");
      expect(mockToast).toHaveBeenLastCalledWith(
        expect.objectContaining({ title: "Invoice emailed", variant: "success" }),
      );
    },
  );

  it("the total moved since this window opened: Email again sends nothing and opens the invoice", async () => {
    get.mockResolvedValue({ data: { ...latest, total: "15" } });
    mount();
    await press(/^email invoice/i);
    await press(/^email again/i);
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/invoices/inv-1"));
    expect(screen.queryByText(/^Email sent to/)).toBeNull();
  });

  it("the latest could not be read: still says so, and the next press asks again", async () => {
    get.mockRejectedValueOnce(refusal(500, {}));
    mount();
    await press(/^email invoice/i);
    await press(/^email again/i);
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(2));
    await press(/^email again/i);
    await screen.findByText("Email sent to ap@acme.test");
  });

  it.each([
    ["a draft", true, /^issue and email/i, "The email went out. The invoice is not issued yet."],
    ["issued", false, /^email invoice/i, "The email went out."],
  ])(
    "the email went, %s, the invoice did not follow: a true title",
    async (_n, draft, name, title) => {
      const message = "Emailed to ap@acme.test. The next step.";
      post.mockRejectedValue(
        refusal(503, { code: API_ERROR_CODES.INVOICE_SENT_STATUS_PENDING, message }),
      );
      mount(draft);
      await press(name);
      await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title, description: message, variant: "warning" }),
      );
    },
  );
});
