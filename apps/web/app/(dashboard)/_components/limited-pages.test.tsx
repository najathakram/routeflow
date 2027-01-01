import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { STAFF_ACCESS_COPY, StaffAccessValue } from "@/lib/staff-access";
import { StaffAccessPages } from "./staff-access/StaffAccessPages";
import InvoicesPage from "../invoices/page";
import NewInvoicePage from "../invoices/new/page";
import { soldFromToday } from "../invoices/new/invoice-draft-restore";
import {
  invoiceDraftKey,
  readInvoiceDraft,
  writeInvoiceDraft,
  type InvoiceDraftSnapshot,
} from "@/lib/invoice-draft-storage";
import EditInvoicePage from "../invoices/[id]/edit/page";
import CustomersPage from "../customers/page";
import ProductsPage from "../products/page";

/**
 * W-3531 C2: the pages of a ready-made access. The real pages run with their real hooks over an api client that notes
 * every address asked for: none may be one the server closes to this person.
 */

const ID = "11111111-1111-4111-8111-111111111111";
const CUST = "22222222-2222-4222-8222-222222222222";
const PROD = "33333333-3333-4333-8333-333333333333";
let mockPath = "/invoices";
let mockRole = "OPERATOR";
let mockSearch = new URLSearchParams();
const mockPush = jest.fn();
let mockId = "u1";
const mockUser = () => ({ id: mockId, role: mockRole, tenantSlug: "acme" });
jest.mock("next/navigation", () => {
  const router = { push: (u: string) => mockPush(u), replace: jest.fn(), back: jest.fn() };
  return {
    useRouter: () => router,
    usePathname: () => mockPath,
    useSearchParams: () => mockSearch,
    useParams: () => ({ id: "11111111-1111-4111-8111-111111111111" }),
  };
});
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockUser() }),
  useOptionalAuth: () => ({ user: mockUser() }),
}));
let mockToday: string | undefined;
jest.mock("@/lib/tenant-timezone", () => {
  const real = jest.requireActual("@/lib/tenant-timezone");
  return { ...real, useTenantToday: (on?: boolean) => mockToday ?? real.useTenantToday(on) };
});
const mockSend = jest.fn();
const mockAnswers: Record<string, unknown> = {};
const mockAsked: string[] = [];
const mockParams: unknown[] = [];
const mockKeys: unknown[] = [];
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (url: string, config?: { params?: unknown }) => {
      mockAsked.push(url.split("?")[0]);
      if (url === "/invoices") mockParams.push(config?.params);
      const data = mockAnswers[url.split("?")[0]] ?? {};
      return data instanceof Error ? Promise.reject(data) : Promise.resolve({ data });
    },
    post: (url: string, body: unknown, config?: { headers?: Record<string, string> }) => {
      if (url === "/orders/sell") mockKeys.push(config?.headers?.["Idempotency-Key"]);
      return mockSend("POST", url, body);
    },
    put: (url: string, body: unknown) => mockSend("PUT", url, body),
    patch: (url: string, body: unknown) => mockSend("PATCH", url, body),
    delete: (url: string) => mockSend("DELETE", url),
  },
}));

const U = "[0-9a-f-]{36}";
/** GET addresses of the handlers part A opens (apps/api/src/auth/access/invoices-only.ts). */
const OPEN = new RegExp(
  `^/(users/me(/permissions|/preferences)?|app-links|tenants/(branding|me/addons|me/features)|settings(/invoice|/pricing-tier-labels)?` +
    `|tracked-categories|places/.*|invoices|invoices/sold|invoices/${U}|orders/stock-availability` +
    `|products|products/${U}|products/barcode/.*|products/categories|product-categories(/labels)?|products/${U}/units|product-units.*|units` +
    `|customers|customers/tags|customers/${U}(/contacts|/prices|/price-layer|/price-summary)?|drafts(/.*)?)$`,
);
const closedReads = () => [...new Set(mockAsked)].filter((u) => !OPEN.test(u));

const page = { data: [], meta: { total: 0, page: 1, limit: 25, totalPages: 1 } };
const customer = { id: CUST, businessName: "Acme Co", contactName: "Jo", phone: "555-0100" };
const line = {
  id: "li-1",
  productId: PROD,
  description: "Widget",
  qty: 2,
  unitPrice: "50.00",
  subtotal: "100.00",
};
const invoice = {
  id: ID,
  invoiceNumber: "INV-0001",
  status: "SENT",
  customerId: CUST,
  customer: { ...customer, email: "jo@acme.test" },
  issueDate: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  subtotal: "100.00",
  total: "100.00",
  notes: "Ring the bell",
  items: [line],
};

const I = { limited: true, mayRecordPayments: false };
const P = { limited: true, mayRecordPayments: true };
const ALL = { limited: false, mayRecordPayments: false };
const I_PRICES = { ...I, pricesOpen: true };
const show = (ui: React.ReactElement, access = I) =>
  renderWithProviders(<StaffAccessValue value={access}>{ui}</StaffAccessValue>);
const record = (path: string, access = I) => {
  mockPath = path;
  return show(<StaffAccessPages limited={access.limited}>full page</StaffAccessPages>, access);
};
const switchOn = () =>
  Object.assign(mockAnswers["/users/me/permissions"] as object, { priceEditAllowed: true });
const price = () => screen.getAllByLabelText("Unit price")[0];
const settled = () => new Promise((r) => setTimeout(r, 100));
const button = (name: string | RegExp) => screen.queryByRole("button", { name });

beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
  jest.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  mockId = "u1";
  mockSend.mockReset();
  mockAsked.length = 0;
  mockParams.length = 0;
  mockKeys.length = 0;
  mockToday = undefined;
  mockSearch = new URLSearchParams();
  mockRole = "OPERATOR";
  for (const k of Object.keys(mockAnswers)) delete mockAnswers[k];
  Object.assign(mockAnswers, {
    "/users/me/permissions": { groups: [], access: "INVOICES_ONLY", priceEditAllowed: false },
    "/settings": { timezone: "UTC" },
    "/settings/invoice": { defaultTerms: "Net 30" },
    "/invoices": page,
    "/customers": { ...page, data: [customer] },
    "/products": page,
    "/tracked-categories": [],
    "/product-categories": [],
    "/products/categories": [],
    "/customers/tags": [],
    [`/customers/${CUST}/prices`]: [],
    [`/customers/${CUST}/contacts`]: [],
    [`/customers/${CUST}`]: customer,
    [`/invoices/${ID}`]: invoice,
  });
  mockSend.mockResolvedValue({ data: { id: ID } });
});

