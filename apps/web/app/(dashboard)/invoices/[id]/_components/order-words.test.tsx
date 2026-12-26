import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { refusal } from "@/test-utils/global-error-toast";
import { API_ERROR_CODES } from "@routeflow/types";
import InvoiceDetailPage from "../page";

/**
 * W-2584: an invoice-first business (invoice-led switch on AND New invoice opens on the sale) sees no order link, no
 * "from order", no Duplicate and no Return to draft on the invoice page. Everyone else sees what they see today.
 */
let mockInvoice: Record<string, unknown>;
const mockSettings = jest.fn();
const mockPost = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn((url: string) =>
      url === "/settings" ? mockSettings() : Promise.resolve({ data: {} }),
    ),
    post: (...a: unknown[]) => mockPost(...a),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));
jest.mock("@/lib/client-switches", () => ({
  ...jest.requireActual("@/lib/client-switches"),
  useChangeCustomerOn: () => true,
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
    useUnvoidInvoice: actual.useUnvoidInvoice,
    useVoidSale: actual.useVoidSale,
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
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

const invoice = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "SENT",
  total: "107.00",
  paidAmount: "0.00",
  balanceDue: "107.00",
  issueDate: "2026-09-01T00:00:00.000Z",
  revisedAt: "2026-09-02T12:00:00.000Z",
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Foods" },
  items: [],
  payments: [],
  orderId: "o1",
  orderNumber: "ORD-9",
  order: { status: "DELIVERED", orderNumber: "ORD-9" },
  ...over,
});

const INVOICE_FIRST = { invoiceLed: true, invoiceStartMode: "sale" };
const answer = (settings: Record<string, unknown>) =>
  mockSettings.mockResolvedValue({ data: settings });

const show = async () => {
  const view = renderWithProviders(<InvoiceDetailPage />);
  return view;
};
const settled = (view: Awaited<ReturnType<typeof show>>) =>
  waitFor(() =>
    expect(view.queryClient.getQueryState(["settings"])?.status).toMatch(/success|error/),
  );
const openMenu = () =>
  userEvent
    .setup({ pointerEventsCheck: 0 })
    .click(screen.getByRole("button", { name: "More actions" }));

/** What the page offers that leads to (or names) an order, or copies / returns the invoice. */
const offered = async () => {
  const badge = screen.queryByTestId("invoice-revised-badge");
  const found = {
    reference: screen.queryByText("Reference:") !== null,
    fromOrder: /from ORD-9/.test(document.body.textContent ?? ""),
    linkedCard: screen.queryByText("Linked Order") !== null,
    revisedBadge: badge !== null,
    revisedLink: badge?.closest("a") != null,
    revertButton: false,
    duplicate: false,
  };
  await openMenu();
  await screen.findByText("Edit terms");
  found.duplicate = screen.queryByText("Duplicate") !== null;
  // Revert to draft sits behind "More options" on the bar
  fireEvent.click(screen.getByText("More options"));
  found.revertButton = screen.queryByRole("button", { name: "Revert to draft" }) !== null;
  return found;
};
const EVERYTHING = {
  reference: true,
  fromOrder: true,
  linkedCard: true,
  revisedBadge: true,
  revisedLink: true,
  revertButton: true,
  duplicate: false, // W-2605: this invoice has an order, so Sell again takes Duplicate's place
};
const NOTHING = {
  reference: false,
  fromOrder: false,
  linkedCard: false,
  revisedBadge: true,
  revisedLink: false,
  revertButton: false,
  duplicate: false,
};

beforeEach(() => {
  jest.clearAllMocks();
  seedSession("OPERATOR");
  mockInvoice = invoice();
  answer(INVOICE_FIRST);
});
afterEach(() => seedSession(null));

describe("invoice page: order words for an invoice-first business", () => {
  it("invoice-first sees no order link, Duplicate or Return to draft", async () => {
    await settled(await show());
    expect(await offered()).toEqual(NOTHING);
  });

  it("invoice-first, paid invoice: the same", async () => {
    mockInvoice = invoice({ status: "PAID", balanceDue: "0.00", paidAmount: "107.00" });
    await settled(await show());
    expect(await offered()).toEqual(NOTHING);
  });

  it("invoice-first, invoice with no order: no Duplicate and no Return to draft", async () => {
    mockInvoice = invoice({ orderId: null, orderNumber: undefined, order: null });
    await settled(await show());
    expect(await offered()).toEqual(NOTHING);
  });

  it("invoice-first: Reference shows what the person typed, not the order number", async () => {
    mockInvoice = invoice({ referenceNumber: "PO-7781" });
    await settled(await show());
    expect(screen.getByText("Reference:").parentElement).toHaveTextContent("Reference: PO-7781");
  });

  it("switch on, start mode chooser still does, except Revert to draft on a sale (W-2616)", async () => {
    answer({ invoiceLed: true, invoiceStartMode: "chooser" });
    await settled(await show());
    expect(await offered()).toEqual({ ...EVERYTHING, revertButton: false });
  });

  it.each([
    ["switch on: hidden with product lines", true, "p1", false],
    ["switch on: kept without a product", true, null, true],
    ["switch off: kept with product lines", false, "p1", true],
  ])("Duplicate on an invoice with no order, %s", async (_name, invoiceLed, productId, shown) => {
    answer({ invoiceLed, invoiceStartMode: "chooser" });
    mockInvoice = invoice({
      orderId: null,
      orderNumber: undefined,
      order: null,
      items: [{ id: "l1", productId, description: "Acme line", qty: "1", unitPrice: "5.00" }],
    });
    await settled(await show());
    expect((await offered()).duplicate).toBe(shown);
  });

  it.each([
    ["switch on, invoice of a sale", true, "o1", false],
    ["switch on, no order", true, null, true],
    ["switch off", false, "o1", true],
  ])("Reopen invoice on a paid invoice, %s", async (_name, invoiceLed, orderId, shown) => {
    answer({ invoiceLed, invoiceStartMode: "chooser" });
    mockInvoice = invoice({
      status: "PAID",
      paidAmount: "107.00",
      balanceDue: "0.00",
      payments: [{ id: "p1", amount: "107.00", method: "CASH", status: "PAID" }],
      orderId,
      voidSaleOffered: invoiceLed && !!orderId,
      ...(orderId ? {} : { orderNumber: undefined, order: null }),
    });
    await settled(await show());
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    const sheet = await screen.findByRole("dialog", { name: "Change customer" });
    expect(within(sheet).queryByRole("button", { name: "Reopen invoice" }) !== null).toBe(shown);
    // the sentence never says to reopen when nothing here can; staff on a sale's paid invoice are sent to an admin (W-2616)
    expect(/reopen the invoice/.test(sheet.textContent ?? "")).toBe(shown);
    expect(/Ask an admin to change the customer/.test(sheet.textContent ?? "")).toBe(!shown);
    fireEvent.keyDown(sheet, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await openMenu();
    await screen.findByText("Edit terms");
    expect(screen.queryByText("Reopen invoice") !== null).toBe(shown);
  });

  it("switch off still does", async () => {
    answer({ invoiceLed: false, invoiceStartMode: "sale" });
    await settled(await show());
    expect(await offered()).toEqual(EVERYTHING);
  });

  it("settings still loading hides nothing", async () => {
    mockSettings.mockReturnValue(new Promise(() => undefined));
    await show();
    expect(await offered()).toEqual(EVERYTHING);
  });

  it("a failed settings read hides nothing", async () => {
    mockSettings.mockRejectedValue(new Error("offline"));
    await settled(await show());
    expect(await offered()).toEqual(EVERYTHING);
  });

  it("a draft that still follows its order keeps its note, order link, Linked Order card and Update from order until editing before hand-over ships (W-2537)", async () => {
    mockInvoice = invoice({
      status: "DRAFT",
      pendingMirror: true,
      sendLocked: { reason: "SENDS_AFTER_DELIVERY" },
      order: { status: "CONFIRMED", orderNumber: "ORD-9", fulfillPath: "ROUTE" },
    });
    await settled(await show());
    const link = screen.getByRole("link", { name: "order #ORD-9" });
    expect(link.parentElement).toHaveTextContent("This invoice follows order #ORD-9");
    // "Edit on order" on such a draft is the note's own link and its instruction; the bar has no Edit button
    expect(link).toHaveAttribute("href", "/orders/o1");
    expect(link.parentElement).toHaveTextContent("To change what's billed, edit the order.");
    expect(screen.getByRole("button", { name: "Update from order" })).toBeInTheDocument();
    expect(screen.getByText("Linked Order")).toBeInTheDocument();
  });

  it("Change customer can still return an open invoice to draft with the switch off", async () => {
    answer({ invoiceLed: false, invoiceStartMode: "sale" });
    await settled(await show());
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    const sheet = await screen.findByRole("dialog", { name: "Change customer" });
    fireEvent.click(within(sheet).getByRole("button", { name: "Revert to draft" }));
    expect(await screen.findByRole("dialog", { name: "Revert to draft?" })).toBeInTheDocument();
  });

  it.each([
    ["invoice-first", INVOICE_FIRST],
    ["orders first", { invoiceLed: false }],
  ])("%s: a refused unvoid of a moved order offers Open the order", async (_n, s) => {
    answer(s);
    mockInvoice = invoice({ status: "VOID", balanceDue: "0.00" });
    mockPost.mockRejectedValue(refusal(409, { code: API_ERROR_CODES.ORDER_CUSTOMER_CHANGED }));
    await settled(await show());
    fireEvent.click(screen.getByRole("button", { name: "Unvoid" }));
    fireEvent.change(screen.getByLabelText("Why are you unvoiding this invoice?"), {
      target: { value: "Voided by mistake" },
    });
    const buttons = screen.getAllByRole("button", { name: "Unvoid" });
    fireEvent.click(buttons[buttons.length - 1]);
    expect(await screen.findByText(/now belongs to another customer/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open the order" })).toBeInTheDocument();
  });

  it.each([
    [
      "invoice-first",
      INVOICE_FIRST,
      "This cancels the sale and voids invoice INV-0014 in one step. You can undo this from the invoice.",
      "Invoice INV-0014 is void.",
    ],
    [
      "orders first",
      { invoiceLed: false },
      "This cancels the order and voids invoice INV-0014 in one step. You can undo this from the invoice.",
      "Invoice INV-0014 is void and its order is cancelled.",
    ],
  ])("Void sale wording, %s", async (_n, s, warning, done) => {
    answer(s);
    mockInvoice = invoice({ voidSaleOffered: true });
    mockPost.mockResolvedValue({ data: {} });
    await settled(await show());
    await openMenu();
    fireEvent.click(await screen.findByText("Void sale"));
    const dialog = await screen.findByRole("dialog", { name: "Void sale INV-0014" });
    expect(dialog.querySelector("form p")?.textContent).toBe(warning);
    fireEvent.change(within(dialog).getByLabelText("Why are you voiding this sale?"), {
      target: { value: "Entered by mistake" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Void sale" }));
    expect(await screen.findByText(done)).toBeInTheDocument();
  });

  it.each([
    ["all back", {}, undefined],
    [
      "a draft, credit used",
      { leftAsDraft: true, creditUsed: 80, creditShort: 80 },
      "Its invoice is a draft: check it, then send it. $80.00 of the credit was already used, so $80.00 is due.",
    ],
  ])("W-2697 Unvoid on a voided sale brings the sale back, %s", async (_n, res, note) => {
    mockInvoice = invoice({
      status: "VOID",
      balanceDue: "0.00",
      order: { status: "CANCELLED", orderNumber: "ORD-9" },
      restoreOffered: true,
    });
    mockPost.mockResolvedValue({ data: res });
    await settled(await show());
    fireEvent.click(await screen.findByRole("button", { name: "Unvoid" }));
    const dialog = await screen.findByRole("dialog", { name: "Unvoid invoice?" });
    expect(dialog).toHaveTextContent("This brings back the sale.");
    fireEvent.change(within(dialog).getByLabelText("Why are you unvoiding this invoice?"), {
      target: { value: "Voided by mistake" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Unvoid" }));
    expect(await screen.findByText("The sale is back.")).toBeInTheDocument();
    expect(mockPost).toHaveBeenCalledWith("/invoices/inv-1/restore-sale", {
      reason: "Voided by mistake",
    });
    if (note) expect(screen.getByText(note)).toBeInTheDocument();
  });

  it("W-2697 switch off: no Unvoid on a cancelled order, as before", async () => {
    answer({ invoiceLed: false });
    mockInvoice = invoice({ status: "VOID", order: { status: "CANCELLED", orderNumber: "ORD-9" } });
    await settled(await show());
    expect(screen.queryByRole("button", { name: "Unvoid" })).not.toBeInTheDocument();
  });

  it("W-3171 switch off: a sale voided with Void sale still has Unvoid", async () => {
    answer({ invoiceLed: false });
    mockInvoice = invoice({
      status: "VOID",
      order: { status: "CANCELLED", orderNumber: "ORD-9" },
      restoreOffered: true, // the server says how it was voided
    });
    await settled(await show());
    expect(screen.getByRole("button", { name: "Unvoid" })).toBeInTheDocument();
  });

  it("W-3171 a voided sale says what Sell again does to the shelf", async () => {
    mockInvoice = invoice({
      status: "VOID",
      order: { status: "CANCELLED", orderNumber: "ORD-9" },
      restoreOffered: true,
    });
    await settled(await show());
    expect(
      screen.getByText(
        "Voided by mistake? Use Unvoid. Sell again takes the goods off your stock again.",
      ),
    ).toBeInTheDocument();
  });
});
