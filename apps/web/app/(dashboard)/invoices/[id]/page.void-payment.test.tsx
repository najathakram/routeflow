import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";

/**
 * W-1503 H-3w: staff "Delete" on a payment is a void (H-3, api). The screen says so: the row action is "Void payment", the
 * confirm says the row stays, struck through, and asks no reason. A voided row keeps its place, struck through, shows
 * "Voided {date}" and offers "Record again", which opens Record payment pre-filled from the voided row.
 * Master: the action is "Delete payment" and a voided row has no date and no "Record again" (the RED).
 */
const mockDelete = jest.fn();
const mockToast = jest.fn();
// R-1311: a test may change the invoice (status, balance, payments) and the read-only gate.
let mockInvoiceOverride: Record<string, unknown> = {};
let mockReadOnly = false;
let mockImpact: Record<string, unknown> | undefined;
jest.mock("@/lib/read-only-gate", () => {
  const actual = jest.requireActual("@/lib/read-only-gate");
  return {
    ...actual,
    useReadOnlyGate: () => ({
      readOnly: mockReadOnly,
      line: mockReadOnly ? "Read-only." : null,
      hintId: "ro-line",
    }),
  };
});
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
    patch: jest.fn(),
    delete: (...a: unknown[]) => mockDelete(...a),
  },
}));
// W-1504 R16: the staff-only History panel reads its own endpoint; this spec counts the page's other calls.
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
    useDeleteInvoicePayment: actual.useDeleteInvoicePayment, // the REAL hook: the void goes through the DELETE route
    usePaymentVoidImpact: () => ({ data: mockImpact, isFetching: false, isError: false }), // W-1503 K2w
    useInvoice: () => ({
      data: {
        id: "inv-1",
        invoiceNumber: "INV-0031",
        status: "PARTIAL",
        total: "100.00",
        paidAmount: "40.00",
        balanceDue: "60.00",
        issueDate: "2026-11-01T00:00:00.000Z",
        customer: { id: "c1", businessName: "Acme Foods" },
        items: [],
        payments: [
          {
            id: "pay-live",
            method: "CASH",
            amount: "40.00",
            status: "PAID",
            paidAt: "2026-11-02T15:00:00.000Z",
            createdAt: "2026-11-02T15:00:00.000Z",
          },
          {
            id: "pay-void",
            method: "CHECK",
            amount: "25.00",
            status: "VOID",
            reference: "4410",
            notes: "front counter",
            paidAt: "2026-11-03T15:00:00.000Z",
            createdAt: "2026-11-03T15:00:00.000Z",
            voidedAt: "2026-11-20T15:00:00.000Z",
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

describe("invoices/[id]: staff void a payment (W-1503 H-3w)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInvoiceOverride = {};
    mockReadOnly = false;
    mockImpact = undefined;
  });

  it("W-1503 K2w: a 409 VOID_REASON_REQUIRED keeps the dialog open and says a reason is now needed", async () => {
    seedSession("OPERATOR");
    mockImpact = { reasonRequired: false, credit: 0 }; // the read was taken before the credit was kept
    mockDelete.mockRejectedValue({
      response: { status: 409, data: { code: "VOID_REASON_REQUIRED", message: "x" } },
    });
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("4410", { exact: false });
    fireEvent.click(screen.getByTitle("Void payment"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Void payment" }));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({
          description: "This payment now needs a reason. Pick one and void again.",
        }),
      ),
    );
    expect(screen.getByRole("dialog")).toBeInTheDocument(); // still open
  });

  it("W-1503 K2w: a payment that kept credit asks why, and the DELETE carries the chosen reason", async () => {
    seedSession("OPERATOR");
    mockImpact = { reasonRequired: true, credit: 30 };
    mockDelete.mockResolvedValue({ data: { id: "inv-1" } });
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("4410", { exact: false });
    fireEvent.click(screen.getByTitle("Void payment"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("radio", { name: /wrong invoice/i }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Void payment" }));
    await waitFor(() =>
      expect(mockDelete).toHaveBeenCalledWith("/invoices/inv-1/payments/pay-live", {
        data: { reason: "MISAPPLIED" },
      }),
    );
  });
  afterEach(() => seedSession(null));

  it("positive control: the page renders the live payment row", async () => {
    seedSession("OPERATOR");
    renderWithProviders(<InvoiceDetailPage />);
    expect(await screen.findByText("4410", { exact: false })).toBeInTheDocument();
  });

  it("the row action is Void payment (no Delete payment); one per row", async () => {
    seedSession("OPERATOR");
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("4410", { exact: false });
    expect(screen.queryByTitle("Delete payment")).toBeNull();
    expect(screen.getAllByTitle("Void payment")).toHaveLength(1);
  });

  it("the confirm says the row stays struck through, asks no reason, and voids through the payment route", async () => {
    seedSession("OPERATOR");
    mockImpact = { reasonRequired: false, credit: 0 }; // the read says no credit was kept
    mockDelete.mockResolvedValue({ data: { id: "inv-1" } });
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("4410", { exact: false });
    fireEvent.click(screen.getByTitle("Void payment"));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Void payment?")).toBeInTheDocument();
    expect(dialog.textContent).toMatch(/stays on the invoice, struck through/i);
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    expect(within(dialog).queryAllByRole("radio")).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Void payment" }));
    await waitFor(() =>
      expect(mockDelete).toHaveBeenCalledWith("/invoices/inv-1/payments/pay-live"),
    );
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Payment voided" })),
    );
  });

  it("a voided row stays, struck through, with Voided {date}", async () => {
    seedSession("OPERATOR");
    renderWithProviders(<InvoiceDetailPage />);
    const amount = await screen.findByText("$25.00");
    expect(amount.className).toMatch(/line-through/);
    expect(screen.getByText("Voided Nov 20, 2026")).toBeInTheDocument();
  });

  it("Record again opens Record payment pre-filled from the voided row", async () => {
    seedSession("OPERATOR");
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("Voided Nov 20, 2026");
    fireEvent.click(screen.getByRole("button", { name: "Record again" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/Log a payment received/);
    expect((within(dialog).getByRole("combobox") as HTMLSelectElement).value).toBe("CHECK");
    expect(within(dialog).getByDisplayValue("25.00")).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue("4410")).toBeInTheDocument();
    expect(within(dialog).getByDisplayValue("front counter")).toBeInTheDocument();
  });

  // R-1311 fix 1: Record again follows Record payment's gates (an open invoice, not read-only).
  it("R-1311: a PAID invoice with a voided row offers no Record again (it would overpay)", async () => {
    seedSession("OPERATOR");
    mockInvoiceOverride = { status: "PAID", paidAmount: "100.00", balanceDue: "0.00" };
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("Voided Nov 20, 2026");
    expect(screen.queryByRole("button", { name: "Record again" })).toBeNull();
  });

  it("R-1311: a DRAFT invoice with a voided row offers no Record again", async () => {
    seedSession("OPERATOR");
    mockInvoiceOverride = { status: "DRAFT" };
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("Voided Nov 20, 2026");
    expect(screen.queryByRole("button", { name: "Record again" })).toBeNull();
  });

  it("R-1311: while read-only, Record again stays in place but is disabled, pointing at the read-only line", async () => {
    seedSession("OPERATOR");
    mockReadOnly = true;
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("Voided Nov 20, 2026");
    const btn = screen.getByRole("button", { name: "Record again" });
    expect(btn).toBeDisabled();
    expect(btn).toHaveAttribute("aria-describedby", "ro-line");
  });

  // R-1311 fix 2: the pre-filled amount never exceeds what is owed.
  it("R-1311: a voided $100 row on an invoice owing $40 opens the form at 40.00", async () => {
    seedSession("OPERATOR");
    mockInvoiceOverride = {
      paidAmount: "60.00",
      balanceDue: "40.00",
      payments: [
        {
          id: "pay-void-100",
          method: "CHECK",
          amount: "100.00",
          status: "VOID",
          reference: "5120",
          paidAt: "2026-11-03T15:00:00.000Z",
          createdAt: "2026-11-03T15:00:00.000Z",
          voidedAt: "2026-11-20T15:00:00.000Z",
        },
        {
          id: "pay-live-60",
          method: "CASH",
          amount: "60.00",
          status: "PAID",
          paidAt: "2026-11-21T15:00:00.000Z",
          createdAt: "2026-11-21T15:00:00.000Z",
        },
      ],
    };
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("Voided Nov 20, 2026");
    fireEvent.click(screen.getByRole("button", { name: "Record again" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByDisplayValue("40.00")).toBeInTheDocument();
    expect(within(dialog).queryByDisplayValue("100.00")).toBeNull();
    expect(within(dialog).getByDisplayValue("5120")).toBeInTheDocument();
  });

  // R-1311 fix 3 (ruling a+b): a refused void says why in plain words (never the raw server text), in ONE toast.
  const voidAndFail = async (error: unknown) => {
    seedSession("OPERATOR");
    mockDelete.mockRejectedValue(error);
    renderWithProviders(<InvoiceDetailPage />);
    await screen.findByText("4410", { exact: false });
    fireEvent.click(screen.getByTitle("Void payment"));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Void payment" }));
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
  };

  it("R-1311: the run-advance refusal (coded) shows its plain words, not the server text", async () => {
    const raw =
      "The at-door over-collection advance adv-1 has already been applied. Release its applications first, then try again.";
    await voidAndFail({
      response: { status: 400, data: { code: "RUN_ADVANCE_ALREADY_APPLIED", message: raw } },
    });
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Couldn't void this payment",
        description:
          "This payment can't be voided yet. The extra money collected at this stop has already been used on other invoices. Take it off those invoices first, then try again.",
      }),
    );
    expect(JSON.stringify(mockToast.mock.calls)).not.toContain("adv-1");
  });

  it("R-1311: an uncoded refusal shows the shared copy for its status, never the raw server text", async () => {
    await voidAndFail({
      response: { status: 400, data: { message: "Cannot delete payment on voided invoice" } },
    });
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Couldn't void this payment",
        description: "Some details aren't valid. Check what you entered and try again.",
      }),
    );
    expect(JSON.stringify(mockToast.mock.calls)).not.toContain("Cannot delete payment");
  });
});
