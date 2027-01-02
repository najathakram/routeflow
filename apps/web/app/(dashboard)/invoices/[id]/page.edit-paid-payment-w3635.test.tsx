import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { API_ERROR_CODES } from "@routeflow/types";
import { refusal } from "@/test-utils/global-error-toast";
import InvoiceDetailPage from "./page";

/**
 * W-3635: a payment on a PAID invoice has Edit and Void, whether the invoice has no order, comes from an ordinary order or
 * is a sale's. Before, only the sale's had them. Every other row of the table is the same as before.
 */
const mockPatch = jest.fn();
const mockDelete = jest.fn();
const mockToast = jest.fn();
let mockInvoice: Record<string, unknown> = {};
let mockLed = false;
jest.mock("@/lib/invoice-first-business", () => ({
  ...jest.requireActual("@/lib/invoice-first-business"),
  useInvoiceLedSwitch: () => mockLed,
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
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
    delete: (...a: unknown[]) => mockDelete(...a),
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
  for (const key of Object.keys(actual)) if (/^use[A-Z]/.test(key)) hooks[key] = idle;
  return {
    ...actual,
    ...hooks,
    useUpdateInvoicePayment: actual.useUpdateInvoicePayment,
    useDeleteInvoicePayment: actual.useDeleteInvoicePayment,
    usePaymentVoidImpact: () => ({
      data: { reasonRequired: false, credit: 0 },
      isFetching: false,
      isError: false,
    }),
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

const pay = (over: Record<string, unknown> = {}) => ({
  id: "pay-1",
  method: "CASH",
  amount: "100.00",
  status: "PAID",
  paidAt: "2026-12-01T15:00:00.000Z",
  createdAt: "2026-12-01T15:00:00.000Z",
  ...over,
});

/** no order; an ordinary order; a sale (an order in a business that starts from the invoice). */
const KINDS = { "no order": null, "ordinary order": "o1", "a sale": "o1" } as const;
type Kind = keyof typeof KINDS;
const ALL = Object.keys(KINDS) as Kind[];

function show(
  kind: Kind,
  payments: Record<string, unknown>[] = [pay()],
  status = "PAID",
  role: Parameters<typeof seedSession>[0] = "OPERATOR",
) {
  mockLed = kind === "a sale";
  const orderId = KINDS[kind];
  mockInvoice = {
    id: "inv-1",
    invoiceNumber: "INV-0001",
    status,
    total: "100.00",
    paidAmount: "100.00",
    balanceDue: "0.00",
    issueDate: "2026-12-01T00:00:00.000Z",
    customerId: "c1",
    customer: { id: "c1", businessName: "Acme Foods" },
    items: [],
    payments,
    orderId,
    ...(orderId && { order: { id: orderId, orderNumber: "ORD-1", status: "DELIVERED" } }),
  };
  seedSession(role);
  renderWithProviders(<InvoiceDetailPage />);
}
/** How many Edit and Void buttons the payment rows show. */
const buttons = () => ({
  edit: screen.queryAllByRole("button", { name: "Edit payment" }).length,
  void: screen.queryAllByRole("button", { name: "Void payment" }).length,
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPatch.mockResolvedValue({ data: { id: "inv-1" } });
  mockDelete.mockResolvedValue({ data: {} });
});
afterEach(() => seedSession(null));

const BOTH = { edit: 1, void: 1 };
const NONE = { edit: 0, void: 0 };
const check = (checkStatus: string, over = {}) => pay({ method: "CHECK", checkStatus, ...over });
const waiting = (noLongerFits: boolean) => check("RECORDED", { status: "DRAFT", noLongerFits });

describe("which payment rows have Edit and Void", () => {
  const online = { method: "CREDIT_CARD", paidOnline: true, reference: "pi_1" };
  it.each(
    ALL.flatMap((kind) => [
      [kind, "PAID", kind === "a sale" ? BOTH : { edit: 0, void: 1 }] as const,
      [kind, "PARTIAL", BOTH] as const,
    ]),
  )("%s: a card payment from the provider on a %s invoice", (kind, status, want) => {
    show(kind, [pay(online)], status);
    expect(buttons()).toEqual(want);
  });

  it.each([
    ["the amount, after a refund at the provider", "100.00", "80.00", { amount: 80 }],
    ["only the note", "first note", "counted", { notes: "counted" }],
    ["only the bank date", "2026-12-05", "2026-12-06", { settledAt: "2026-12-06" }],
  ])(
    "a Paid sale paid online, %s: method and reference are fixed and never sent",
    async (_name, from, to, body) => {
      const settledAt = "2026-12-05T18:00:00.000Z";
      show("a sale", [pay({ ...online, notes: "first note", settledAt })]);
      fireEvent.click(screen.getByRole("button", { name: "Edit payment" }));
      const form = within(await screen.findByRole("dialog"));
      expect(form.getByText("Paid online by card")).toBeVisible();
      expect(form.getByText("Reference pi_1")).toBeVisible();
      expect(
        form.getByText(
          "The method and reference can't be changed, so a later refund or dispute still finds this payment.",
        ),
      ).toBeVisible();
      expect(form.queryByRole("combobox")).toBeNull();
      expect(form.queryByDisplayValue("pi_1")).toBeNull();
      fireEvent.change(form.getByDisplayValue(from), { target: { value: to } });
      fireEvent.click(form.getByRole("button", { name: "Save Changes" }));
      await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
      expect(JSON.parse(JSON.stringify(mockPatch.mock.calls[0][1]))).toEqual(body);
    },
  );

  it("emptied notes are sent as null, and nothing else", async () => {
    show("no order", [pay({ notes: "first note" })]);
    fireEvent.click(screen.getByRole("button", { name: "Edit payment" }));
    const form = within(await screen.findByRole("dialog"));
    fireEvent.change(form.getByDisplayValue("first note"), { target: { value: " " } });
    fireEvent.click(form.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(JSON.parse(JSON.stringify(mockPatch.mock.calls[0][1]))).toEqual({ notes: null });
  });

  it("a save sends only what was typed, so a colleague's newer amount stays (R-6099)", async () => {
    show("no order");
    fireEvent.click(screen.getByRole("button", { name: "Edit payment" }));
    const form = within(await screen.findByRole("dialog"));
    fireEvent.change(form.getAllByRole("textbox").at(-1)!, { target: { value: "counted" } });
    fireEvent.click(form.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    expect(JSON.parse(JSON.stringify(mockPatch.mock.calls[0][1]))).toEqual({ notes: "counted" });
  });

  it.each(ALL)("%s, Paid by one payment: one Edit and one Void", (kind) => {
    show(kind);
    expect(buttons()).toEqual(BOTH);
    for (const name of ["Edit payment", "Void payment"])
      expect(screen.getByRole("button", { name }).className).toMatch(/min-h-\[44px\]/); // a finger at 390 px
  });

  const TABLE: [string, Record<string, unknown>, string, { edit: number; void: number }][] = [
    ["a sent invoice", pay(), "SENT", BOTH],
    ["a part paid invoice", pay({ amount: "40.00" }), "PARTIAL", BOTH],
    ["an overdue invoice", pay({ amount: "40.00" }), "OVERDUE", BOTH],
    ["Paid, a void row", pay({ status: "VOID" }), "PAID", NONE],
    ["Paid, from a credit memo", pay({ method: "CREDIT_NOTE" }), "PAID", NONE],
    ["Paid, from an advance", pay({ method: "ADVANCE" }), "PAID", NONE],
    ["Paid, a check not yet deposited", check("RECORDED"), "PAID", BOTH],
    ["Paid, a cleared check", check("CLEARED"), "PAID", BOTH],
    ["Paid, a returned check", check("BOUNCED", { status: "VOID" }), "PAID", NONE],
    ["Paid, a waiting check that fits", waiting(false), "PAID", BOTH],
    // One Void, not two: the flagged row's own Void stands in only where the row has no buttons.
    ["Paid, a waiting check that no longer fits", waiting(true), "PAID", BOTH],
    ["a void invoice", pay(), "VOID", NONE],
    ["a written-off invoice", pay(), "WRITTEN_OFF", NONE],
    [
      "a written-off invoice, a waiting check that no longer fits",
      waiting(true),
      "WRITTEN_OFF",
      { edit: 0, void: 1 },
    ],
  ];
  it.each(ALL.flatMap((kind) => TABLE.map((r) => [kind, ...r] as const)))(
    "%s: %s",
    (kind, _name, payment, status, want) => {
      show(kind, [payment], status);
      expect(buttons()).toEqual(want);
    },
  );

  it.each(ALL)("%s, Paid: a person who is not staff has neither", (kind) => {
    show(kind, [pay()], "PAID", "DRIVER");
    expect(screen.getByText("Payment History")).toBeInTheDocument();
    expect(buttons()).toEqual(NONE);
  });
});

describe.each(ALL)("on a Paid invoice, %s", (kind) => {
  const edit = (label: string, value: string) => {
    fireEvent.click(screen.getByRole("button", { name: "Edit payment" }));
    fireEvent.change(screen.getByDisplayValue(label), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
  };
  const sent = async () => {
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    return mockPatch.mock.calls[0];
  };

  it("100.00 corrected to 80.00 is sent", async () => {
    show(kind);
    edit("100.00", "80.00");
    const [url, body] = await sent();
    expect(url).toBe("/invoices/inv-1/payments/pay-1");
    expect(body).toEqual({ amount: 80 }); // nothing else was typed
  });

  it("only the reference: sent alone, so the stored amount stays", async () => {
    show(kind, [pay({ reference: "REF 1" })]);
    edit("REF 1", "REF 2");
    expect((await sent())[1]).toEqual({ reference: "REF 2" });
  });

  it("130.00 is answered as on a paid sale: above what is owed, nothing sent", async () => {
    show(kind);
    edit("100.00", "130.00");
    expect(
      await screen.findByText("Amount cannot exceed remaining balance of $100.00."),
    ).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("a payment that left credit: a new amount is refused, and the page says why", async () => {
    mockPatch.mockRejectedValue(
      refusal(409, { code: API_ERROR_CODES.KEPT_CREDIT_AMOUNT_LOCKED, message: "RAW" }),
    );
    show(kind);
    edit("100.00", "80.00");
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(1));
    const { title, description } = mockToast.mock.calls[0][0];
    expect(title).toBe("Failed to update payment");
    expect(description).toBe(
      "This payment left credit, so its amount can't be changed here yet. Void it, then use Record again with the right amount.",
    );
  });

  it("Void asks first, then voids that payment", async () => {
    show(kind);
    fireEvent.click(screen.getByRole("button", { name: "Void payment" }));
    expect(mockDelete).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog", { name: "Void payment?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Void payment" }));
    await waitFor(() => expect(mockDelete).toHaveBeenCalledTimes(1));
    expect(mockDelete.mock.calls[0][0]).toBe("/invoices/inv-1/payments/pay-1");
  });
});
