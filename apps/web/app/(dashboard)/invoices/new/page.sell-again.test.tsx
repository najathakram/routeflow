import * as React from "react";
import { QueryClient } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { renderHook } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { useSellAgain } from "./use-sell-again";
import NewInvoicePage from "./page";
import { seedSession } from "@/test-utils/session";
import { invoiceDraftKey, writeInvoiceDraft } from "@/lib/invoice-draft-storage";
import { setTenantCookie } from "@/lib/tenant-cookie";

/**
 * W-2605: New invoice reads its address. `?customerId=&orderId=` (Sell again) opens the New sale with the same
 * products, quantities and units at TODAY's prices; `?customerId=` alone picks the customer. Nothing is saved.
 * Harness copied from page.price-layer.test.tsx.
 */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));

const mockCreateSale = jest.fn();
const mockCreateInvoice = jest.fn();
const mockToast = jest.fn();
let mockPrices: { data?: unknown[]; isLoading?: boolean; isPending?: boolean } = { data: [] };
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [] } }),
  useCustomerPrices: () => mockPrices,
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: mockCreateInvoice, isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockCreateSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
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
const line = (o: Record<string, unknown> = {}) => ({
  productId: "prod-1",
  qty: 36,
  boxes: 3,
  pieces: 0,
  unitsPerBox: 12,
  unitLabel: null,
  ...o,
});
const named = (o: Record<string, unknown> = {}) => ({
  id: "o9",
  orderNumber: "ORD-9",
  date: "2024-01-02T00:00:00.000Z",
  status: "CANCELLED", // a voided sale
  lines: [line()],
  charges: 0,
  mixes: 0,
  ...o,
});

let customer: Record<string, unknown>;
let order: Record<string, unknown>;
let products: Record<string, unknown>;
let history: Record<string, unknown>;
let units: unknown[];
/** Milliseconds each URL's answer is held back. */
let late: Record<string, number>;
let fails: string[];
let flags: string[];
let modes: Record<string, string> | undefined;
const respond = (url: string): unknown => {
  if (url === "/customers/cust-1") return customer;
  if (url === "/customers/cust-1/order-suggestions?orderId=o9")
    return { customerId: "cust-1", usuallyBuys: [], recentOrders: [], products, order };
  if (url === "/products/prod-1/units") return units;
  if (url === "/orders/price-history") return history;
  if (url === "/billing/subscription") return { flags };
  if (url === "/tenants/me/features") return { modes };
  if (url === "/customers/cust-1/price-layer")
    return {
      customerId: "cust-1",
      complete: true,
      products: {
        "prod-1": [
          {
            ref: "pack",
            label: null,
            price: 9,
            listPrice: 15,
            source: "customer",
            aboveList: false,
          },
        ],
      },
    };
  return {};
};
const mockGet = jest.fn(async (url: string) => {
  const data = respond(url); // what the server holds when it is asked
  if (late[url]) await new Promise((r) => setTimeout(r, late[url]));
  if (fails.includes(url)) throw new Error("boom");
  return { data };
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn(); // jsdom has none; a pick scrolls to its row
});
beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  seedSession(null);
  mockPrices = { data: [] };
  customer = { id: "cust-1", businessName: "Acme Co", pricingTier: 2 };
  order = named();
  products = { "prod-1": WIDGET };
  history = {};
  units = [];
  late = {};
  fails = [];
  flags = [];
  modes = undefined;
  window.history.pushState({}, "", "/invoices/new?customerId=cust-1&orderId=o9");
});
afterAll(() => window.history.pushState({}, "", "/"));

const issue = async () => {
  await userEvent.setup().click(screen.getByRole("button", { name: /issue invoice/i }));
  await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
  return mockCreateSale.mock.calls[0][0] as { customerId: string; items: any[] };
};
const added = () =>
  waitFor(() =>
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringMatching(/^Added \d+ line/) }),
    ),
  );
const titles = () => mockToast.mock.calls.map((c) => c[0].title);

