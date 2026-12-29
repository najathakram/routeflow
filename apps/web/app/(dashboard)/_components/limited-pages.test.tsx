import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { STAFF_ACCESS_COPY, StaffAccessValue } from "@/lib/staff-access";
import { StaffAccessPages } from "./staff-access/StaffAccessPages";
import InvoicesPage from "../invoices/page";
import NewInvoicePage from "../invoices/new/page";
import { soldFromToday } from "../invoices/new/invoice-draft-restore";
import type { InvoiceDraftSnapshot } from "@/lib/invoice-draft-storage";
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
const mockPush = jest.fn();
const mockUser = () => ({ id: "u1", role: mockRole });
jest.mock("next/navigation", () => {
  const router = { push: (u: string) => mockPush(u), replace: jest.fn(), back: jest.fn() };
  const params = new URLSearchParams();
  return {
    useRouter: () => router,
    usePathname: () => mockPath,
    useSearchParams: () => params,
    useParams: () => ({ id: "11111111-1111-4111-8111-111111111111" }),
  };
});
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockUser() }),
  useOptionalAuth: () => ({ user: mockUser() }),
}));
const mockSend = jest.fn();
const mockAnswers: Record<string, unknown> = {};
const mockAsked: string[] = [];
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (url: string) => {
      mockAsked.push(url.split("?")[0]);
      const data = mockAnswers[url.split("?")[0]] ?? {};
      return data instanceof Error ? Promise.reject(data) : Promise.resolve({ data });
    },
    post: (url: string, body: unknown) => mockSend("POST", url, body),
    put: (url: string, body: unknown) => mockSend("PUT", url, body),
    patch: (url: string, body: unknown) => mockSend("PATCH", url, body),
    delete: (url: string) => mockSend("DELETE", url),
  },
}));

const U = "[0-9a-f-]{36}";
/** GET addresses of the handlers part A opens (apps/api/src/auth/access/invoices-only.ts). */
const OPEN = new RegExp(
  `^/(users/me(/permissions|/preferences)?|app-links|tenants/(branding|me/addons|me/features)|settings(/invoice|/pricing-tier-labels)?` +
    `|tracked-categories|billing/status|places/.*|invoices|invoices/${U}|orders/stock-availability` +
    `|products|products/${U}|products/barcode/.*|products/categories|product-categories(/labels)?|products/${U}/units|product-units.*|units` +
    `|customers|customers/tags|customers/${U}(/contacts|/prices|/price-layer)?|drafts(/.*)?)$`,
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
const show = (ui: React.ReactElement, access = I) =>
  renderWithProviders(<StaffAccessValue value={access}>{ui}</StaffAccessValue>);
const record = (path: string, access = I) => {
  mockPath = path;
  return show(<StaffAccessPages limited={access.limited}>full page</StaffAccessPages>, access);
};
const settled = () => new Promise((r) => setTimeout(r, 100));
const button = (name: string | RegExp) => screen.queryByRole("button", { name });

beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
  jest.clearAllMocks();
  mockAsked.length = 0;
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
  it("customers: Add customer is there; export, removed, regulated and restore are not", async () => {
    show(<CustomersPage />);
    expect(await screen.findAllByText("Acme Co")).not.toHaveLength(0);
    await settled();
    expect(screen.getAllByRole("button", { name: /(add|new) customer/i })).not.toHaveLength(0);
    for (const gone of [/export/i, /show removed/i, /^regulated$/i, /^select$/i])
      expect(button(gone)).toBeNull();
    expect(closedReads()).toEqual([]);
  });
  it("products: look only", async () => {
    show(<ProductsPage />);
    await settled();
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
  const sell = async () => {
    mockAnswers["/products/barcode/012345678905"] = {
      id: PROD,
      name: "Widget",
      pricePerUnit: "50.00",
    };
    window.history.replaceState({}, "", `/invoices/new?customerId=${CUST}`);
    const user = userEvent.setup();
    show(<NewInvoicePage />);
    expect(await screen.findByRole("heading", { name: "New invoice" })).toBeInTheDocument();
    await screen.findAllByText("Acme Co");
    const search = screen.getAllByPlaceholderText(/search.*product|scan/i)[0];
    await user.type(search, "012345678905{Enter}");
    await screen.findByDisplayValue("Widget");
    await user.click(screen.getByRole("button", { name: /issue invoice/i }));
    await waitFor(() => expect(mockSend).toHaveBeenCalled());
    return mockSend.mock.calls.find(([, url]) => url === "/orders/sell")?.[2];
  };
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
  it("a customer whose terms are served: the term goes along (control)", async () => {
    mockAnswers[`/customers/${CUST}`] = { ...customer, defaultPaymentTerms: "Net 15" };
    expect(await sell()).toMatchObject({ paymentTermsLabel: "Net 15" });
  });
});

describe("Edit", () => {
  it("own draft: a quantity saves, no order is read, and a field the answer left out is not sent", async () => {
    mockAnswers[`/invoices/${ID}`] = {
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
});
