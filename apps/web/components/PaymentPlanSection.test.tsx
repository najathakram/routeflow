import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { previewRoute } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/**
 * W-2158: a post-delivery draft is listed as "Not issued yet" with "Issue and pay". The tap is the existing no-email
 * send (POST /invoices/:id/send), then the plan is read again with the typed amount kept.
 */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
let mockDenied: string[] = [];
let mockRole = "OPERATOR"; // STAFF holds no SPLIT_PAYMENT_BY_HAND grant but may still send
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: mockRole } }),
}));
const OPEN_A = {
  id: "a",
  invoiceNumber: "INV-A",
  issueDate: "2026-08-01T00:00:00.000Z",
  balanceDue: 100,
};
const DRAFT = {
  id: "d",
  invoiceNumber: "INV-123",
  issueDate: "2026-09-01T00:00:00.000Z",
  balanceDue: 45,
};
let sent = false;
let version = "2026-09-02T00:00:00.000Z"; // the version the plan was read from
let unsentBalance = 45; // what the draft shows before the send
let afterBalance: number | null = 45; // what is due after it (credit on the send lowers it; null = paid in full)
const mockPreview = jest.fn(
  previewRoute(
    () =>
      sent
        ? [OPEN_A, ...(afterBalance == null ? [] : [{ ...DRAFT, balanceDue: afterBalance }])]
        : [OPEN_A],
    () =>
      sent
        ? []
        : [
            {
              invoiceId: "d",
              invoiceNumber: "INV-123",
              balance: unsentBalance,
              updatedAt: version,
            },
          ],
  ),
);
const mockSend = jest.fn();
const mockInvoice = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (url: string) =>
      url === "/invoices/d" ? mockInvoice() : { data: { data: [], meta: {} } },
    ),
    post: async (url: string, ...a: unknown[]) => {
      if (url === "/invoices/d/send") return mockSend(url, ...a);
      // As on a real line: the plan that pays one invoice first is asked for last and answers last.
      const { firstInvoiceId } = a[0] as { firstInvoiceId?: string };
      await new Promise((r) => setTimeout(r, firstInvoiceId ? 60 : 10));
      return mockPreview(url, ...(a as [unknown]));
    },
  },
}));

// The modal closes by unmounting while the app's toasts stay.
function Host() {
  const [open, setOpen] = React.useState(true);
  return (
    <>
      <button onClick={() => setOpen(false)}>Close it</button>
      {open && <CustomerRecordPaymentModal customerId="c1" onClose={() => setOpen(false)} />}
    </>
  );
}
const renderModal = () =>
  renderWithProviders(<CustomerRecordPaymentModal customerId="c1" onClose={jest.fn()} />);
const markButton = async () => {
  const button = await screen.findByRole("button", { name: "Issue INV-123 and pay" });
  await waitFor(() => expect(button).toBeEnabled()); // off while a newer plan loads
  return button;
};