describe("New invoice from Sell again (W-2605)", () => {
  it("3 cases at a typed 10.00 open as 3 cases at today's tier 12.00, no reason asked", async () => {
    renderWithProviders(<NewInvoicePage />);
    await added();
    expect(screen.queryByPlaceholderText(/reason/i)).toBeNull();
    expect(mockCreateSale).not.toHaveBeenCalled(); // nothing is saved until they do
    expect(mockCreateInvoice).not.toHaveBeenCalled();
    const body = await issue();
    expect(body.customerId).toBe("cust-1");
    expect(body.items).toEqual([
      expect.objectContaining({
        productId: "prod-1",
        qty: 36,
        boxes: 3,
        pieces: 0,
        unitPrice: 12,
      }),
    ]);
    expect(body.items[0].overrideReason).toBeUndefined();
    expect(titles()).toEqual(["Added 1 line from the earlier sale"]);
  });

  const lastGiven = () => {
    customer = { ...customer, pricingTier: 1 };
    history = { "prod-1": { lastPrice: 10, lastUnitsPerBox: 12, lastDay: "2026-01-02" } };
  };

  it("starts a line as a hand pick would: the last given price, with its note", async () => {
    lastGiven();
    renderWithProviders(<NewInvoicePage />);
    await added();
    expect(screen.getAllByTestId("price-source")[0]).toHaveTextContent("Back to $15.00");
    const body = await issue();
    expect(body.items[0]).toEqual(expect.objectContaining({ qty: 36, unitPrice: 10 }));
  });

  it("waits for the price history, however late it answers", async () => {
    lastGiven();
    late["/orders/price-history"] = 250;
    renderWithProviders(<NewInvoicePage />);
    await added();
    expect((await issue()).items[0].unitPrice).toBe(10);
  });

  it("waits to know whether customer price layers are on", async () => {
    flags = ["flag.units_prices_v2"];
    late["/billing/subscription"] = 250;
    renderWithProviders(<NewInvoicePage />);
    await added();
    expect((await issue()).items[0].unitPrice).toBe(9);
  });

  it("re-reads the sale: a price raised since the last Sell again is the one used", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 300_000 } },
    });
    products = { "prod-1": { ...WIDGET, priceTier2: 10 } };
    const first = renderWithProviders(<NewInvoicePage />, { queryClient });
    await added();
    first.unmount();
    mockToast.mockClear();
    localStorage.clear();
    products = { "prod-1": WIDGET }; // tier 2 is 12.00 now
    late["/customers/cust-1/order-suggestions?orderId=o9"] = 100;
    renderWithProviders(<NewInvoicePage />, { queryClient });
    await added();
    expect((await issue()).items[0].unitPrice).toBe(12);
  });

  it("adds nothing until the customer's prices are in", async () => {
    mockPrices = { isLoading: true, isPending: true };
    renderWithProviders(<NewInvoicePage />);
    await waitFor(() =>
      expect(mockGet).toHaveBeenCalledWith("/customers/cust-1/order-suggestions?orderId=o9"),
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(titles()).toEqual([]);
    expect(screen.queryByText("Acme Widget")).toBeNull();
  });

  it("a named unit keeps its unit and count; two lines of one product stay two", async () => {
    units = [
      {
        id: "u1",
        label: "Carton",
        factorToBase: 48,
        price: "40",
        priceTier2: "36",
        priceTier3: null,
        priceTier4: null,
        priceTier5: null,
        isDefaultSelling: false,
        sortOrder: 0,
      },
    ];
    order = named({
      lines: [line(), line({ qty: 96, boxes: 2, unitsPerBox: 48, unitLabel: "Carton" })],
    });
    renderWithProviders(<NewInvoicePage />);
    await added();
    const body = await issue();
    expect(body.items).toHaveLength(2);
    expect(body.items[0]).toEqual(expect.objectContaining({ qty: 36, boxes: 3 }));
    expect(body.items[1]).toEqual(expect.objectContaining({ qty: 2, unitLabel: "Carton" }));
  });

  it("adds once per opening, again after a reload", async () => {
    const first = renderWithProviders(
      <React.StrictMode>
        <NewInvoicePage />
      </React.StrictMode>,
    );
    await added();
    expect(titles()).toEqual(["Added 1 line from the earlier sale"]);
    first.unmount();
    mockToast.mockClear();
    localStorage.clear();
    renderWithProviders(<NewInvoicePage />);
    await added();
    const body = await issue();
    expect(body.items).toHaveLength(1);
    expect(body.items[0].qty).toBe(36);
  });

  it("says once what was left out", async () => {
    order = named({
      lines: [line(), line({ productId: "gone" }), line({ qty: 24, boxes: null, pieces: null })],
      charges: 2,
      mixes: 1,
    });
    renderWithProviders(<NewInvoicePage />);
    await added();
    await waitFor(() =>
      expect(titles()).toEqual([
        "Added 1 line from the earlier sale",
        "1 item is no longer available",
        "1 item could not be added because its quantity is unclear",
        "2 charges typed by hand weren't copied",
        "1 mix line wasn't copied",
      ]),
    );
  });

  it("a waiting unsaved invoice is still offered, not overwritten", async () => {
    seedSession("OPERATOR");
    setTenantCookie("acme");
    const key = invoiceDraftKey("acme", "user-operator")!;
    writeInvoiceDraft(key, {
      basis: "newSale",
      customer: null,
      lines: [{ description: "Acme typed line", qty: 1, unitPrice: 5 }],
    });
    const waiting = localStorage.getItem(key);
    expect(waiting).not.toBeNull();
    renderWithProviders(<NewInvoicePage />);
    await added();
    await new Promise((r) => setTimeout(r, 700)); // past the draft's write debounce
    expect(screen.getByRole("button", { name: /restore/i })).toBeInTheDocument();
    expect(localStorage.getItem(key)).toBe(waiting);
  });

  it("the customer page's New invoice link picks the customer and adds nothing", async () => {
    window.history.pushState({}, "", "/invoices/new?customerId=cust-1");
    renderWithProviders(<NewInvoicePage />);
    await userEvent.setup().click(await screen.findByRole("button", { name: /^new invoice/i }));
    expect(await screen.findByText("Acme Co")).toBeInTheDocument();
    expect(mockGet).not.toHaveBeenCalledWith(expect.stringContaining("order-suggestions"));
    expect(titles()).toEqual([]);
  });

  const CANT_SELL = "That customer can't be sold to here. Pick another customer.";

  it.each([
    ["the walk-in customer", { isWalkIn: true }],
    ["a suspended customer", { user: { status: "SUSPENDED" } }],
    ["a removed customer", { deletedAt: "2026-01-01T00:00:00.000Z" }],
    [
      "an inactive customer while new sales show active ones only",
      { user: { status: "INACTIVE" } },
    ],
  ])("sells nothing to %s", async (_name, over) => {
    customer = { ...customer, ...over };
    renderWithProviders(<NewInvoicePage />);
    await waitFor(() => expect(titles()).toEqual([CANT_SELL]));
    await new Promise((r) => setTimeout(r, 100));
    expect(titles()).toEqual([CANT_SELL]);
    expect(screen.queryByText("Acme Co")).toBeNull();
    expect(screen.queryByDisplayValue("Acme Widget")).toBeNull();
  });

  it("sells to an inactive customer where new sales list them, however late that is known", async () => {
    customer = { ...customer, user: { status: "INACTIVE" } };
    modes = { sale_active_customers_only: "off" };
    late["/tenants/me/features"] = 200;
    renderWithProviders(<NewInvoicePage />);
    await added();
    expect((await issue()).customerId).toBe("cust-1");
  });

  it("a failed customer read says so instead of an empty page", async () => {
    fails = ["/customers/cust-1"];
    renderWithProviders(<NewInvoicePage />);
    await waitFor(() => expect(titles()).toEqual(["Couldn't add those items. Try again."]));
  });

  it("adds nothing once the customer is changed while the lines are on their way", async () => {
    units = [];
    order = named({ lines: [line({ unitLabel: "Carton" })] });
    late["/products/prod-1/units"] = 150;
    const add = jest.fn();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const deps = {
      basis: "newSale" as const,
      setBasis: jest.fn(),
      setCustomer: jest.fn(),
      blocked: false,
      items: [],
      setItems: jest.fn(),
      add,
      tierFor: () => 1,
      toast: mockToast,
    };
    units = [{ id: "u1", label: "Carton", factorToBase: 48, price: "40", isDefaultSelling: false }];
    const view = renderHook(
      ({ id }) => useSellAgain({ ...deps, customer: { id, businessName: id } as never }),
      {
        initialProps: { id: "cust-1" },
        wrapper: ({ children }: { children: React.ReactNode }) => (
          <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
        ),
      },
    );
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/products/prod-1/units"));
    view.rerender({ id: "cust-2" });
    await act(() => new Promise((r) => setTimeout(r, 300)));
    expect(add).not.toHaveBeenCalled();
    expect(titles().filter((t) => /^Added/.test(String(t)))).toEqual([]);
  });
});
