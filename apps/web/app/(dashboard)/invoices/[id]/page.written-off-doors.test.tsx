import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { seedSession } from "@/test-utils/session";
import { refusal } from "@/test-utils/global-error-toast";
import { API_ERROR_CODES } from "@routeflow/types";
import InvoiceDetailPage from "./page";

/**
 * W-1797 PR-2 (tests 23 and the confirm / resend test, owner box 1 "Allow, and grow the write-off"), on a WRITTEN_OFF
 * invoice: Remove credit is hidden under every answer; Mark bounced stays behind a confirm that says the amount joins the
 * write-off, and on confirm the request carries `ackWriteOffGrow: true`; a bounce with a fee is refused and toasts the
 * bounce-fee sentence; the staff banner is always on, with or without a reason.
 * Master: Remove credit shows, the bounce confirm is the generic one and sends no flag, the banner needs a reason (the RED).
 */
const mockPatch = jest.fn();
const mockToast = jest.fn();
let mockInvoiceOverride: Record<string, unknown> = {};
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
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
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: () => ({ isPending: true, isError: false }),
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
    useSetCheckStatus: actual.useSetCheckStatus, // the REAL hook: the request body is what is asserted
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-1042",
        status: "WRITTEN_OFF",
        total: "100.00",
        paidAmount: "40.00",
        balanceDue: "0.00",
        issueDate: "2026-11-01T00:00:00.000Z",
        writtenOffAt: "2026-12-09T15:00:00.000Z",
        writeOffReason: "Customer closed",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [
          {
            id: "pay-check",
            method: "CHECK",
            amount: "40.00",
            status: "PAID",
            reference: "4410",
            paidAt: "2026-11-02T15:00:00.000Z",
            createdAt: "2026-11-02T15:00:00.000Z",
          },
          {
            id: "pay-credit",
            method: "CREDIT_NOTE",
            amount: "10.00",
            status: "PAID",
            paidAt: "2026-11-02T15:00:00.000Z",
            createdAt: "2026-11-02T15:00:00.000Z",
            creditNote: { id: "cn-1", creditNoteNumber: "CN-7", reason: "Short" },
          },
        ],
        orderId: "o1",
        ...mockInvoiceOverride,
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

const CONFIRM =
  "Invoice INV-1042 is written off, so the 40.00 goes onto its write-off. The customer will not owe it again.";

async function openBounceDialog() {
  await screen.findByText("4410", { exact: false });
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /^Check/ }));
  await user.click(await screen.findByRole("menuitem", { name: /Mark bounced/ }));
  return screen.findByRole("dialog");
}

describe("invoices/[id]: a WRITTEN_OFF invoice (W-1797)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceOverride = {};
    seedSession("OPERATOR");
  });
  afterEach(() => seedSession(null));

  it("Remove credit is absent on a written-off invoice (positive control: the credit row is there)", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    expect(await screen.findByText("CN-7")).toBeInTheDocument();
    expect(screen.queryByText("Remove credit")).toBeNull();
  });

  it("positive control: an open invoice still offers Remove credit", async () => {
    mockInvoiceOverride = { status: "PARTIAL", balanceDue: "50.00" };
    renderWithProviders(<InvoiceDetailPage />);
    expect(await screen.findByText("Remove credit")).toBeInTheDocument();
  });

  it("Mark bounced stays; its confirm is the write-off line; confirming sends ackWriteOffGrow", async () => {
    mockPatch.mockResolvedValue({ data: { success: true, checkStatus: "BOUNCED" } });
    renderWithProviders(<InvoiceDetailPage />);
    const dialog = await openBounceDialog();
    expect(dialog.textContent).toContain(CONFIRM);
    fireEvent.click(within(dialog).getByRole("button", { name: "Mark Bounced" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/invoices/inv-1/payments/pay-check/check-status", {
        status: "BOUNCED",
        nsfFeeAmount: 0,
        ackWriteOffGrow: true,
      }),
    );
  });

  it("an open invoice's bounce sends no flag and keeps the generic confirm", async () => {
    mockInvoiceOverride = { status: "PARTIAL", balanceDue: "60.00" };
    mockPatch.mockResolvedValue({ data: { success: true, checkStatus: "BOUNCED" } });
    renderWithProviders(<InvoiceDetailPage />);
    const dialog = await openBounceDialog();
    expect(dialog.textContent).not.toContain("written off");
    fireEvent.click(within(dialog).getByRole("button", { name: "Mark Bounced" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/invoices/inv-1/payments/pay-check/check-status", {
        status: "BOUNCED",
        nsfFeeAmount: 0,
      }),
    );
  });

  it("a bounce with a fee is refused: the toast is the bounce-fee sentence", async () => {
    mockPatch.mockRejectedValue(
      refusal(409, {
        code: API_ERROR_CODES.INVOICE_WRITTEN_OFF_LOCKED,
        message: "RAW",
        door: "bounce-fee",
        invoiceNumber: "INV-1042",
      }),
    );
    renderWithProviders(<InvoiceDetailPage />);
    const dialog = await openBounceDialog();
    fireEvent.change(within(dialog).getByRole("spinbutton"), { target: { value: "25" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Mark Bounced" }));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          description: "Invoice INV-1042 was written off, so a bank fee can't be added to it.",
          variant: "error",
        }),
      ),
    );
  });

  it("the banner shows with a reason", async () => {
    renderWithProviders(<InvoiceDetailPage />);
    const banner = await screen.findByTestId("written-off-banner");
    expect(banner.textContent).toBe(
      "Written off on 9 Dec 2026. Its payments and credits are locked. Reason: Customer closed",
    );
  });

  it("the banner shows without a reason", async () => {
    mockInvoiceOverride = { writeOffReason: undefined };
    renderWithProviders(<InvoiceDetailPage />);
    const banner = await screen.findByTestId("written-off-banner");
    expect(banner.textContent).toBe(
      "Written off on 9 Dec 2026. Its payments and credits are locked.",
    );
  });

  it("the banner with no date", async () => {
    mockInvoiceOverride = { writeOffReason: undefined, writtenOffAt: undefined };
    renderWithProviders(<InvoiceDetailPage />);
    const banner = await screen.findByTestId("written-off-banner");
    expect(banner.textContent).toBe("Written off. Its payments and credits are locked.");
  });

  it("an open invoice has no banner", async () => {
    mockInvoiceOverride = { status: "PARTIAL" };
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("4410", { exact: false });
    expect(screen.queryByTestId("written-off-banner")).toBeNull();
  });
});
