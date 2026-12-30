import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import NewInvoicePage from "./page";
import { invoiceDraftKey } from "@/lib/invoice-draft-storage";

/**
 * W-1870 PR-3 (N1-N8): the New sale line starts at the customer's last price (the ONE rule, invoiceLineStart), says where
 * the price came from, sends it, and never starts over a price it must not replace. Harness: page.price-history.test.tsx.
 */

window.HTMLElement.prototype.scrollIntoView = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));

let mockUser: Record<string, unknown> | null = null;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockUser, isAuthenticated: !!mockUser, isLoading: false }),
}));

let mockPriceEditAllowed = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockPriceEditAllowed,
}));

let mockCustomers: Array<Record<string, unknown>> = [];
let mockCustomerPrices: Array<Record<string, unknown>> = [];
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: mockCustomers } }),
  useCustomerPrices: () => ({ data: mockCustomerPrices }),
}));

let mockSearchProducts: Array<Record<string, unknown>> = [];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockSearchProducts } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));

const mockCreateSale = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockCreateSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));

jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => 0.3,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));

const YEAR = new Date().getFullYear();
type Memory = Record<string, Record<string, unknown>>;
const memoryRow = (over: Record<string, unknown> = {}) => ({
  lastPrice: 17,
  stickyPrice: null,
  listPriceAtTime: 20,
  lastDay: `${YEAR}-09-26`,
  lastUnitsPerBox: 12,
  ...over,
});
/** Per customer: the `/orders/price-history` answer; a function can hold it back or fail it. */
let mockMemory: (customerId: string) => Promise<{ data: Memory }>;
let mockStock: Array<{ productId: string; availablePieces: number }> = [];
const mockGet = jest.fn((url: string, config?: { params?: Record<string, string> }) => {
  if (url === "/orders/price-history") return mockMemory(config?.params?.customerId ?? "");
  if (url === "/orders/stock-availability") {
    return Promise.resolve({ data: { items: mockStock, allowOversell: false } });
  }
  if (/\/price-summary$/.test(url)) return Promise.resolve({ data: {} });
  return Promise.resolve({ data: {} });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string, config?: unknown) =>
      mockGet(url, config as { params?: Record<string, string> }),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
let mockCreated: ((p: Record<string, unknown>) => void) | undefined;
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: (props: { onCreated: (p: Record<string, unknown>) => void }) => {
    mockCreated = props.onCreated;
    return null;
  },
}));

/** list $20 a case of 12; a tier-3 (special) customer pays $15. */
const COLA = {
  id: "prod-1",
  name: "Cola Case",
  unit: "Case",
  pricePerUnit: "20",
  priceTier3: "15",
  unitsPerBox: 12,
};

type User = ReturnType<typeof userEvent.setup>;
async function pickCustomer(user: User, name: string) {
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(name));
}
async function openSale(customer = "Beta Co") {
  const user = userEvent.setup();
  renderWithProviders(
    <CostPage>
      <NewInvoicePage />
    </CostPage>,
  );
  await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
  await pickCustomer(user, customer);
  // the memory answer is in hand before the pick (the start decides only from an answer already there)
  await waitFor(() =>
    expect(mockGet.mock.calls.some(([u]) => u === "/orders/price-history")).toBe(true),
  );
  await new Promise((r) => setTimeout(r, 20));
  return user;
}
async function pickCola(user: User) {
  const input = screen.getAllByPlaceholderText("Description / product…")[0];
  await user.click(input);
  await user.type(input, "Cola");
  await user.click(await screen.findByText("Cola Case"));
}
const rate = () => (screen.getByLabelText("Unit price") as HTMLInputElement).value;