describe("lists: the existing page, without the closed parts", () => {
  it("invoices: New invoice is there; tiles, export, Follow up and To collect are not", async () => {
    show(<InvoicesPage />);
    expect(await screen.findByRole("button", { name: /new invoice/i })).toBeInTheDocument();
    await settled();
    expect(button(/export/i)).toBeNull();
    expect(button(/follow up/i)).toBeNull();
    expect(button(/to collect/i)).toBeNull();
    expect(document.body.textContent).not.toContain("$0.00");
    expect(closedReads()).toEqual([]);
  });
  it.each([I, P])("invoices: no private note and no Add note (W-3530), %j", async (access) => {
    mockAnswers["/invoices"] = { ...page, data: [{ ...invoice, staffNote: "Slow payer" }] };
    show(<InvoicesPage />, access);
    expect(await screen.findAllByText("Acme Co")).not.toHaveLength(0);
    await settled();
    expect(button(/note/i)).toBeNull();
    expect(screen.queryByRole("columnheader", { name: "Note" })).toBeNull();
    expect(document.body.textContent).not.toContain("Slow payer");
  });
  it.each([I, P])("invoices: what was sold, names and counts (W-3656), %j", async (access) => {
    const sold = [{ name: "Acme Bolt", headline: "3 pcs" }];
    mockAnswers["/invoices"] = { ...page, data: [invoice] };
    mockAnswers["/invoices/sold"] = [{ id: ID, sold }];
    show(<InvoicesPage />, access);
    expect(await screen.findByRole("columnheader", { name: "What was sold" })).toBeInTheDocument();
    expect(await screen.findAllByText("Acme Bolt")).toHaveLength(2); // the table and the phone card
    expect(closedReads()).toEqual([]);
  });
  it("invoices: the Overdue tab asks for the overdue ones", async () => {
    mockSearch = new URLSearchParams("status=OVERDUE");
    show(<InvoicesPage />);
    expect(await screen.findByRole("button", { name: "Overdue" })).toBeInTheDocument();
    await waitFor(() => expect(mockParams.at(-1)).toMatchObject({ isOverdue: true }));
  });
  it("invoices: the search also asks for products (W-3532)", async () => {
    mockSearch = new URLSearchParams("search=mint+pod");
    show(<InvoicesPage />);
    expect(await screen.findByPlaceholderText("Number, name, product")).toBeInTheDocument();
    const asked = { search: "mint pod", searchProducts: true };
    await waitFor(() => expect(mockParams.at(-1)).toMatchObject(asked));
  });
  it("customers: Add customer is there; export, removed, regulated and restore are not", async () => {
    show(<CustomersPage />);
    expect(await screen.findAllByText("Acme Co")).not.toHaveLength(0);
    await settled();
    expect(screen.getAllByRole("button", { name: /(add|new) customer/i })).not.toHaveLength(0);
    for (const gone of [/export/i, /show removed/i, /^regulated$/i, /^select$/i])
      expect(button(gone)).toBeNull();
    expect(closedReads()).toEqual([]);
  });
  it("products: look only, and no column for a price he isn't served", async () => {
    mockAnswers["/products"] = {
      ...page,
      data: [{ id: PROD, name: "Widget", unit: "ea", pricePerUnit: "50.00", isActive: true }],
    };
    show(<ProductsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Table view" }));
    expect(await screen.findAllByText("Widget")).not.toHaveLength(0);
    expect(screen.getByRole("columnheader", { name: /price/i })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /^(T[2-5]|MSRP)/ })).toBeNull();
    for (const gone of [/new product/i, /add product/i, /import/i, /export/i, /edit price/i])
      expect(button(gone)).toBeNull();
    expect(closedReads()).toEqual([]);
  });
  it("guard: an ordinary operator keeps the buttons and the reads", async () => {
    mockAnswers["/users/me/permissions"] = { groups: ["CUSTOMERS", "INVOICES", "PRODUCTS"] };
    const { unmount } = show(<InvoicesPage />, ALL);
    expect(await screen.findByRole("button", { name: /export/i })).toBeInTheDocument();
    expect(button(/follow up/i)).toBeInTheDocument();
    await waitFor(() => expect(closedReads()).not.toEqual([]));
    unmount();
    show(<CustomersPage />, ALL);
    expect(await screen.findByRole("button", { name: /show removed/i })).toBeInTheDocument();
  });
});

