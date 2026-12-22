import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import InvoiceDetailPage from "./page";
import NewInvoicePage from "../new/page";

/**
 * W-2605 (invoice-first decision rule 11, test 17): an order-linked invoice cannot be duplicated (RF-011), so its menu
 * offers Sell again, which opens New invoice filled from that sale's order at today's prices.
 */
let mockInvoice: Record<string, unknown>;
let mockDenied: string[] = [];
let mockLed = false;
const mockPush = jest.fn();
const mockCreateSale = jest.fn();
const mockToast = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  useParams: () => ({ id: "inv-1" }),
  usePathname: () => "/invoices/inv-1",
  useSearchParams: () => new URLSearchParams(),
}));
const WIDGET = {
  id: "prod-1",
  name: "Acme Widget",
  unit: "case",
  unitsPerBox: 12,
  pricePerUnit: 15,
  priceTier2: 12,
  priceTier3: 0,
  priceTier4: 0,
  priceTier5: 0,
  isActive: true,
};
const mockGet = jest.fn((url: string) => {
  if (url === "/settings")
    return Promise.resolve({ data: { invoiceLed: mockLed, invoiceStartMode: "chooser" } });
  if (url === "/customers/cust-1")
    return Promise.resolve({ data: { id: "cust-1", businessName: "Acme Co", pricingTier: 2 } });
  if (url === "/customers/cust-1/order-suggestions?orderId=o9")
    return Promise.resolve({
      data: {
        customerId: "cust-1",
        usuallyBuys: [],
        recentOrders: [],
        products: { "prod-1": WIDGET },
        // the order's line was typed at 10.00 on the day; the answer carries no price at all
        order: {
          id: "o9",
          orderNumber: "ORD-9",
          date: "2025-01-02T00:00:00.000Z",
          status: "DELIVERED",
          lines: [
            { productId: "prod-1", qty: 36, boxes: 3, pieces: 0, unitsPerBox: 12, unitLabel: null },
          ],
          charges: 0,
          mixes: 0,
        },
      },
    });
  return Promise.resolve({ data: {} });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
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
    useInvoice: () => ({ data: mockInvoice, isLoading: false, isError: false }),
  };
});
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockCreateSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: { data: [] } }),
  useCustomerPrices: () => ({ data: [] }),
  useCustomerAdvancePayments: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useUnapplyCreditNote: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));

const invoice = (over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0014",
  status: "SENT",
  total: "30.00",
  paidAmount: "0.00",
  balanceDue: "30.00",
  issueDate: "2025-01-02T00:00:00.000Z",
  customerId: "cust-1",
  customer: { id: "cust-1", businessName: "Acme Co" },
  items: [],
  payments: [],
  orderId: "o9",
  orderNumber: "ORD-9",
  order: { status: "DELIVERED", orderNumber: "ORD-9" },
  ...over,
});
const NO_ORDER = { orderId: null, orderNumber: undefined, order: null };

beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn(); // jsdom has none; a pick scrolls to its row
});
beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  seedSession("OPERATOR");
  mockInvoice = invoice();
  mockDenied = [];
  mockLed = false;
});
afterEach(() => seedSession(null));
afterAll(() => window.history.pushState({}, "", "/"));

/** Opens the invoice page's menu and reports which of the two copy actions it offers. */
async function menu() {
  const view = renderWithProviders(<InvoiceDetailPage />);
  await waitFor(() => expect(view.queryClient.getQueryState(["settings"])?.status).toBe("success"));
  const user = userEvent.setup({ pointerEventsCheck: 0 });
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await screen.findAllByRole("menuitem");
  return {
    view,
    user,
    sellAgain: screen.queryByText("Sell again") !== null,
    duplicate: screen.queryByText("Duplicate") !== null,
  };
}

describe("Sell again (W-2605)", () => {
  it("Sell again on an order-linked invoice pre-fills 3 Cases from the order, priced at today's tier 12.00, no reason prompt", async () => {
    const { view, user } = await menu();
    await user.click(screen.getByText("Sell again"));
    expect(mockPush).toHaveBeenCalledWith("/invoices/new?customerId=cust-1&orderId=o9");
    view.unmount();

    window.history.pushState({}, "", mockPush.mock.calls[0][0] as string);
    renderWithProviders(<NewInvoicePage />);
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Added 1 line from the earlier sale" }),
      ),
    );
    expect(screen.queryByPlaceholderText(/reason/i)).toBeNull();
    expect(mockCreateSale).not.toHaveBeenCalled(); // nothing is saved until they issue
    await userEvent.setup().click(screen.getByRole("button", { name: /issue invoice/i }));
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    const body = mockCreateSale.mock.calls[0][0] as { items: Array<Record<string, unknown>> };
    expect(body.items).toEqual([
      expect.objectContaining({ productId: "prod-1", qty: 36, boxes: 3, unitPrice: 12 }),
    ]);
    expect(body.items[0].overrideReason).toBeUndefined();
  });

  it.each(["DRAFT", "SENT", "PAID", "VOID"])(
    "a %s order-linked invoice offers Sell again in place of Duplicate",
    async (status) => {
      mockInvoice = invoice({ status });
      expect(await menu()).toMatchObject({ sellAgain: true, duplicate: false });
    },
  );

  it("an invoice with no order keeps Duplicate as today", async () => {
    mockInvoice = invoice(NO_ORDER);
    expect(await menu()).toMatchObject({ sellAgain: false, duplicate: true });
  });

  it("a walk-in sale offers neither: New sale cannot pick that customer", async () => {
    mockInvoice = invoice({ customer: { id: "cust-1", businessName: "Walk-in", isWalkIn: true } });
    expect(await menu()).toMatchObject({ sellAgain: false, duplicate: false });
  });

  it.each([
    ["no Orders right", ["ORDERS"], false, false],
    ["no Orders right, invoice-led with Finance", ["ORDERS"], true, true],
    ["neither right", ["ORDERS", "FINANCE"], true, false],
  ])("shown only where the sale would be taken: %s", async (_n, denied, led, shown) => {
    mockDenied = denied;
    mockLed = led;
    expect((await menu()).sellAgain).toBe(shown);
  });
});