describe("PaymentPlanSection: unsent post-delivery drafts (W-2158)", () => {
  beforeEach(() => {
    clearPaymentKeyRegistry();
    sent = false;
    unsentBalance = 45;
    version = "2026-09-02T00:00:00.000Z";
    afterBalance = 45;
    mockDenied = [];
    mockRole = "OPERATOR";
    mockPreview.mockClear();
    mockSend.mockReset().mockImplementation(async () => {
      sent = true;
      return { data: {} };
    });
  });

  it("shows the row, and the tap marks it sent without email and refetches with the typed amount", async () => {
    renderModal();
    await markButton();
    expect(screen.getByText("INV-123 · Not issued yet · $45.00")).toBeInTheDocument();
    expect(screen.getByText("Issues it without emailing the customer.")).toBeInTheDocument();
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "120" } });
    await waitFor(() =>
      expect(mockPreview).toHaveBeenCalledWith(
        "/invoices/payments/preview",
        expect.objectContaining({ totalAmount: 120 }),
      ),
    );
    fireEvent.click(await markButton());
    await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));
    expect(mockSend.mock.calls[0][0]).toBe("/invoices/d/send"); // the send door, not send-email
    expect(mockSend.mock.calls[0][1]).toEqual({
      expectedUpdatedAt: "2026-09-02T00:00:00.000Z", // W-3459
      keepCredit: 120, // W-3998: what is being paid
    });
    await waitFor(() => expect(screen.queryByText(/Not issued yet/)).not.toBeInTheDocument());
    expect(mockPreview).toHaveBeenLastCalledWith(
      "/invoices/payments/preview",
      expect.objectContaining({ totalAmount: 120 }),
    );
    expect(screen.getByRole("cell", { name: "INV-123" })).toBeInTheDocument();
  });

  it("W-3998: nothing typed yet, the tap keeps the customer's credit for all that is due", async () => {
    renderModal();
    fireEvent.click(await markButton());
    await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));
    expect(mockSend.mock.calls[0][1]).toMatchObject({ keepCredit: 45 });
  });

  it("a refusal shows its reason on the row and records nothing", async () => {
    mockSend.mockRejectedValue({
      response: { status: 409, data: { message: "Order price review is pending" } },
    });
    renderModal();
    fireEvent.click(await markButton());
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("INV-123 · Not issued yet · $45.00")).toBeInTheDocument();
    expect(mockPreview.mock.calls.every(([u]) => u === "/invoices/payments/preview")).toBe(true);
  });

  describe("W-3459: the invoice changed after the plan was read", () => {
    const STOP =
      "INV-123 changed after you opened it, so this press sent nothing. Here is the latest.";
    const later = "2026-09-03T00:00:00.000Z";
    const stale = { response: { status: 409, data: { code: "INVOICE_STALE" } } };
    /** Somebody else saves the draft at `balance` while the plan is on screen. */
    const changeTo = (balance: number) => {
      unsentBalance = balance;
      version = later;
      // emailed once and taken back to draft before the plan was read
      const sendState = { state: "changedSinceSent", lastSentAt: "2026-09-01T00:00:00.000Z" };
      const now = { id: "d", customerId: "c1", balanceDue: balance, updatedAt: later, sendState };
      mockInvoice.mockResolvedValue({ data: now });
      mockSend.mockImplementation(async (_url: string, body: { expectedUpdatedAt?: string }) => {
        if (body.expectedUpdatedAt !== later) throw stale;
        sent = true;
        return { data: {} };
      });
    };

    it("another amount: nothing is marked, the message and the new amount show, the next press goes through", async () => {
      renderModal();
      await markButton();
      changeTo(30);
      fireEvent.click(await markButton());
      expect(await screen.findByText(STOP)).toBeInTheDocument();
      expect(await screen.findByText("INV-123 · Not issued yet · $30.00")).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(mockSend).toHaveBeenCalledTimes(1);
      fireEvent.click(await markButton());
      await waitFor(() => expect(sent).toBe(true));
      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it("the same amount: it goes through by itself, no message", async () => {
      renderModal();
      await markButton();
      changeTo(45);
      fireEvent.click(await markButton());
      await waitFor(() => expect(sent).toBe(true));
      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(screen.queryByText(STOP)).not.toBeInTheDocument();
    });

    it("the answer to the first press got lost: the second one says so, the invoice is paid first, closing names it", async () => {
      mockInvoice.mockResolvedValue({
        data: { id: "d", customerId: "c1", balanceDue: 45, updatedAt: later, sentAt: later },
      });
      mockSend.mockRejectedValueOnce(new Error("Network Error")).mockRejectedValue(stale);
      renderWithProviders(<Host />);
      fireEvent.click(await markButton());
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      sent = true; // the server did it; only the answer was lost
      fireEvent.click(await markButton());
      expect(await screen.findByText(STOP)).toBeInTheDocument();
      expect(
        await screen.findByText("INV-123 is paid first. The rest goes to the oldest invoices."),
      ).toBeInTheDocument();
      expect(await screen.findByRole("cell", { name: "INV-123" })).toBeInTheDocument();
      fireEvent.click(screen.getByText("Close it"));
      expect(await screen.findByText("INV-123 is now issued and unpaid")).toBeInTheDocument();
    });

    it("stopped, then marked sent: closing names it once; stopped and left: closing says nothing of it", async () => {
      for (const again of [true, false]) {
        sent = false;
        version = "2026-09-02T00:00:00.000Z";
        unsentBalance = 45;
        const { unmount } = renderWithProviders(<Host />);
        await markButton();
        changeTo(30);
        fireEvent.click(await markButton());
        expect(await screen.findByText("INV-123 · Not issued yet · $30.00")).toBeInTheDocument();
        afterBalance = 30;
        if (again) {
          fireEvent.click(await markButton());
          expect(await screen.findByRole("cell", { name: "INV-123" })).toBeInTheDocument();
        }
        fireEvent.click(screen.getByText("Close it"));
        if (again)
          expect(await screen.findByText("INV-123 is now issued and unpaid")).toBeInTheDocument();
        else {
          await new Promise((r) => setTimeout(r, 100));
          expect(screen.queryByText(/is now issued/)).not.toBeInTheDocument();
        }
        unmount();
      }
    });
  });

  it("closing after a mark-sent without Save says it is now issued and unpaid", async () => {
    renderWithProviders(<Host />);
    fireEvent.click(await markButton());
    await waitFor(() => expect(screen.queryByText(/Not issued yet/)).not.toBeInTheDocument());
    fireEvent.click(screen.getByText("Close it"));
    expect(await screen.findByText("INV-123 is now issued and unpaid")).toBeInTheDocument();
  });

  it("the kept-as-credit line names the unsent invoice", async () => {
    renderModal();
    await markButton();
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "150" } });
    expect(await screen.findByText("Not applied to INV-123: not issued yet.")).toBeInTheDocument();
  });

  it("the button is hidden without send permission, the row stays", async () => {
    mockDenied = ["FINANCE"];
    renderModal();
    await screen.findByText("INV-123 · Not issued yet · $45.00");
    expect(screen.queryByRole("button", { name: "Issue INV-123 and pay" })).not.toBeInTheDocument();
  });

  it("W-2139: Issue and pay sends firstInvoiceId for the tapped invoice, any role, and no client pin or scope; the hint says so", async () => {
    for (const role of ["OPERATOR", "STAFF"]) {
      mockRole = role;
      sent = false;
      mockPreview.mockClear();
      const { unmount } = renderModal();
      await markButton();
      fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "45" } });
      await waitFor(() =>
        expect(mockPreview).toHaveBeenCalledWith(
          "/invoices/payments/preview",
          expect.objectContaining({ totalAmount: 45 }),
        ),
      );
      fireEvent.click(await markButton());
      await waitFor(() =>
        expect(mockPreview).toHaveBeenLastCalledWith(
          "/invoices/payments/preview",
          expect.objectContaining({ totalAmount: 45, firstInvoiceId: "d" }),
        ),
      );
      const last = mockPreview.mock.calls.at(-1)?.[1] as Record<string, unknown>;
      expect(last.pinned).toEqual([]); // [the old client pin: [{ d, 45 }]]
      expect(last.scopeInvoiceIds).toBeUndefined(); // [the old scope of one for a no-grant role]
      expect(
        await screen.findByText("INV-123 is paid first. The rest goes to the oldest invoices."),
      ).toBeInTheDocument();
      unmount();
    }
  });

  it("Save is disabled while the mark-sent call runs, and the button is gone after the first tap", async () => {
    let finish!: () => void;
    mockSend.mockImplementation(
      () =>
        new Promise((r) => {
          finish = () => {
            sent = true;
            r({ data: {} });
          };
        }),
    );
    renderModal();
    await markButton();
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "45" } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Save as paid" })).toBeEnabled());
    fireEvent.click(await markButton());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save as paid" })).toBeDisabled(),
    );
    expect(screen.queryByRole("button", { name: "Issue INV-123 and pay" })).not.toBeInTheDocument();
    expect(mockSend).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save as paid" })).toBeEnabled());
  });

  it("tap first, then type 45: the amount still goes to the tapped invoice (firstInvoiceId stays on an edit)", async () => {
    renderModal();
    fireEvent.click(await markButton());
    await waitFor(() => expect(screen.queryByText(/Not issued yet/)).not.toBeInTheDocument());
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "45" } });
    await waitFor(() =>
      expect(mockPreview).toHaveBeenLastCalledWith(
        "/invoices/payments/preview",
        expect.objectContaining({ totalAmount: 45, firstInvoiceId: "d", pinned: [] }),
      ),
    );
  });

  it("an $80 draft with $30 credit on the send: no client pin math, the server caps the first invoice at 50 and Save is enabled", async () => {
    unsentBalance = 80;
    afterBalance = 50;
    renderModal();
    await markButton();
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "80" } });
    fireEvent.click(await markButton());
    await waitFor(() =>
      expect(mockPreview).toHaveBeenLastCalledWith(
        "/invoices/payments/preview",
        expect.objectContaining({ totalAmount: 80, firstInvoiceId: "d", pinned: [] }),
      ),
    );
    await waitFor(() => expect(screen.getByRole("button", { name: "Save as paid" })).toBeEnabled());
  });

  it("an invoice the credit paid in full says so, not unpaid", async () => {
    afterBalance = null;
    renderWithProviders(<Host />);
    fireEvent.click(await markButton());
    await waitFor(() => expect(screen.queryByText(/Not issued yet/)).not.toBeInTheDocument());
    fireEvent.click(screen.getByText("Close it"));
    expect(await screen.findByText("INV-123 is now issued and paid by credit")).toBeInTheDocument();
  });
});