describe("records: a page of facts", () => {
  it("customer: name, contact and the way to their invoices; no money", async () => {
    record(`/customers/${CUST}`);
    expect(await screen.findByRole("heading", { name: "Acme Co" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /invoices/i })).toHaveAttribute(
      "href",
      `/invoices?customerId=${CUST}`,
    );
    expect(document.body.textContent).not.toMatch(/\$|balance/i);
    expect(closedReads()).toEqual([]);
  });
  it("product: price and stock when they come, no row and no $0.00 when they don't", async () => {
    mockAnswers[`/products/${PROD}`] = { id: PROD, name: "Widget", sku: "W-1" };
    record(`/products/${PROD}`);
    expect(await screen.findByText("W-1")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/\$|in stock/i);
    expect(closedReads()).toEqual([]);
  });
  it("a finished invoice, Invoices only: Print, PDF, Email; no paid or owed figure", async () => {
    record(`/invoices/${ID}`);
    expect(await screen.findByText(STAFF_ACCESS_COPY.paymentsByAdmin)).toBeInTheDocument();
    expect(screen.getByText(STAFF_ACCESS_COPY.needChange)).toBeInTheDocument();
    expect(button("Print")).toBeInTheDocument();
    expect(button("PDF")).toBeInTheDocument();
    for (const gone of [/record payment/i, /void/i, /credit/i, /refund/i, /write off/i, /edit/i])
      expect(button(gone)).toBeNull();
    expect(document.body.textContent).not.toMatch(/balance due|\bpaid\b|\$0\.00/i);
    await settled();
    expect(closedReads()).toEqual([]);
  });
  it.each([I, P])("an invoice: no private note and no box for one (W-3530), %j", async (access) => {
    mockAnswers[`/invoices/${ID}`] = { ...invoice, staffNote: "Slow payer" };
    record(`/invoices/${ID}`, access);
    expect(await screen.findByText("Ring the bell")).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/private note|slow payer/i);
    expect(screen.queryByRole("textbox", { name: /note/i })).toBeNull();
  });
  it("an invoice shows where it is billed and where it ships; the button only when it may be changed (W-3703)", async () => {
    const places = { billTo: { line1: "1 Main St" }, shipTo: { line1: "9 Dock Rd" } };
    mockAnswers[`/invoices/${ID}`] = { ...invoice, ...places };
    const { unmount } = record(`/invoices/${ID}`);
    expect(await screen.findByText("1 Main St")).toBeInTheDocument();
    expect(screen.getByText("9 Dock Rd")).toBeInTheDocument();
    expect(button(/-to address/)).toBeNull();
    unmount();
    mockAnswers[`/invoices/${ID}`] = { ...invoice, ...places, addressesEditable: true };
    record(`/invoices/${ID}`);
    expect(await screen.findByRole("button", { name: "Change ship-to address" })).toBeVisible();
  });
  it("past its due day: the page says overdue, and no amount", async () => {
    mockAnswers[`/invoices/${ID}`] = { ...invoice, dueDate: "2026-12-02", isOverdue: true };
    record(`/invoices/${ID}`);
    expect(await screen.findByText(/^overdue/i)).toBeInTheDocument();
    expect(document.body.textContent).not.toMatch(/balance due|\bpaid\b|\$0\.00/i);
  });
  it("no email on file: no Send button, and who can add one", async () => {
    mockAnswers[`/invoices/${ID}`] = { ...invoice, customer };
    record(`/invoices/${ID}`);
    expect(
      await screen.findByText("No email on file. Ask your admin to add one."),
    ).toBeInTheDocument();
    expect(button(/send|email/i)).toBeNull();
    expect(screen.queryByText(/add an email address/i)).toBeNull();
  });
  it.each([
    ["the switch", I_PRICES, "SENT", {}, true],
    ["the switch, paid", { ...P, pricesOpen: true }, "PAID", {}, true],
    ["no switch", I, "SENT", {}, false],
    ["an older server", I_PRICES, "SENT", { editAction: null }, false],
    ["void", I_PRICES, "VOID", { editAction: null }, false],
    ["written off", I_PRICES, "WRITTEN_OFF", { editAction: null }, false],
    ["it follows its order", I_PRICES, "SENT", { editAction: "EDIT_ORDER" }, false],
  ])("Edit on a finished invoice (W-3599): %s", async (_, access, status, change, edit) => {
    mockAnswers[`/invoices/${ID}`] = { ...invoice, status, issuedEditOn: true, editAction: "EDIT", ...change }; // prettier-ignore
    record(`/invoices/${ID}`, access);
    await screen.findByText("Ring the bell");
    expect(!!screen.queryByRole("link", { name: "Edit" })).toBe(edit);
    const follows = "editAction" in change && change.editAction === "EDIT_ORDER";
    expect(!!screen.queryByText(STAFF_ACCESS_COPY.followsOrder)).toBe(follows);
    const asks = !edit && !follows && status === "SENT";
    expect(!!screen.queryByText(STAFF_ACCESS_COPY.needChange)).toBe(asks);
  });
  const paid = (amount: number, status: string, more = {}) =>
    ({ status, paidAmount: amount, balanceDue: 100 - amount, payments: [{ id: "p1", amount, status: "PAID", method: "CASH", ...more }] }); // prettier-ignore
  const sale = {
    orderId: "o1",
    order: { orderNumber: "1042", status: "DELIVERED" },
    items: [{ ...line, orderItemId: "oi-1", taxRate: 0, discount: 0 }],
  };
  const issued = { status: "SENT", issuedEditOn: true, editAction: "EDIT", editableByMe: false };
  const others = { status: "DRAFT", editableByMe: false };
  it.each<[string, object, object?]>([
    ["sent", {}],
    ["overdue", { isOverdue: true, dueDate: "2026-12-02" }],
    ["part-paid", paid(40, "PARTIAL")],
    ["paid", paid(100, "PAID")],
    ["paid by a check that hasn't cleared", paid(100, "PAID", { method: "CHECK", status: "PENDING" })], // prettier-ignore
    ["with a credit memo", { status: "PARTIAL", creditedLineIds: ["li-1"] }],
    ["a counter sale", { ...sale, deliveredNow: true }],
    ["of an order", sale],
    ["another person's draft", others, { editableByMe: true }],
  ])(
    "the edit address (W-3599), %s: opens with the switch, not without",
    async (_, state, on = {}) => {
      const edit = (access: typeof I) => {
        mockPath = `/invoices/${ID}/edit`;
        return show(
          <StaffAccessPages limited>
            <EditInvoicePage />
          </StaffAccessPages>,
          access,
        );
      };
      mockAnswers[`/invoices/${ID}`] = { ...invoice, ...issued, editAction: null, ...state };
      const off = edit(I);
      expect(await screen.findByText(STAFF_ACCESS_COPY.closedPage)).toBeInTheDocument();
      expect(screen.queryByLabelText("Unit price")).toBeNull();
      off.unmount();
      mockAnswers[`/invoices/${ID}`] = { ...invoice, ...issued, ...state, ...on };
      switchOn();
      edit(I_PRICES);
      await waitFor(() => expect(price()).toBeEnabled());
      expect(screen.queryByText(STAFF_ACCESS_COPY.closedPage)).toBeNull();
      await settled();
      expect(closedReads()).toEqual([]);
    },
  );
  it.each([true, false])(
    "the draft of an order not delivered yet (W-3734): its lines open: %s",
    async (open) => {
      mockAnswers[`/invoices/${ID}`] = { ...invoice, ...sale, order: { ...sale.order, status: "PENDING" }, status: "DRAFT", editableByMe: true, editAction: "EDIT_ORDER", linesEditableBeforeDelivery: open }; // prettier-ignore
      switchOn();
      mockPath = `/invoices/${ID}/edit`;
      show(
        <StaffAccessPages limited>
          <EditInvoicePage />
        </StaffAccessPages>,
        I_PRICES,
      );
      if (open) await waitFor(() => expect(price()).toBeEnabled());
      else expect(await screen.findByText(STAFF_ACCESS_COPY.followsOrder)).toBeInTheDocument();
      expect(!!screen.queryByText(STAFF_ACCESS_COPY.followsOrder)).toBe(!open);
      if (!open) return;
      fireEvent.click(screen.getAllByRole("button", { name: "Remove line" })[0]); // the only product
      expect(await screen.findByText(STAFF_ACCESS_COPY.lastLine)).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent(/void/i); // closed to them, as the order is
    },
  );
  it("the edit address of an invoice that follows its order: says so, and no way to the order (W-3599)", async () => {
    mockAnswers[`/invoices/${ID}`] = { ...invoice, ...issued, ...sale, editAction: "EDIT_ORDER", editBlocked: { reason: "ORDER_LINKED", orderId: "o1" } }; // prettier-ignore
    switchOn();
    mockPath = `/invoices/${ID}/edit`;
    show(
      <StaffAccessPages limited>
        <EditInvoicePage />
      </StaffAccessPages>,
      I_PRICES,
    );
    expect(await screen.findByText(STAFF_ACCESS_COPY.followsOrder)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Back to invoice" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Open order" })).toBeNull();
  });
  const unitLine = { ...line, unitLabel: "Case", qty: 12, unitsPerBox: 12 };
  it.each([
    ["with the switch", I_PRICES, line, true],
    ["without it", I, line, false],
    ["with a Case line, which his Edit can't open", I_PRICES, unitLine, false],
  ])("a draft that changed customer, %s: Check prices (W-3621)", async (_, access, item, shown) => {
    const movedPrices = [{ id: "li-1", was: Number(line.unitPrice), price: 1 }];
    mockAnswers[`/invoices/${ID}`] = { ...invoice, status: "DRAFT", editableByMe: true, orderId: null, order: null, items: [item], movedPrices }; // prettier-ignore
    if ("pricesOpen" in access) switchOn();
    record(`/invoices/${ID}`, access);
    await screen.findByText("Ring the bell");
    await settled();
    expect(!!screen.queryByText(/^1 price is different for/)).toBe(shown);
    expect(!!screen.queryByRole("link", { name: "Check prices" })).toBe(shown);
  });
  it("a draft that isn't his: no Edit, and who can change it", async () => {
    mockAnswers[`/invoices/${ID}`] = { ...invoice, status: "DRAFT", editableByMe: false };
    record(`/invoices/${ID}`);
    expect(await screen.findByText(STAFF_ACCESS_COPY.needChange)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
  });
  it.each([
    ["DRAFT", "Issue and email"],
    ["SENT", "Email invoice"],
  ])("a %s never emailed: the button says %s (W-3600)", async (status, name) => {
    mockAnswers[`/invoices/${ID}`] = { ...invoice, status, editableByMe: true };
    record(`/invoices/${ID}`);
    expect(await screen.findByRole("button", { name })).toBeInTheDocument();
    expect(button("Send")).toBeNull();
  });
  it("Email invoice sends no address: the server mails the saved one (W-3745)", async () => {
    mockAnswers[`/invoices/${ID}`] = { ...invoice, status: "SENT" };
    record(`/invoices/${ID}`);
    mockSend.mockResolvedValue({ data: { sentTo: "new@acme.test" } });
    await userEvent.click(await screen.findByRole("button", { name: "Email invoice" }));
    await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(1));
    expect(mockSend.mock.calls[0][1]).toBe(`/invoices/${ID}/send-email`);
    expect(mockSend.mock.calls[0][2]).not.toHaveProperty("email");
    expect(await screen.findAllByText("Sent to new@acme.test.")).not.toHaveLength(0);
  });
  it.each([
    ["markedSentNotEmailed", I, {}, "Issued"],
    ["unchanged", I, {}, "Sent"],
    ["markedSentNotEmailed", P, { balanceDue: 100 }, "Issued"],
    ["unchanged", P, { balanceDue: 100 }, "Sent"],
  ])("%s, %j: the word is the admin's (W-3600)", async (state, access, owed, word) => {
    const sendState = { state, lastSentAt: null, lastSentTo: null };
    mockAnswers[`/invoices/${ID}`] = { ...invoice, ...owed, isOverdue: false, sendState };
    record(`/invoices/${ID}`, access);
    const number = await screen.findByRole("heading", { level: 1 });
    expect(number.nextElementSibling).toHaveTextContent(new RegExp(`^${word}`));
  });
  const draft = { ...invoice, status: "DRAFT", editableByMe: true };
  it.each([
    ["with an address", draft.customer],
    ["without an address", customer],
  ])("a draft that is no sale, %s: Issue invoice, and no email (W-3600)", async (_n, to) => {
    mockAnswers[`/invoices/${ID}`] = { ...draft, customer: to };
    record(`/invoices/${ID}`);
    const issue = await screen.findByRole("button", { name: "Issue invoice" });
    mockAnswers[`/invoices/${ID}`] = { ...invoice, customer: to };
    let answer!: (r: object) => void;
    mockSend.mockReturnValue(new Promise((r) => (answer = r)));
    await userEvent.dblClick(issue);
    answer({ data: { id: ID } });
    expect(await screen.findAllByText("No email was sent.")).not.toHaveLength(0);
    expect(mockSend.mock.calls).toEqual([
      ["POST", `/invoices/${ID}/send`, { expectedUpdatedAt: invoice.updatedAt }],
    ]);
    await waitFor(() => expect(button("Issue invoice")).toBeNull());
    const next = to === customer ? "Print" : "Email invoice";
    await waitFor(() => expect(button(next)).toHaveFocus());
  });
  it.each([
    ["one sale's draft", { issueSaleOffered: true }, 1],
    ["a draft waiting for its order", { pendingMirror: true }, 0],
    ["a locked draft", { sendLocked: true }, 0],
    ["an issued invoice", { status: "SENT" }, 0],
  ])("%s: Issue invoice is there %# (W-3600)", async (_n, over, count) => {
    mockAnswers[`/invoices/${ID}`] = { ...draft, ...over };
    record(`/invoices/${ID}`);
    await screen.findByRole("heading", { level: 1 });
    expect(screen.queryAllByRole("button", { name: "Issue invoice" })).toHaveLength(count);
  });
  it("issuing is refused: says so once, and the draft can be tried again", async () => {
    mockAnswers[`/invoices/${ID}`] = draft;
    mockSend.mockRejectedValue(refused(500));
    record(`/invoices/${ID}`);
    const issue = await screen.findByRole("button", { name: "Issue invoice" });
    await userEvent.click(issue);
    expect(await screen.findAllByText("Couldn't issue this invoice")).toHaveLength(1);
    await waitFor(() => expect(issue).toBeEnabled());
    await userEvent.click(issue);
    await waitFor(() => expect(mockSend).toHaveBeenCalledTimes(2));
  });
  it.each([
    ["a draft with Issue invoice", draft, "Issue and email", true],
    ["an issued invoice", invoice, "Email invoice", false],
  ])("the email fails on %s: names only what he has", async (_n, shown, name, offered) => {
    mockAnswers[`/invoices/${ID}`] = shown;
    mockSend.mockRejectedValue(
      Object.assign(new Error("x"), {
        response: { status: 502, data: { code: "EMAIL_SEND_FAILED" } },
      }),
    );
    record(`/invoices/${ID}`);
    await userEvent.click(await screen.findByRole("button", { name }));
    const said = await screen.findByText(/You can also print or download the invoice/);
    expect(/issue it without an email/.test(said.textContent!)).toBe(offered);
    expect(!!button("Issue invoice")).toBe(offered);
  });
  it("a colleague emailed it, this old page presses Email: nothing new; Email again sends a second (W-3664)", async () => {
    const sendState = { state: "never", lastSentAt: null, lastSentTo: null };
    const at = "2026-12-02T00:00:00.000Z";
    mockAnswers[`/invoices/${ID}`] = { ...invoice, sendState };
    mockSend.mockImplementationOnce(async () => {
      const theirs = { state: "unchanged", lastSentAt: at, lastSentTo: "jo@acme.test" };
      mockAnswers[`/invoices/${ID}`] = { ...invoice, updatedAt: at, sendState: theirs };
      return { data: { success: true, sentTo: "jo@acme.test", alreadyEmailed: true } };
    });
    mockSend.mockResolvedValue({ data: { success: true, sentTo: "jo@acme.test" } });
    record(`/invoices/${ID}`);
    await userEvent.click(await screen.findByRole("button", { name: "Email invoice" }));
    const said = await screen.findAllByText(
      "Already emailed to jo@acme.test. Nothing new was sent.",
    );
    expect(said).not.toHaveLength(0);
    expect(screen.queryByText("Invoice emailed")).toBeNull();

    await userEvent.click(await screen.findByRole("button", { name: "Email again" }));
    const ask = await screen.findByRole("dialog");
    await userEvent.click(within(ask).getByRole("button", { name: "Email again" }));
    expect(await screen.findAllByText("Invoice emailed")).not.toHaveLength(0);
    expect(mockSend.mock.calls.map((c) => c[2].shownLastSentAt)).toEqual([null, at]);
    expect(mockSend.mock.calls[1][2].expectedUpdatedAt).toBe(at);
  });
  it.each([
    ["a draft", draft, "Issue and email", "The email went out. The invoice is not issued yet."],
    ["an issued invoice", invoice, "Email invoice", "The email went out."],
  ])("the email went, %s did not follow: a true title (W-3664)", async (_n, shown, name, title) => {
    mockAnswers[`/invoices/${ID}`] = shown;
    const message = "Emailed to jo@acme.test. The next step.";
    const data = { code: "INVOICE_SENT_STATUS_PENDING", message };
    mockSend.mockRejectedValue(Object.assign(new Error("x"), { response: { status: 503, data } }));
    record(`/invoices/${ID}`);
    await userEvent.click(await screen.findByRole("button", { name }));
    expect(await screen.findAllByText(title)).not.toHaveLength(0);
    expect(screen.getAllByText(message)).not.toHaveLength(0);
    expect(screen.queryByText("Couldn't email this invoice")).toBeNull();
  });
  it("with payments access Paid and Balance due are the served figures", async () => {
    mockAnswers[`/invoices/${ID}`] = { ...invoice, paidAmount: 30, balanceDue: 70 };
    record(`/invoices/${ID}`, P);
    expect(await screen.findByText("Balance due")).toBeInTheDocument();
    expect(screen.getByText("$70.00")).toBeInTheDocument();
    expect(screen.getByText("$30.00")).toBeInTheDocument();
    expect(screen.queryByText(STAFF_ACCESS_COPY.paymentsByAdmin)).toBeNull();
    await settled();
    expect(closedReads()).toEqual([]);
  });
});