beforeEach(() => {
  jest.clearAllMocks();
  window.localStorage.clear();
  mockUser = null;
  mockPriceEditAllowed = true;
  mockCustomers = [
    { id: "cust-1", businessName: "Acme Co", pricingTier: 3 },
    { id: "cust-2", businessName: "Beta Co" },
    { id: "cust-3", businessName: "Gamma Co" },
  ];
  mockSearchProducts = [COLA];
  mockStock = [];
  mockCustomerPrices = [];
  mockMemory = async (c): Promise<{ data: Memory }> => ({
    data:
      c === "cust-2"
        ? { "prod-1": memoryRow() }
        : c === "cust-3"
          ? { "prod-1": memoryRow({ lastPrice: 18 }) }
          : ({} as Memory),
  });
});

describe("W-1870 PR-3: the new invoice starts at the customer's last price", () => {
  it("N1: a regular's product starts at the last price and says so", async () => {
    const user = await openSale();
    await pickCola(user);
    await waitFor(() => expect(rate()).toContain("17"));
    // PR-9: the chip says it ("Last price · Sep 26"); the one undo link stays; no struck tier price
    const chip = screen.getByRole("button", { name: /^Price history: Last price, Sep 26/ });
    expect(chip).toHaveTextContent("Last price · Sep 26");
    const src = screen.getByTestId("price-source");
    expect(src.querySelector("s")).toBeNull();
    expect(within(src).getByRole("button", { name: "Back to $20.00" })).toBeVisible();
  });

  it("N2: the started price is sent, as the line's own unitPrice", async () => {
    const user = await openSale();
    await pickCola(user);
    await waitFor(() => expect(rate()).toContain("17"));
    await user.click(screen.getByRole("button", { name: /issue invoice|save draft invoice/i }));
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalled());
    const items = (mockCreateSale.mock.calls[0][0] as { items: Array<Record<string, unknown>> })
      .items;
    expect(items[0]).toMatchObject({ productId: "prod-1", unitPrice: 17 });
  });

  const NO_START: Array<[string, () => void]> = [
    ["a SPECIAL tier price", () => void 0],
    ["no price-edit right", () => (mockPriceEditAllowed = false)],
    [
      "a pack mismatch",
      () => (mockMemory = async () => ({ data: { "prod-1": memoryRow({ lastUnitsPerBox: 24 }) } })),
    ],
    [
      "the memory basis (a special-tier customer's sticky upsell)",
      () =>
        (mockMemory = async () => ({
          data: { "prod-1": memoryRow({ lastPrice: 22, stickyPrice: 22 }) },
        })),
    ],
    ["a failed memory read", () => (mockMemory = async () => Promise.reject(new Error("boom")))],
    ["a pending memory read", () => (mockMemory = () => new Promise(() => undefined))],
  ];
  it.each(NO_START)("N3: never starts on %s", async (label) => {
    const special = label === "a SPECIAL tier price" || label.startsWith("the memory basis");
    NO_START.find(([l]) => l === label)![1]();
    // a special-tier customer gets the same memory row as the start case
    if (special)
      mockMemory = async () => ({
        data: {
          "prod-1": memoryRow({
            lastPrice: label.startsWith("the memory") ? 22 : 17,
            stickyPrice: label.startsWith("the memory") ? 22 : null,
          }),
        },
      });
    const user = userEvent.setup();
    renderWithProviders(
      <CostPage>
        <NewInvoicePage />
      </CostPage>,
    );
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    await pickCustomer(user, special ? "Acme Co" : "Beta Co");
    await new Promise((r) => setTimeout(r, 30));
    await pickCola(user);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("price-source")).not.toBeInTheDocument();
    // the price is the catalog's own (tier 3 $15 for the special customer, list $20 otherwise)
    expect(rate()).toContain(special ? "15" : "20");
  });

  it("N4: Back to $tier restores the tier price through the typed-price path and keeps qty", async () => {
    const user = await openSale();
    await pickCola(user);
    await waitFor(() => expect(rate()).toContain("17"));
    const qty = screen.getAllByRole("spinbutton")[0] as HTMLInputElement;
    await user.clear(qty);
    await user.type(qty, "3");
    await user.click(screen.getByRole("button", { name: "Back to $20.00" }));
    expect(rate()).toContain("20");
    expect(screen.queryByTestId("price-source")).not.toBeInTheDocument();
    expect((screen.getAllByRole("spinbutton")[0] as HTMLInputElement).value).toBe("03");
  });

  it("N5: a customer switch drops a started line to the new customer's price and does not re-start it", async () => {
    const user = await openSale();
    await pickCola(user);
    await waitFor(() => expect(rate()).toContain("17"));
    await user.click(screen.getByTitle("Remove customer"));
    await pickCustomer(user, "Gamma Co");
    await waitFor(() => expect(screen.queryByTestId("price-source")).not.toBeInTheDocument());
    expect(rate()).toContain("20");
    expect(rate()).not.toContain("18");
  });

  it("N6: a restored draft never keeps a stored start", async () => {
    mockUser = { id: "user-1", role: "SUPER_ADMIN", tenantSlug: "acme" };
    const key = invoiceDraftKey("acme", "user-1")!;
    window.localStorage.setItem(
      key,
      JSON.stringify({
        v: 1,
        savedAt: Date.now() - 60_000,
        total: 0,
        data: {
          basis: "newSale",
          customer: { id: "cust-2", businessName: "Beta Co" },
          reference: "",
          subject: "",
          terms: "",
          issueDate: "2026-10-13",
          dueDate: "2026-11-12",
          dueDateEdited: false,
          termsText: "",
          notes: "",
          deliveredNow: true,
          deliveredOn: "2026-10-13",
          depositOpen: false,
          depositPercent: null,
          depositDueDate: "",
          adjustment: 0,
          lines: [
            {
              productId: "prod-1",
              description: "Cola Case",
              qty: 1,
              unitPrice: 17,
              discount: 0,
              taxable: false,
              startedFrom: {
                customerId: "cust-2",
                basis: "last-discount",
                lastDay: `${YEAR}-09-26`,
                tierPrice: 20,
                price: 17,
              },
            },
          ],
        },
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(
      <CostPage>
        <NewInvoicePage />
      </CostPage>,
    );
    await user.click(await screen.findByRole("button", { name: /^restore/i }));
    await screen.findByDisplayValue("Cola Case");
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("price-source")).not.toBeInTheDocument();
  });

  it("N7: cost is behind the Show cost toggle; the below-floor warning still shows", async () => {
    mockSearchProducts = [{ ...COLA, averageCost: "1.50" }]; // $18 a case, floor 30%: a $17 start is below cost
    const user = await openSale();
    await pickCola(user);
    await waitFor(() => expect(rate()).toContain("17"));
    expect(screen.queryByText(/^cost \$/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Set to floor/ })).toBeVisible();
    expect(screen.queryByTestId("cost-eye")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show cost" }));
    expect(screen.getByText(/^cost \$18\.00/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Hide cost" }));
    expect(screen.queryByText(/^cost \$/)).not.toBeInTheDocument();
  });

  it("N8: the stock note shows under the quantity, quiet, red when out", async () => {
    mockStock = [{ productId: "prod-1", availablePieces: 30 }];
    const user = await openSale();
    await pickCola(user);
    const note = await screen.findByTestId("line-stock");
    expect(note.textContent).toMatch(/2 cases and 6 pieces left/);
    expect(note).toHaveAttribute("data-level", "ok");
    expect(screen.queryByTestId("line-stock-message")).not.toBeInTheDocument();
  });

  it("N8: nothing left reads red", async () => {
    mockStock = [{ productId: "prod-1", availablePieces: 0 }];
    const user = await openSale();
    await pickCola(user);
    expect(await screen.findByTestId("line-stock")).toHaveAttribute("data-level", "out");
  });

  it("V4: the picker rows show what is on hand, muted, and red at nothing left", async () => {
    mockSearchProducts = [
      { ...COLA, currentStock: "30" },
      { ...COLA, id: "prod-2", name: "Cola Zero", currentStock: "0" },
    ];
    const user = await openSale();
    const input = screen.getAllByPlaceholderText("Description / product…")[0];
    await user.click(input);
    await user.type(input, "Cola");
    const notes = await screen.findAllByTestId("picker-stock");
    expect(notes[0].textContent).toBe("2 cases and 6 pieces left");
    expect(notes[0]).toHaveClass("text-navy/50");
    expect(notes[1].textContent).toBe("None left");
    expect(notes[1]).toHaveClass("text-danger");
  });

  it("N3: a tier-2 customer whose tier column is null (SPECIAL by tier, priced at list) never starts", async () => {
    mockCustomers = [{ id: "cust-4", businessName: "Delta Co", pricingTier: 2 }];
    mockMemory = async () => ({ data: { "prod-1": memoryRow() } });
    mockSearchProducts = [{ ...COLA, priceTier3: undefined, priceTier2: null }];
    const user = await openSale("Delta Co");
    await pickCola(user);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("price-source")).not.toBeInTheDocument();
    expect(rate()).toContain("20");
  });

  it("a product created on a started line does not keep the old start", async () => {
    const user = await openSale();
    await pickCola(user);
    await waitFor(() => expect(rate()).toContain("17"));
    const input = screen.getByPlaceholderText("Description / product…");
    await user.clear(input);
    await user.type(input, "Cola");
    await user.click(await screen.findByText(/Create new product/));
    act(() =>
      mockCreated!({ id: "prod-9", name: "Newly Made", pricePerUnit: "17", unitsPerBox: 12 }),
    );
    // the new product happens to be priced at the same $17.00: only a cleared start hides the source line
    expect(rate()).toContain("17");
    expect(screen.queryByTestId("price-source")).not.toBeInTheDocument();
  });

  it("V4 layout: the name has its own row at full width, the price and stock sit on a second row", async () => {
    mockSearchProducts = [
      { ...COLA, name: "E2E Fancy Long Named Cola Case", currentStock: "30" },
      { ...COLA, id: "prod-2", name: "E2E Zero", currentStock: "0" },
    ];
    const user = await openSale();
    const input = screen.getAllByPlaceholderText("Description / product…")[0];
    await user.click(input);
    await user.type(input, "E2E");
    const names = await screen.findAllByTestId("picker-name");
    const metas = screen.getAllByTestId("picker-meta");
    expect(names).toHaveLength(2);
    for (const [i, name] of names.entries()) {
      expect(name.className).not.toMatch(/truncate|line-clamp/);
      // two rows of one button: the name is never beside the price or the stock
      expect(name.parentElement!.parentElement).toBe(metas[i].parentElement);
      expect(name.parentElement!.contains(metas[i])).toBe(false);
      expect(metas[i].parentElement).toHaveClass("flex-col");
      expect(within(metas[i]).getByTestId("picker-stock")).toBeVisible();
    }
    expect(within(metas[1]).getByTestId("picker-stock")).toHaveTextContent("None left");
    expect(within(metas[1]).getByTestId("picker-stock")).toHaveClass("text-danger");
  });

  it("a tier-1 customer with a per-product tier-3 price row, on a product with no tier-3 price, never starts", async () => {
    mockCustomers = [{ id: "cust-5", businessName: "Epsilon Co", pricingTier: 1 }];
    mockCustomerPrices = [
      { productId: "prod-1", pricingTier: 3, product: { ...COLA, priceTier3: null } },
    ];
    mockMemory = async () => ({ data: { "prod-1": memoryRow() } });
    mockSearchProducts = [{ ...COLA, priceTier3: null }];
    const user = await openSale("Epsilon Co");
    await pickCola(user);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByTestId("price-source")).not.toBeInTheDocument();
    expect(rate()).toContain("20");
  });
});
