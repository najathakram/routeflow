import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import NewInvoicePage from "./page";
import { invoiceDraftKey } from "@/lib/invoice-draft-storage";

/**
 * W-1870 PR-9 (page level): Set to floor hands focus to that line's Rate; "Show cost" is the one cost control, no per-line eye.
 * Harness: page.last-given-start.test.tsx.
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

describe("W-1870 PR-9: the aid stack on New sale", () => {
  const addCola = async (user: User) => {
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    const inputs = screen.getAllByPlaceholderText("Description / product…");
    await user.click(inputs[inputs.length - 1]);
    await user.type(inputs[inputs.length - 1], "Cola");
    const hits = await screen.findAllByText("Cola Case");
    await user.click(hits[hits.length - 1]);
  };

  it("Set to floor puts focus on that line's Rate input, never on the page body", async () => {
    mockSearchProducts = [{ ...COLA, averageCost: "1.50" }]; // $18 a case, floor 30%: the $17 start is below it
    const user = await openSale();
    await pickCola(user);
    await waitFor(() => expect(rate()).toContain("17"));
    await user.click(screen.getByRole("button", { name: /^Set to floor/ }));
    await waitFor(() => expect(screen.getByLabelText("Unit price")).toHaveFocus());
    expect(document.activeElement).not.toBe(document.body);
  });

  it("F12: picking a below-floor product scrolls the red cue clear of the bar, once", async () => {
    mockSearchProducts = [{ ...COLA, averageCost: "1.50" }];
    const hosts: Element[] = [];
    window.HTMLElement.prototype.scrollIntoView = function (this: Element) {
      hosts.push(this);
    };
    const user = await openSale();
    expect(hosts).toHaveLength(0); // nothing scrolls on load
    await pickCola(user);
    await screen.findByRole("button", { name: /^Set to floor/ });
    await waitFor(() =>
      expect(hosts.filter((h) => h.querySelector("[data-floor-cue]"))).toHaveLength(1),
    );
  });

  it('there is no per-line cost eye on New sale; "Show cost" reveals cost and margin on every line', async () => {
    mockSearchProducts = [{ ...COLA, averageCost: "1.50" }];
    const user = await openSale();
    await pickCola(user);
    await addCola(user);
    await waitFor(() => expect(screen.getAllByLabelText("Unit price")).toHaveLength(2));
    expect(screen.queryByTestId("cost-eye")).not.toBeInTheDocument();
    expect(screen.queryByText(/^cost \$/)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Show cost" }));
    expect(screen.getAllByText(/^cost \$18\.00/)).toHaveLength(2);
    expect(screen.queryByTestId("cost-eye-off")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Hide cost" }));
    expect(screen.queryByText(/^cost \$/)).not.toBeInTheDocument();
  });
});