const refused = (status: number) => Object.assign(new Error("refused"), { response: { status } });

describe("a record that isn't there", () => {
  it.each(["invoices", "customers", "products"])(
    "%s: a failed read says so and Try again opens it; a missing one is not found",
    async (section) => {
      const what = section.slice(0, -1);
      const good = mockAnswers[`/invoices/${ID}`];
      mockAnswers[`/${section}/${ID}`] = refused(500);
      const { unmount } = record(`/${section}/${ID}`);
      expect(await screen.findByText(STAFF_ACCESS_COPY.couldNotLoad(what))).toBeInTheDocument();
      mockAnswers[`/${section}/${ID}`] = { ...(good as object), businessName: "Acme", name: "W" };
      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findByRole("heading", { level: 1 })).toBeInTheDocument();
      unmount();
      mockAnswers[`/${section}/${ID}`] = refused(404);
      record(`/${section}/${ID}`);
      expect(await screen.findByText(STAFF_ACCESS_COPY.notFound(what))).toBeInTheDocument();
    },
  );
});

/** The last line's product field, and a hand scanner with a code nobody has. */
const CODE = "099999999999";
const productField = () =>
  screen.getAllByPlaceholderText(/description \/ product|search for/i).at(-1)!;
const scanUnknown = async (field: HTMLElement, selected = false, code = CODE) => {
  mockAnswers[`/products/barcode/${code}`] = refused(404);
  const user = userEvent.setup();
  const marked = selected ? { initialSelectionStart: 0, initialSelectionEnd: 99 } : undefined;
  await user.type(field, `${code}{Enter}`, marked);
  expect(await screen.findAllByText("No product has that code")).not.toHaveLength(0);
};

