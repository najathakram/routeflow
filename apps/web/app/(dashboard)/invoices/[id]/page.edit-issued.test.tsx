import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, renderWithProviders } from "@/test-utils/render";
import InvoiceDetailPage from "./page";

/** IF-2.13: the issued-invoice Edit door, history row and re-send prompt. */

let mockInvoice: Record<string, unknown>;
let mockRole = "TENANT_ADMIN";
let mockSearch = "";
const mockSend = jest.fn();
let mockRevisions: unknown[] = [];
let mockDenied: string[] = [];
let mockLed = false;
const mockReplace = jest.fn();
const mockPush = jest.fn();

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
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(mockSearch),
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
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
    useSendInvoiceEmail: () => ({ isPending: false, mutate: mockSend }),
  };
});

jest.mock("@/lib/invoice-first-business", () => ({
  ...jest.requireActual("@/lib/invoice-first-business"),
  useInvoiceLedSwitch: () => mockLed,
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceRevisions: (_id: string, enabled: boolean) => ({
    data: enabled ? mockRevisions : undefined,
  }),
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

const base = {
  id: "inv-1",
  invoiceNumber: "INV-x",
  status: "PAID",
  total: "100.00",
  paidAmount: "100.00",
  balanceDue: "0.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  dueDate: "2026-09-15T00:00:00.000Z",
  customer: { id: "c1", businessName: "Acme Foods", email: "ap@acme.test" },
  items: [],
  payments: [],
  issuedEditOn: true,
  editAction: "EDIT",
  editBlocked: null,
};

describe("InvoiceDetailPage: editing an issued invoice (IF-2.13)", () => {
  beforeEach(() => {
    mockInvoice = base;
    mockSearch = "";
    mockRole = "TENANT_ADMIN";
    mockRevisions = [];
    mockDenied = [];
    mockLed = false;
    mockReplace.mockClear();
    mockSend.mockClear();
  });

  it("PAID order-less, editAction EDIT, issuedEditOn true: Edit links to the editor", () => {
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByRole("link", { name: /^edit$/i })).toHaveAttribute(
      "href",
      "/invoices/inv-1/edit",
    );
  });

  it("order-linked: Edit on order", () => {
    mockInvoice = {
      ...base,
      editAction: "EDIT_ORDER",
      editBlocked: { reason: "ORDER_LINKED", orderId: "o9", orderNumber: "1001" },
    };
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.getByRole("link", { name: /edit on order/i })).toHaveAttribute(
      "href",
      "/orders/o9?edit=invoice&invoice=INV-x",
    );
  });

  const menu = async (invoice: Record<string, unknown>) => {
    mockInvoice = { ...base, ...invoice };
    renderWithProviders(<InvoiceDetailPage />);
    const user = userEvent.setup({ pointerEventsCheck: 0 });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    return user;
  };

  it("W-3773: an invoice with an order: Edit opens the invoice, the menu keeps Edit on order", async () => {
    const user = await menu({ orderId: "o9" });
    expect(document.querySelector('a[href="/invoices/inv-1/edit"]')).toHaveTextContent("Edit");
    await user.click(screen.getByRole("menuitem", { name: "Edit on order" }));
    expect(mockPush).toHaveBeenCalledWith("/orders/o9?edit=invoice&invoice=INV-x");
  });

  it.each<[string, Record<string, unknown>, () => void]>([
    ["with no order", {}, () => {}],
    ["for someone who can't open orders", { orderId: "o9" }, () => (mockDenied = ["ORDERS"])],
    ["on an invoice-first business", { orderId: "o9" }, () => (mockLed = true)],
  ])("W-3773: no Edit on order %s", async (_n, invoice, set) => {
    set();
    await menu(invoice);
    expect(screen.queryByRole("menuitem", { name: "Edit on order" })).toBeNull();
  });

  it("user not allowed: no Edit, the editBlocked sentence in the menu", async () => {
    mockInvoice = {
      ...base,
      editAction: null,
      editBlocked: { reason: "NOT_ADMIN", message: "SENTINEL" },
    };
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByRole("link", { name: /^edit$/i })).toBeNull();
    await userEvent
      .setup({ pointerEventsCheck: 0 })
      .click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getByRole("menuitem", { name: /edit invoice/i })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    const reason = screen.getByText(
      "Your account can't change a sent invoice. Ask an admin to change it, or to give you access.",
    );
    expect(reason).toBeInTheDocument();
    // D3: the reason is readable (not the 30% disabled tint) and sits under the label, not beside it
    expect(reason).toHaveClass("text-navy/70");
    expect(reason.parentElement).toHaveClass("flex-col");
    expect(screen.queryByText("SENTINEL")).toBeNull();
  });

  it("revision history lists entry 1 with who and when", async () => {
    mockInvoice = { ...base, revisionCount: 1 };
    mockRevisions = [
      {
        number: 1,
        at: "2026-12-01T10:00:00.000Z",
        byUserId: "u1",
        byName: null,
        bySupport: true,
        source: "invoice-edit",
        totalBefore: 100,
        totalAfter: 130,
      },
    ];
    renderWithProviders(<InvoiceDetailPage />);
    await userEvent.setup().click(screen.getByText("Revision history · 1"));
    expect(screen.getByText("Revision 1")).toBeInTheDocument();
    expect(screen.getByText(/A removed user · RouteFlow support/)).toBeInTheDocument();
    expect(screen.getByText(/Invoice edit · Total 100\.00 → 130\.00/)).toBeInTheDocument();
  });

  it("a draft's history opens too, and shows a discount that changed (W-3086)", async () => {
    mockInvoice = { ...base, status: "DRAFT", issuedEditOn: false, revisionCount: 2 };
    const entry = { byUserId: "u1", byName: "Ada", at: "2026-12-25T10:00:00Z", reason: null };
    const at = (discount: number) => ({ discount });
    mockRevisions = [
      {
        ...entry,
        number: 1,
        source: "invoice-edit",
        totalBefore: 28.15,
        totalAfter: 0,
        before: at(24),
        after: at(10),
      },
      {
        ...entry,
        number: 2,
        source: "order-edit",
        totalBefore: 0,
        totalAfter: 5,
        before: at(10),
        after: at(10),
      },
    ];
    renderWithProviders(<InvoiceDetailPage />);
    await userEvent.click(screen.getByRole("button", { name: /revision history · 2/i }));
    expect(
      screen.getByText("Invoice edit · Total 28.15 → 0.00 · Discount 24.00 → 10.00"),
    ).toBeInTheDocument();
    expect(screen.getByText("Order edit · Total 0.00 → 5.00")).toBeInTheDocument();
  });

  it("after a save the re-send is offered, never sent", async () => {
    mockSearch = "saved=issued";
    mockInvoice = { ...base, sendState: { state: "changedSinceSent" } };
    renderWithProviders(<InvoiceDetailPage />);
    expect(mockSend).not.toHaveBeenCalled();
    await userEvent
      .setup()
      .click(screen.getAllByRole("button", { name: /email updated invoice/i })[0]);
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it("not changed since sent: no prompt", () => {
    mockSearch = "saved=issued";
    mockInvoice = { ...base, sendState: { state: "sent" } };
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByText("This invoice changed after it was emailed.")).toBeNull();
  });

  it("no history row when both FINANCE and ORDERS are off for the user", () => {
    mockInvoice = { ...base, revisionCount: 2 };
    mockDenied = ["FINANCE", "ORDERS"];
    renderWithProviders(<InvoiceDetailPage />);
    expect(screen.queryByText(/Revision history/)).toBeNull();
  });

  it("Not now clears the saved mark and sends nothing", async () => {
    mockSearch = "saved=issued";
    mockInvoice = { ...base, sendState: { state: "changedSinceSent" } };
    renderWithProviders(<InvoiceDetailPage />);
    expect(
      screen.getByText("Saved. The customer still has the earlier version."),
    ).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Not now" }));
    expect(mockReplace).toHaveBeenCalledWith("/invoices/inv-1");
    expect(mockSend).not.toHaveBeenCalled();
  });
});
