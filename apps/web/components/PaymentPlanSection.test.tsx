import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { previewRoute } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/**
 * W-2158: a post-delivery draft is listed as "Not sent yet" with "Mark sent and pay". The tap is the existing no-email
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
let unsentBalance = 45; // what the draft shows before the send
let afterBalance: number | null = 45; // what is due after it (credit on the send lowers it; null = paid in full)
const mockPreview = jest.fn(
  previewRoute(
    () =>
      sent
        ? [OPEN_A, ...(afterBalance == null ? [] : [{ ...DRAFT, balanceDue: afterBalance }])]
        : [OPEN_A],
    () => (sent ? [] : [{ invoiceId: "d", invoiceNumber: "INV-123", balance: unsentBalance }]),
  ),
);
const mockSend = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [], meta: {} } })),
    post: (url: string, ...a: unknown[]) =>
      url === "/invoices/d/send" ? mockSend(url, ...a) : mockPreview(url, ...(a as [unknown])),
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
const markButton = () => screen.findByRole("button", { name: "Mark INV-123 sent and pay" });

describe("PaymentPlanSection: unsent post-delivery drafts (W-2158)", () => {
  beforeEach(() => {
    clearPaymentKeyRegistry();
    sent = false;
    unsentBalance = 45;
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
    expect(screen.getByText("INV-123 · Not sent yet · $45.00")).toBeInTheDocument();
    expect(screen.getByText("Marks it sent without emailing the customer.")).toBeInTheDocument();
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
    expect(mockSend.mock.calls[0][1]?.expectedUpdatedAt).toBeUndefined(); // W-3455: no version here
    await waitFor(() => expect(screen.queryByText(/Not sent yet/)).not.toBeInTheDocument());
    expect(mockPreview).toHaveBeenLastCalledWith(
      "/invoices/payments/preview",
      expect.objectContaining({ totalAmount: 120 }),
    );
    expect(screen.getByRole("cell", { name: "INV-123" })).toBeInTheDocument();
  });

  it("a refusal shows its reason on the row and records nothing", async () => {
    mockSend.mockRejectedValue({
      response: { status: 409, data: { message: "Order price review is pending" } },
    });
    renderModal();
    fireEvent.click(await markButton());
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("INV-123 · Not sent yet · $45.00")).toBeInTheDocument();
    expect(mockPreview.mock.calls.every(([u]) => u === "/invoices/payments/preview")).toBe(true);
  });

  it("closing after a mark-sent without Save says it is now sent and unpaid", async () => {
    renderWithProviders(<Host />);
    fireEvent.click(await markButton());
    await waitFor(() => expect(screen.queryByText(/Not sent yet/)).not.toBeInTheDocument());
    fireEvent.click(screen.getByText("Close it"));
    expect(await screen.findByText("INV-123 is now sent and unpaid")).toBeInTheDocument();
  });

  it("the kept-as-credit line names the unsent invoice", async () => {
    renderModal();
    await markButton();
    fireEvent.change(screen.getAllByPlaceholderText("0.00")[0], { target: { value: "150" } });
    expect(await screen.findByText("Not applied to INV-123: not sent yet.")).toBeInTheDocument();
  });

  it("the button is hidden without send permission, the row stays", async () => {
    mockDenied = ["FINANCE"];
    renderModal();
    await screen.findByText("INV-123 · Not sent yet · $45.00");
    expect(
      screen.queryByRole("button", { name: "Mark INV-123 sent and pay" }),
    ).not.toBeInTheDocument();
  });

  it("W-2139: Mark sent and pay sends firstInvoiceId for the tapped invoice, any role, and no client pin or scope; the hint says so", async () => {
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
    expect(
      screen.queryByRole("button", { name: "Mark INV-123 sent and pay" }),
    ).not.toBeInTheDocument();
    expect(mockSend).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(screen.getByRole("button", { name: "Save as paid" })).toBeEnabled());
  });

  it("tap first, then type 45: the amount still goes to the tapped invoice (firstInvoiceId stays on an edit)", async () => {
    renderModal();
    fireEvent.click(await markButton());
    await waitFor(() => expect(screen.queryByText(/Not sent yet/)).not.toBeInTheDocument());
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
    await waitFor(() => expect(screen.queryByText(/Not sent yet/)).not.toBeInTheDocument());
    fireEvent.click(screen.getByText("Close it"));
    expect(await screen.findByText("INV-123 is now sent and paid by credit")).toBeInTheDocument();
  });
});