describe("New invoice", () => {
  it("a saved draft comes back on today's sale, without its adjustment", () => {
    const old = {
      issueDate: "2026-11-01",
      dueDate: "2026-12-01",
      dueDateEdited: false,
      deliveredOn: "2026-11-01",
      adjustment: -5,
      terms: "Net 15",
    } as InvoiceDraftSnapshot;
    expect(soldFromToday(old, "2026-12-29")).toMatchObject({
      issueDate: "2026-12-29",
      dueDate: "2027-01-13",
      deliveredOn: "",
      adjustment: 0,
    });
    const picked = { ...old, dueDateEdited: true, deliveredOn: "2026-12-31" };
    expect(soldFromToday(picked, "2026-12-29")).toMatchObject({
      dueDate: "2026-12-01",
      deliveredOn: "2026-12-31",
    });
  });
  /** Opens the page on the customer, adds one scanned product, saves, and gives back the body. */
  type Before = (view: ReturnType<typeof show>) => void | Promise<void>;
  const sell = async (before: Before = () => {}, access = I, pricePerUnit = "50.00") => {
    mockAnswers["/products/barcode/012345678905"] = {
      id: PROD,
      name: "Widget",
      pricePerUnit,
    };
    window.history.replaceState({}, "", `/invoices/new?customerId=${CUST}`);
    const user = userEvent.setup();
    const view = show(<NewInvoicePage />, access);
    if (!access.limited)
      await user.click(await screen.findByRole("button", { name: /^New invoice/ })); // the chooser
    expect(await screen.findByRole("heading", { name: "New invoice" })).toBeInTheDocument();
    await screen.findAllByText("Acme Co");
    const search = screen.getAllByPlaceholderText(/search.*product|scan/i)[0];
    await user.type(search, "012345678905{Enter}");
    await screen.findByDisplayValue("Widget");
    await before(view);
    await user.click(screen.getByRole("button", { name: /issue invoice/i }));
    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    return mockSend.mock.calls.find(([, url]) => url === "/orders/sell")?.[2];
  };
  it.each([
    ["behind its name", false, CODE],
    ["over its selected name", true, CODE],
    ["with letters behind its name (R-5156)", false, "ACME-12X"],
  ])(
    "a hand scanner types an unknown code %s: the line is as it was",
    async (_n, selected, code) => {
      const body = await sell(async () => {
        await scanUnknown(productField(), selected, code);
        await waitFor(() => expect(productField()).toHaveValue("Widget"));
      });
      expect(body.items).toEqual([expect.objectContaining({ productId: PROD, qty: 1 })]);
    },
  );
  it("the same in an empty line: it is empty again", async () => {
    await sell(async () => {
      await userEvent.click(button(/add line item/i)!);
      await waitFor(() => expect(productField()).toHaveValue(""));
      await scanUnknown(productField());
      await waitFor(() => expect(productField()).toHaveValue(""));
      await userEvent.click(screen.getAllByRole("button", { name: /remove/i }).at(-1)!);
    });
  });
  it("opens on the sale: no chooser, no Adjustment, no Show cost; asks no closed address", async () => {
    show(<NewInvoicePage />);
    expect(await screen.findByRole("heading", { name: "New invoice" })).toBeInTheDocument();
    await settled();
    expect(screen.queryByText("What is this invoice for?")).toBeNull();
    expect(button(/bill an order|^change$/i)).toBeNull();
    expect(screen.queryByText("Adjustment")).toBeNull();
    expect(button(/show cost|add a charge/i)).toBeNull();
    expect(closedReads()).toEqual([]);
  });
  it.each([I, P])(
    "no private note (W-3530): one typed before the access is neither shown nor sent, %j",
    async (access) => {
      mockAnswers[`/products/${PROD}`] = { id: PROD, name: "Widget", pricePerUnit: "50.00" };
      const line = { productId: PROD, description: "Widget", qty: 1, unitPrice: 50, discount: 0 };
      writeInvoiceDraft(invoiceDraftKey("acme", "u1"), {
        ...{ basis: "newSale", customer, lines: [{ ...line, taxable: false }] },
        ...{ deliveredNow: true, staffNote: "Slow payer" },
      });
      window.history.replaceState({}, "", "/invoices/new");
      show(<NewInvoicePage />, access);
      await userEvent.click(await screen.findByRole("button", { name: "Restore" }));
      await screen.findByDisplayValue("Widget");
      expect(document.body.textContent).not.toMatch(/private note|slow payer/i);
      expect(screen.queryByRole("textbox", { name: "Private note" })).toBeNull();
      mockSend.mockRejectedValueOnce(new Error("Network Error"));
      await userEvent.click(screen.getByRole("button", { name: /issue invoice/i }));
      expect(await screen.findByTestId("sale-unknown")).not.toHaveTextContent(/private note/i);
      await userEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(mockPush).toHaveBeenCalledWith(`/invoices/${ID}`));
      await settled();
      expect(mockSend.mock.calls.map(([, url]) => url)).toEqual(["/orders/sell", "/orders/sell"]);
    },
  );
  it("a customer whose terms the answer leaves out: no due date and no term is sent", async () => {
    const body = await sell();
    expect(body).toMatchObject({ customerId: CUST });
    for (const key of [
      "dueDate",
      "paymentTermsLabel",
      "discountAmount",
      "orderDate",
      "shippingFee",
    ])
      expect(body).not.toHaveProperty(key);
    expect(closedReads()).toEqual([]);
  });
  const again = (view: ReturnType<typeof show>, access = I) =>
    view.rerender(
      <StaffAccessValue value={access}>
        <NewInvoicePage />
      </StaffAccessValue>,
    );
  it.each([
    ["shown again, the day follows", (view: ReturnType<typeof show>) => again(view)],
    ["not shown again since", () => {}],
  ])("left open past midnight, %s: the sale is dated by the server, now", async (_name, turn) => {
    mockToday = "2026-12-29";
    const body = await sell((view) => {
      mockToday = "2026-12-30";
      turn(view);
    });
    expect(body).toMatchObject({ deliveredNow: true });
    for (const key of ["orderDate", "deliveredOn"]) expect(body).not.toHaveProperty(key);
  });
  it("no answer came, and he tries again after midnight: the same sale, the same key, no date", async () => {
    mockToday = "2026-12-29";
    mockSend.mockRejectedValue(new Error("Network Error"));
    const first = await sell();
    const retry = await screen.findByRole("button", { name: "Try again" });
    mockToday = "2026-12-30";
    await userEvent.click(retry);
    await waitFor(() => expect(mockKeys).toHaveLength(2));
    const sales = mockSend.mock.calls.filter(([, url]) => url === "/orders/sell");
    expect(sales[1][2]).toEqual(first);
    for (const key of ["orderDate", "deliveredOn"]) expect(first).not.toHaveProperty(key);
    expect(mockKeys[0]).toEqual(expect.any(String));
    expect(mockKeys[1]).toBe(mockKeys[0]);
  });
  it.each([
    ["his recent invoices", I, "invoices"],
    ["for everyone else the recent orders", ALL, "orders"],
  ])("no answer came: he looks at %s and comes back to the same sale", async (_n, access, list) => {
    mockSend.mockRejectedValue(new Error("Network Error"));
    let left!: ReturnType<typeof show>;
    let reread!: jest.SpyInstance;
    const first = await sell((view) => {
      left = view;
      reread = jest.spyOn(view.queryClient, "invalidateQueries");
    }, access);
    const link = { name: `Check recent ${list}` };
    expect(await screen.findByRole("link", link)).toHaveAttribute("href", `/${list}`);
    expect(screen.getByTestId("sale-unknown")).toHaveTextContent(`or check recent ${list}.`);
    expect(reread).toHaveBeenCalledWith({ queryKey: [list] }); // it may be on it by now
    await userEvent.click(screen.getByRole("button", { name: "Start a new sale" }));
    const box = within(await screen.findByRole("dialog"));
    expect(box.getByRole("link", link)).toHaveAttribute("href", `/${list}`);
    expect(box.getByText(new RegExp(`^Check recent ${list} first`))).toBeInTheDocument();
    left.unmount();

    window.history.replaceState({}, "", "/invoices/new");
    const back = show(<NewInvoicePage />, access);
    expect(await screen.findByDisplayValue("Widget")).toBeDisabled();
    expect(screen.getAllByText("Acme Co")).not.toHaveLength(0);
    await new Promise((r) => setTimeout(r, 700)); // a draft of it would be offered as a new sale
    expect(Object.keys(localStorage).filter((k) => k.startsWith("rf.invoice-draft"))).toEqual([]);
    mockSend.mockResolvedValue({ data: { id: ID } });
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith(`/invoices/${ID}`));
    const sales = mockSend.mock.calls.filter(([, url]) => url === "/orders/sell");
    expect(sales.at(-1)![2]).toEqual(first);
    expect(mockKeys).toEqual([expect.any(String), mockKeys[0]]);
    back.unmount();
    show(<NewInvoicePage />, access);
    await settled();
    expect(screen.queryByTestId("sale-unknown")).toBeNull();
  });
  it("he starts a new sale after coming back: unlocked, and it stays unlocked", async () => {
    mockSend.mockRejectedValue(new Error("Network Error"));
    let left!: ReturnType<typeof show>;
    await sell((view) => void (left = view));
    await screen.findByTestId("sale-unknown");
    left.unmount();
    const back = show(<NewInvoicePage />);
    await userEvent.click(await screen.findByRole("button", { name: "Start a new sale" }));
    const box = within(await screen.findByRole("dialog"));
    await userEvent.click(box.getByRole("button", { name: "Start a new sale" }));
    expect(screen.getByDisplayValue("Widget")).toBeEnabled();
    await new Promise((r) => setTimeout(r, 700)); // the old cart, offered later, would make the sale twice
    expect(Object.keys(localStorage).filter((k) => k.startsWith("rf.invoice-draft"))).toEqual([]);
    back.unmount();
    show(<NewInvoicePage />);
    await settled();
    expect(screen.queryByTestId("sale-unknown")).toBeNull();
  });
  // Another sale, begun in a second tab and left: its draft is offered here behind the lock.
  it.each([
    ["Restore", "it comes back, and is kept again", "PO-OTHER"],
    ["Discard", "it goes, and the old cart isn't kept in its place", undefined],
  ])("he starts a new sale and presses %s on another draft: %s", async (press, _n, reference) => {
    const key = invoiceDraftKey("acme", "u1")!;
    const line = { description: "Gadget", qty: 1, unitPrice: 7, discount: 0, taxable: false };
    mockSend.mockRejectedValue(new Error("Network Error"));
    let left!: ReturnType<typeof show>;
    await sell((view) => void (left = view));
    await screen.findByTestId("sale-unknown");
    left.unmount();
    writeInvoiceDraft(key, { basis: "newSale", reference: "PO-OTHER", lines: [line] });
    window.history.replaceState({}, "", "/invoices/new");
    show(<NewInvoicePage />);
    await userEvent.click(await screen.findByRole("button", { name: "Start a new sale" }));
    const box = within(await screen.findByRole("dialog"));
    await userEvent.click(box.getByRole("button", { name: "Start a new sale" }));
    expect(readInvoiceDraft(key)?.snapshot.reference).toBe("PO-OTHER");
    localStorage.setItem("seen", localStorage.getItem(key)!);
    await userEvent.click(screen.getByRole("button", { name: press }));
    if (reference) await screen.findByDisplayValue("Gadget");
    await new Promise((r) => setTimeout(r, 700));
    expect(readInvoiceDraft(key)?.snapshot.reference).toBe(reference);
    // written again after Restore, so what he types next isn't lost
    expect(localStorage.getItem(key)).not.toBe(localStorage.getItem("seen"));
  });
  it("someone else signs in on the same tab: the kept sale is only for who made it", async () => {
    mockSend.mockRejectedValue(new Error("Network Error"));
    let left!: ReturnType<typeof show>;
    await sell((view) => void (left = view));
    await screen.findByTestId("sale-unknown");
    left.unmount();
    window.history.replaceState({}, "", "/invoices/new");
    mockId = "u2";
    const other = show(<NewInvoicePage />);
    await screen.findByRole("heading", { name: "New invoice" });
    await settled();
    expect(screen.queryByTestId("sale-unknown")).toBeNull();
    expect(screen.queryByDisplayValue("Widget")).toBeNull();
    other.unmount();
    mockId = "u1";
    show(<NewInvoicePage />);
    expect(await screen.findByTestId("sale-unknown")).toBeInTheDocument();
  });
  it("an order he can't open: the way to look is his invoices", async () => {
    mockSend.mockRejectedValue(
      Object.assign(new Error("x"), { response: { status: 500, data: { orderId: "o1" } } }),
    );
    await sell();
    const link = await screen.findByRole("link", { name: "Check recent invoices" });
    expect(link).toHaveAttribute("href", "/invoices");
    expect(screen.getByTestId("sale-unknown")).toHaveTextContent("or check recent invoices.");
  });
  const day = () => screen.getByText("Delivery date").parentElement!.querySelector("input")!;
  it("the day is today: neither day can be set, and the page says who can", async () => {
    mockToday = "2026-12-29";
    show(<NewInvoicePage />);
    await screen.findByRole("heading", { name: "New invoice" });
    expect(day()).toBeDisabled();
    expect(day()).toHaveValue("2026-12-29");
    expect(screen.getAllByText("Ask your admin to set another day.")).toHaveLength(2);
  });
  it("deliver later: any later day; a past one goes back to today, on the page and in the sale", async () => {
    mockToday = "2026-12-29";
    const body = await sell(() => {
      fireEvent.click(screen.getByRole("button", { name: /deliver later/i }));
      expect(day()).toBeEnabled();
      expect(day()).toHaveValue("2026-12-30");
      for (const typed of ["2026-12-03", "2026-12-29", "2026-12-31"]) {
        fireEvent.change(day(), { target: { value: typed } });
        expect(day()).toBeEnabled(); // still typing
      }
      expect(screen.getByText(/delivers on|for delivery on/)).toBeInTheDocument();
      fireEvent.change(day(), { target: { value: "2026-12-03" } });
      expect(screen.queryByText(/delivered on|Delivered —/)).toBeNull();
      fireEvent.blur(day());
      expect(day()).toHaveValue("2026-12-29");
      expect(day()).toBeDisabled();
    });
    expect(body).toMatchObject({ deliveredNow: true });
    expect(body).not.toHaveProperty("deliveredOn");
  });
  it("ordinary staff set any day (control)", async () => {
    mockToday = "2026-12-29";
    const body = await sell(() => {
      fireEvent.change(day(), { target: { value: "2026-12-03" } });
      expect(day()).toBeEnabled();
      expect(screen.queryByText("Ask your admin to set another day.")).toBeNull();
    }, ALL);
    expect(body).toMatchObject({ deliveredNow: true, deliveredOn: "2026-12-03" });
  });
  it("nothing on it: asks for a product, and names no way he doesn't have", async () => {
    window.history.replaceState({}, "", `/invoices/new?customerId=${CUST}`);
    show(<NewInvoicePage />);
    await screen.findAllByText("Acme Co");
    await userEvent.click(screen.getByRole("button", { name: /issue invoice/i }));
    expect(await screen.findAllByText("Add at least one product.")).not.toHaveLength(0);
    expect(screen.queryByText(/Fee or correction/)).toBeNull();
  });
  it("a charge from before the limit: says which one and what to do, and nothing is sent", async () => {
    window.history.replaceState({}, "", `/invoices/new?customerId=${CUST}`);
    mockRole = "TENANT_ADMIN"; // may set prices, so the charge button is there
    const view = show(<NewInvoicePage />, ALL);
    await userEvent.click(await screen.findByRole("button", { name: /^New invoice/ }));
    await screen.findAllByText("Acme Co");
    await userEvent.click(screen.getByRole("button", { name: /add a charge/i }));
    await userEvent.type(screen.getByLabelText("Charge name"), "Gift wrap");
    fireEvent.change(screen.getByLabelText("Price"), { target: { value: "5" } });
    mockRole = "OPERATOR";
    again(view);
    await userEvent.click(screen.getByRole("button", { name: /issue invoice/i }));
    expect(
      await screen.findAllByText(
        "“Gift wrap” is a charge. Ask your admin to add it, or remove this line.",
      ),
    ).not.toHaveLength(0);
    expect(mockSend).not.toHaveBeenCalled();
  });
  it.each([
    ["the limit arrives meanwhile: neither is sent", true],
    ["ordinary staff: both are (control)", false],
  ])("an adjustment and a past sale date in the form, %s", async (_name, limited) => {
    mockToday = "2026-12-29";
    const body = await sell((view) => {
      fireEvent.change(within(screen.getByText("Adjustment").parentElement!).getByRole("textbox"), {
        target: { value: "-5" },
      });
      mockToday = "2026-12-30"; // the form keeps the day it was opened on
      again(view, limited ? I : ALL);
    }, ALL);
    if (!limited) expect(body).toMatchObject({ discountAmount: 5, orderDate: "2026-12-29" });
    else
      for (const key of ["discountAmount", "shippingFee", "orderDate", "deliveredOn"])
        expect(body).not.toHaveProperty(key);
  });
  it.each([I_PRICES, { ...P, pricesOpen: true }])(
    "the price switch: a price can be typed, also put back after it goes off; no charge, discount or reason, %j",
    async (access) => {
      switchOn();
      const body = await sell((view) => {
        expect(price()).not.toHaveAttribute("readonly");
        fireEvent.change(price(), { target: { value: "10" } });
        expect(screen.queryByText(/add a charge|discount|reason/i)).toBeNull();
        again(view);
        expect(price()).not.toHaveAttribute("readonly");
      }, access);
      expect(body.items).toEqual([expect.objectContaining({ productId: PROD, unitPrice: 10 })]);
      expect(closedReads()).toEqual([]);
    },
  );
  const LAST = {
    [PROD]: {
      last3: [{ date: "2026-12-12", unitPrice: 18, unitLabel: "Each", unitsPerBox: null, salePack: 1 }],
    },
  }; // prettier-ignore
  it.each([
    ["the switch", I_PRICES, 18],
    ["the switch and payments", { ...P, pricesOpen: true }, 18],
    ["no switch", I, 50],
  ])("the last price this customer paid (W-3924), %s", async (_, access, sold) => {
    const may = sold === 18;
    if (may) switchOn();
    mockAnswers[`/customers/${CUST}/price-summary`] = LAST;
    const body = await sell(async () => {
      const text = await screen.findByText(/Last \$18\.00/);
      expect(text).toHaveTextContent(/^Last \$18\.00 · Dec 12/);
      expect(price()).toHaveValue("50.00"); // nothing is written by itself
      await userEvent.click(text);
      expect(price()).toHaveValue(`${sold}.00`);
      expect(text.closest("button") !== null).toBe(may);
      fireEvent.keyDown(price(), { key: "h", altKey: true });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.body.textContent).not.toMatch(/cost|margin|profit/i);
    }, access);
    expect(body.items[0].unitPrice).toBe(sold);
    expect(closedReads()).toEqual([]);
  });
  it.each([
    [I, true, "No price yet, so this line is free. Ask your admin to set one."],
    [I_PRICES, false, "This line is free."],
  ])("a product at $0.00 is sold, %j, price fixed %s: %s", async (access, fixed, words) => {
    const look = () => {
      expect(screen.getByText(words)).toBeInTheDocument();
      expect(price().hasAttribute("readonly")).toBe(fixed);
    };
    expect((await sell(look, access, "0.00")).items).toHaveLength(1);
  });
  it("a customer whose terms are served: the term goes along (control)", async () => {
    mockAnswers[`/customers/${CUST}`] = { ...customer, defaultPaymentTerms: "Net 15" };
    expect(await sell()).toMatchObject({ paymentTermsLabel: "Net 15" });
  });
});

describe("Edit", () => {
  const own = {
    ...invoice,
    status: "DRAFT",
    editableByMe: true,
    pendingMirror: true,
    editAction: "EDIT_ORDER",
    linesEditableBeforeDelivery: true,
    orderId: "o1",
    order: { orderNumber: "1042", status: "DRAFT" },
    orderRevisionNumber: 4,
  };
  /** Types a code in one line's product field, saves, and gives back the lines sent. */
  const scan = async (item: object, line: () => HTMLElement, add = false) => {
    mockAnswers["/products/barcode/012345678905"] = item;
    const user = userEvent.setup();
    show(<EditInvoicePage />);
    await screen.findByLabelText("Qty");
    if (add) await user.click(screen.getByRole("button", { name: /add line item/i }));
    await waitFor(() => expect(line()).toBeEnabled());
    const field = line();
    await user.clear(field);
    await user.type(field, "012345678905{Enter}");
    await screen.findByDisplayValue((item as { name: string }).name);
    await user.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    return mockSend.mock.calls[0][2].items;
  };
  const OTHER = "44444444-4444-4444-8444-444444444444";
  it("another product on a taxed, discounted line: a new line at the price offered, without either", async () => {
    mockAnswers[`/invoices/${ID}`] = {
      ...own,
      items: [{ ...line, taxRate: "0.0825", discount: "5.00" }],
    };
    const items = await scan({ id: OTHER, name: "Gadget", pricePerUnit: "7.00" }, () =>
      screen.getByDisplayValue("Widget"),
    );
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ productId: OTHER, qty: 2, unitPrice: 7 });
    expect(items[0].id).toBeUndefined();
    expect(items[0].discount).toBeUndefined();
    expect(items[0]).not.toHaveProperty("taxRate");
  });
  it("the discount that goes with the old product is said on the line", async () => {
    mockAnswers[`/invoices/${ID}`] = { ...own, items: [{ ...line, discount: "5.00" }] };
    await scan({ id: OTHER, name: "Gadget", pricePerUnit: "7.00" }, () =>
      screen.getByDisplayValue("Widget"),
    );
    expect(screen.getByText("The discount on this line was removed.")).toBeInTheDocument();
  });
  it("a line typed without picking a product: says which one and what to do, and nothing is sent", async () => {
    mockAnswers[`/invoices/${ID}`] = own;
    const user = userEvent.setup();
    show(<EditInvoicePage />);
    await screen.findByLabelText("Qty");
    expect(screen.queryByText("The discount on this line was removed.")).toBeNull();
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    const field = () => screen.getAllByPlaceholderText(/product|scan/i).at(-1)!;
    await waitFor(() => expect(field()).toBeEnabled());
    await user.type(field(), "Gift wrap");
    await user.click(screen.getByRole("button", { name: /save/i }));
    expect(
      await screen.findByText("Line 2: pick a product from the list, or remove it."),
    ).toBeInTheDocument();
    expect(mockSend).not.toHaveBeenCalled();
  });
  it.each([false, true])("a hand scanner, unknown code, new line %s: as it was", async (add) => {
    mockAnswers[`/invoices/${ID}`] = own;
    show(<EditInvoicePage />);
    await screen.findByLabelText("Qty");
    if (add) await userEvent.click(screen.getByRole("button", { name: /add line item/i }));
    await waitFor(() => expect(productField()).toBeEnabled());
    await scanUnknown(productField());
    await waitFor(() => expect(productField()).toHaveValue(add ? "" : "Widget"));
  });
  it("a word typed fast, and Enter: the word stays (R-5145 a)", async () => {
    mockAnswers[`/invoices/${ID}`] = own;
    mockAnswers["/products/barcode/marlin"] = refused(404);
    show(<EditInvoicePage />);
    await screen.findByLabelText("Qty");
    await userEvent.click(screen.getByRole("button", { name: /add line item/i }));
    await waitFor(() => expect(productField()).toBeEnabled());
    await userEvent.type(productField(), "marlin{Enter}");
    expect(await screen.findAllByText("No product has that code")).not.toHaveLength(0);
    expect(productField()).toHaveValue("marlin");
  });
  it("a product priced $0.00 can be added: its price goes along", async () => {
    mockAnswers[`/invoices/${ID}`] = own;
    const empty = () => screen.getAllByPlaceholderText(/product|scan/i).at(-1)!;
    const free = { id: OTHER, name: "Free sample", pricePerUnit: "0.00" };
    const items = await scan(free, empty, true);
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({ productId: OTHER, qty: 1, unitPrice: 0 });
    expect(items[1]).not.toHaveProperty("taxRate");
  });
  it("own draft: 50.00 to 10.00, saved, opened and saved again; a charge line opens with it", async () => {
    const charge = { id: "li-2", productId: null, description: "Gift wrap", qty: 1, unitPrice: 5 };
    const save = async (access: typeof I, unitPrice: string, label: string, value: string) => {
      mockAnswers[`/invoices/${ID}`] = { ...own, items: [{ ...line, unitPrice }, charge] };
      mockSend.mockClear();
      const { unmount } = show(<EditInvoicePage />, access);
      await screen.findAllByLabelText("Qty");
      const open = screen.getAllByLabelText("Unit price").map((f) => !f.matches(":disabled"));
      expect(button(/add a charge/i)).toBeNull();
      fireEvent.change(screen.getAllByLabelText(label)[0], { target: { value } });
      await userEvent.click(screen.getByRole("button", { name: /save/i }));
      await waitFor(() => expect(mockSend).toHaveBeenCalled());
      unmount();
      return [...open, mockSend.mock.calls[0][2].items[0].unitPrice];
    };
    expect(await save(I, "50.00", "Qty", "3")).toEqual([false, false, 50]);
    switchOn();
    expect(await save(I_PRICES, "50.00", "Unit price", "10")).toEqual([true, true, 10]);
    expect(await save(I_PRICES, "10.00", "Qty", "3")).toEqual([true, true, 10]);
    expect(closedReads()).toEqual([]);
  });
  it.each([
    [I, 50],
    [I_PRICES, 18],
  ])("the last price on his own draft (W-3924), %j: saves %d", async (access, saved) => {
    if (access === I_PRICES) switchOn();
    mockAnswers[`/invoices/${ID}`] = own;
    mockAnswers[`/customers/${CUST}/price-summary`] = {
      [PROD]: { last3: [{ date: "2026-12-12", unitPrice: 18, unitLabel: "ea", unitsPerBox: null, salePack: 1 }] },
    }; // prettier-ignore
    show(<EditInvoicePage />, access);
    const text = await screen.findByText(/Last \$18\.00/);
    await userEvent.click(text);
    expect(document.body.textContent).not.toMatch(/cost|margin|floor/i);
    fireEvent.change(screen.getByLabelText("Qty"), { target: { value: "3" } });
    await userEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    expect(mockSend.mock.calls[0][2].items[0].unitPrice).toBe(saved);
    expect(closedReads()).toEqual([]);
  });
  it("the switch (W-3599): an admin's fields but Change customer; an emptied note and a discount of 0 are sent", async () => {
    const mine = { ...invoice, status: "DRAFT", editableByMe: true, orderId: null, order: null, discount: "5.00", shippingFee: "0", issueDate: "2026-12-20T00:00:00.000Z", items: [{ ...line, discount: "0", taxRate: "0" }] }; // prettier-ignore
    mockAnswers[`/invoices/${ID}`] = mine;
    switchOn();
    show(<EditInvoicePage />, I_PRICES);
    await screen.findByLabelText("Qty");
    for (const field of ["Issue date", "Disc. $", "Tax %", "Invoice discount ($)"])
      expect(screen.getByLabelText(field)).toBeEnabled();
    expect(screen.queryByText(/change customer/i)).toBeNull();
    fireEvent.change(screen.getByLabelText("Invoice discount ($)"), { target: { value: "" } });
    fireEvent.change(screen.getByDisplayValue("Ring the bell"), { target: { value: "" } });
    await userEvent.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    const body = mockSend.mock.calls[0][2];
    expect(body).toMatchObject({ notes: "", discount: 0, issueDate: "2026-12-20" });
    expect(body.items[0]).toMatchObject({ id: "li-1", unitPrice: Number(line.unitPrice) });
    expect(closedReads()).toEqual([]);
  });
  it("own draft: a quantity saves, no order is read, and a field the answer left out is not sent", async () => {
    mockAnswers[`/invoices/${ID}`] = own;
    const user = userEvent.setup();
    show(<EditInvoicePage />);
    const qty = await screen.findByLabelText("Qty");
    for (const gone of ["Disc. $", "Tax %", "Issue date", "Adjustments"])
      expect(screen.queryByText(gone)).toBeNull();
    await user.clear(qty);
    await user.type(qty, "3");
    await user.click(screen.getByRole("button", { name: /save/i }));
    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    const body = mockSend.mock.calls[0][2];
    expect(body).toMatchObject({ notes: "Ring the bell", expectedOrderRevisionNumber: 4 });
    expect(body.items[0]).toMatchObject({ id: "li-1", qty: 3 });
    // none of these is in the answer above
    for (const key of ["discount", "shippingFee", "terms", "paymentTermsLabel", "subject"])
      expect(body).not.toHaveProperty(key);
    for (const key of ["discount", "taxRate", "promoFreeUnits"])
      expect(body.items[0]).not.toHaveProperty(key);
    expect(mockAsked.filter((u) => u.startsWith("/orders/") && !OPEN.test(u))).toEqual([]);
    expect(closedReads()).toEqual([]);
  });

  /** W-3599: a finished invoice, one change, "What changes" with the answer as this person is served it. */
  const review = async (stored: object, preview: object, access = I_PRICES) => {
    mockAnswers[`/invoices/${ID}`] = { ...invoice, status: "PAID", issuedEditOn: true, editAction: "EDIT", ...stored }; // prettier-ignore
    switchOn();
    mockSend.mockResolvedValue({ data: { statusBefore: "PAID", totalBefore: 100, paid: 100, stockEffect: [], ...preview } }); // prettier-ignore
    show(<EditInvoicePage />, access);
    fireEvent.change((await screen.findAllByLabelText("Unit price"))[0], { target: { value: "30" } }); // prettier-ignore
    await userEvent.click(screen.getByRole("button", { name: /review|save/i }));
    return screen.findByTestId("issued-edit-review");
  };
  it("below what was paid: one sentence without a figure, a way on, no Save", async () => {
    const step = await review({}, { route: "credit_note", wouldRefuse: null, totalAfter: 60 });
    expect(step).toHaveTextContent(STAFF_ACCESS_COPY.belowPaid);
    expect(step).not.toHaveTextContent(/\$|less than that/);
    expect(within(step).getByRole("link", { name: "Open the invoice" })).toBeInTheDocument();
    expect(within(step).queryByRole("button", { name: /save/i })).toBeNull();
  });
  const sold = {
    orderId: "o1",
    order: { orderNumber: "1042", status: "DELIVERED" },
    items: [{ ...line, orderItemId: "oi-1", taxRate: 0, discount: 0 }],
  };
  const held = (more: object) => {
    const answer = {
      route: "through_order",
      retryable: false,
      totalAfter: null,
      stock: [],
      ...more,
    };
    return { route: "through_order", wouldRefuse: null, saleEdit: { shippedCuts: [], byAnswer: { KEPT: answer, CAME_BACK: answer } } }; // prettier-ignore
  };
  const OVERPAY = "ORDER_EDIT_WOULD_OVERPAY";
  it.each([
    ["an uncleared check", { wouldRefuse: OVERPAY, heldBy: "UNCONFIRMED" }, {}, "Mark the check cleared, then make this change.", "helpByAdmin"],
    ["money on a till", { wouldRefuse: OVERPAY, heldBy: "PAYMENT_ON_RUN_OR_TILL" }, {}, "This money is on a till or a driver's run", "memoByAdmin"],
    ["a walk-in", { wouldRefuse: OVERPAY, heldBy: "WALK_IN" }, { isWalkIn: true }, "void the payment", "helpByAdmin"],
    ["credit on the whole invoice", { wouldRefuse: "ORDER_EDIT_BELOW_CREDIT", uncited: false }, {}, "This invoice can't go below what was already credited on it.", "helpByAdmin"],
  ] as const)("a sale held by %s: why, and who can help", async (_n, answer, who, why, copy) => {
    const step = await review({ ...sold, customer: { ...invoice.customer, ...who } }, held(answer));
    expect(step).toHaveTextContent(why);
    expect(step).toHaveTextContent(STAFF_ACCESS_COPY[copy]);
    if (copy !== "memoByAdmin") expect(step).not.toHaveTextContent(/add a credit memo/i);
  }); // prettier-ignore

  /** 2 pieces at 50.00 to 3 with a typed reason, saved. */
  const saveWithReason = async (more: object = {}) => {
    const stored = { ...invoice, ...sold, issuedEditOn: true, editAction: "EDIT", discount: "0", shippingFee: "0" }; // prettier-ignore
    stored.items = [{ ...stored.items[0], priceType: "MANUAL", originalPrice: 60 }] as never;
    mockAnswers[`/invoices/${ID}`] = stored;
    switchOn();
    const check = (before: number, after: number, pieces: number, cuts: object[]) => {
      const figures = { route: "in_place", wouldRefuse: null, statusAfter: "SENT", totalAfter: after, balanceAfter: after }; // prettier-ignore
      const answer = {
        ...figures,
        retryable: false,
        stock: [{ productId: PROD, pieces }],
        ...more,
      };
      return { ...figures, statusBefore: "SENT", totalBefore: before, paid: 0, stockEffect: [], saleEdit: { shippedCuts: cuts, byAnswer: { KEPT: answer, CAME_BACK: answer } } }; // prettier-ignore
    };
    const at = "2026-12-02T00:00:00.000Z";
    const saved = { ...stored, updatedAt: at, items: [{ ...stored.items[0], qty: 3, overrideReason: "Old stock" }] }; // prettier-ignore
    mockSend.mockImplementation((method: string, _url: string, body: any) => {
      if (method === "PATCH") return Promise.resolve({ data: saved });
      const cut = { orderItemId: "oi-1", description: "Widget", delivered: 3, qtyBefore: 3, qtyAfter: 2 }; // prettier-ignore
      return Promise.resolve({ data: body.items[0].qty === 3 ? check(100, 150, -1, []) : check(150, 100, 1, [cut]) }); // prettier-ignore
    });
    show(<EditInvoicePage />, I_PRICES);
    fireEvent.change(await screen.findByLabelText("Qty"), { target: { value: "3" } });
    await userEvent.click(screen.getByRole("button", { name: /reason/i }));
    await userEvent.type(screen.getByLabelText(/reason/i), "Old stock");
    await userEvent.click(screen.getByRole("button", { name: /save/i }));
    await userEvent.click(await screen.findByRole("button", { name: "Save changes" }));
  };
  const patches = () => mockSend.mock.calls.filter(([m]) => m === "PATCH").map((c) => c[2]);
  it("Undo after a new quantity with a reason: sends the old quantity and takes the reason off", async () => {
    await saveWithReason();
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(await screen.findAllByText("Change undone.")).not.toHaveLength(0);
    const [first, undo] = patches();
    expect(first.items[0]).toMatchObject({ qty: 3, overrideReason: "Old stock" });
    expect(undo.items[0]).toMatchObject({ qty: 2, unitPrice: 50, overrideReason: "" });
    expect(undo.shippedLines).toEqual([{ orderItemId: "oi-1", answer: "CAME_BACK" }]);
  });
  it("credit moved with the save: no Undo is offered", async () => {
    await saveWithReason({ creditMoved: true });
    await waitFor(() => expect(patches()).toHaveLength(1));
    await settled();
    expect(button("Undo")).toBeNull();
  });
});
