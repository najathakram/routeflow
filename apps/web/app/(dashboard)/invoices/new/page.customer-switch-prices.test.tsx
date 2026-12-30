import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { StaffAccessValue } from "@/lib/staff-access";
import NewInvoicePage from "./page";

/** W-3621: another customer on New invoice: the marks, the buttons and Undo of the edit page. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));

let mockFailed = false;
const mockNoRows: unknown[] = [];
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: {
      data: [
        { id: "cust-a", businessName: "acme-a" },
        { id: "cust-b", businessName: "acme-b", pricingTier: 3 },
        { id: "cust-c", businessName: "acme-c", pricingTier: 4 },
      ],
    },
  }),
  useCustomerPrices: (id?: string) =>
    mockFailed && id !== "cust-a"
      ? { data: undefined, isError: true, error: {}, refetch: jest.fn() }
      : { data: mockNoRows },
}));
let mockRight = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockRight,
}));

let mockFlags: string[] = ["flag.units_v1"];
let mockLadder: Array<Record<string, unknown>> = [];
let mockBarcodeProduct: Record<string, unknown> | undefined;
jest.mock("@/lib/api/units-v2", () => ({
  usePricesV2Enabled: () => false,
  usePricesV2Pending: () => false,
}));
const mockGet = jest.fn(async (url: string) => {
  if (url === "/billing/subscription") return { data: { flags: mockFlags } };
  if (/^\/products\/[^/]+\/units$/.test(url)) {
    return {
      data: mockLadder.map((l) => ({
        ...l,
        productId: url.split("/")[2],
      })),
    };
  }
  if (url.startsWith("/products/barcode/")) {
    if (mockBarcodeProduct) return { data: mockBarcodeProduct };
    throw new Error("not found");
  }
  if (url.endsWith("/pdf")) return { data: { url: "blob:x", invoiceNumber: "INV-1" } };
  return { data: {} };
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/lib/fetch-pdf-blob", () => ({
  fetchPdfBlob: jest.fn().mockResolvedValue(new Blob()),
}));

let mockSearchProducts: Array<Record<string, unknown>> = [];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockSearchProducts } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

const createInvoiceMutate = jest.fn();
const createInvoiceMutateAsync = jest.fn();
const updateInvoiceMutate = jest.fn();
const updateInvoiceMutateAsync = jest.fn();
const createSaleMutate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({
    mutate: createInvoiceMutate,
    mutateAsync: createInvoiceMutateAsync,
    isPending: false,
  }),
  useUpdateInvoice: () => ({
    mutate: updateInvoiceMutate,
    mutateAsync: updateInvoiceMutateAsync,
    isPending: false,
  }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: createSaleMutate, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

const COLA = {
  id: "p-cola",
  name: "Cola",
  unit: "Piece",
  pricePerUnit: "20",
  priceTier3: "18",
  priceTier4: "17",
};
const GUM = {
  id: "p-gum",
  name: "Gum",
  unit: "Box",
  unitsPerBox: 12,
  pricePerUnit: "24",
  priceTier3: "22.8",
};
const TEA = { id: "p-tea", name: "Tea", unit: "Piece", pricePerUnit: "9" };
const WATER = {
  id: "p-water",
  name: "Water",
  unit: "Box",
  unitsPerBox: 24,
  pricePerUnit: "48",
  priceTier3: "44",
};
const CASE = {
  id: "u-case",
  label: "Case",
  factorToBase: 12,
  price: "24.00",
  priceTier3: "22.00",
  isDefaultSelling: false,
  sortOrder: 0,
};

type User = ReturnType<typeof userEvent.setup>;
async function pick(user: User, name: string) {
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(name));
}
async function change(user: User, name: string) {
  await user.click(screen.getByTitle("Remove customer"));
  await pick(user, name);
}
async function scan(user: User, product: Record<string, unknown>) {
  mockBarcodeProduct = product;
  const input = screen.getByPlaceholderText(/scan barcode, or type product name/i);
  await user.click(input);
  await user.type(input, "CODE{Enter}");
  await screen.findByDisplayValue(String(product.name));
}
/** The lines for acme-a, before the customer is changed. */
let access = { limited: false, mayRecordPayments: false, pricesOpen: false };
let kind = /^fee or correction \(no products\)$/i;
async function open(...products: Array<Record<string, unknown>>) {
  const user = userEvent.setup();
  const view = renderWithProviders(
    <StaffAccessValue value={access}>
      <NewInvoicePage />
    </StaffAccessValue>,
  );
  if (!access.limited) {
    await user.click(await screen.findByRole("button", { name: kind }));
  }
  await pick(user, "acme-a");
  for (const p of products) await scan(user, p);
  return { user, ...view };
}
const cells = () => screen.getAllByLabelText<HTMLInputElement>("Unit price");
const prices = () => cells().map((c) => Number(c.value));
async function type(user: User, i: number, price: string) {
  await user.clear(cells()[i]);
  await user.type(cells()[i], price);
  await user.tab();
}
const button = (name: string | RegExp) => screen.queryByRole("button", { name });
const box = () => document.querySelector("[data-moved-prices]");
const press = async (user: User, name: string) => {
  clock += 5_000;
  await user.click(screen.getByRole("button", { name }));
};
const posted = async (user: User) => {
  await user.click(screen.getByRole("button", { name: /save as draft|save draft/i }));
  await waitFor(() =>
    expect(createInvoiceMutate.mock.calls.length + createInvoiceMutateAsync.mock.calls.length).toBe(
      1,
    ),
  );
  const [dto] = [...createInvoiceMutate.mock.calls, ...createInvoiceMutateAsync.mock.calls][0];
  return (dto as { items: Array<Record<string, unknown>> }).items;
};

let clock = 1_000_000;
beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  mockFailed = false;
  mockRight = true;
  access = { limited: false, mayRecordPayments: false, pricesOpen: false };
  mockLadder = [];
  kind = /^fee or correction \(no products\)$/i;
  Element.prototype.scrollIntoView = jest.fn();
  jest.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

it("prices nobody typed change by themselves, marked, with Undo for each and all", async () => {
  const { user } = await open(COLA, GUM);
  expect(prices()).toEqual([20, 24]);
  await change(user, "acme-b");
  expect(prices()).toEqual([18, 22.8]);
  expect(screen.getByTitle("Changed from $20.00 to $18.00 for acme-b.")).toContainElement(
    cells()[0],
  );
  expect(
    screen.getByText("2 prices updated. The total was $44.00 and is now $40.80. Not saved yet."),
  ).toBeInTheDocument();
  await press(user, "Undo Cola: back to $20.00");
  expect(prices()).toEqual([20, 22.8]);
  await press(user, "Use $18.00 for Cola");
  expect(prices()).toEqual([18, 22.8]);
  await press(user, "Undo all");
  expect(prices()).toEqual([20, 24]);
  await press(user, "Update all 2 prices");
  expect(prices()).toEqual([18, 22.8]);
});

it("a typed price stays, with the button; one that is already right gets none", async () => {
  const { user } = await open(COLA, GUM);
  await type(user, 0, "19");
  await type(user, 1, "22.8");
  await change(user, "acme-b");
  expect(prices()).toEqual([19, 22.8]);
  expect(screen.getByText(/^1 price is different for acme-b\./)).toBeInTheDocument();
  expect(button(/for Gum$/)).not.toBeInTheDocument();
  await press(user, "Use $18.00 for Cola");
  expect(prices()).toEqual([18, 22.8]);
  await press(user, "Undo Cola: back to $19.00");
  expect(prices()).toEqual([19, 22.8]);
  await press(user, "Update the price");
  expect((await posted(user)).map((l) => l.unitPrice)).toEqual([18, 22.8]);
});

it("the customer picked before the lines, the same one again, or the first one: nothing is said", async () => {
  const { user } = await open(COLA);
  expect(box()).toBeNull();
  await change(user, "acme-a");
  expect(box()).toBeNull();
  await change(user, "acme-b");
  expect(box()).not.toBeNull();
  await scan(user, TEA); // added for acme-b
  expect(button(/for Tea$|^Undo Tea/)).not.toBeInTheDocument();
});

it("a third customer: from the second one's price, and an undone price is not changed by itself", async () => {
  const { user } = await open(COLA);
  await change(user, "acme-b");
  await change(user, "acme-c");
  expect(prices()).toEqual([17]);
  expect(screen.getByTitle("Changed from $18.00 to $17.00 for acme-c.")).toBeInTheDocument();
  await press(user, "Undo Cola: back to $18.00");
  await change(user, "acme-a");
  expect(prices()).toEqual([18]);
  expect(button("Use $20.00 for Cola")).toBeInTheDocument();
});

it("a Case line: its own unit's price, typed or not", async () => {
  mockLadder = [CASE];
  const { user } = await open(WATER);
  await user.selectOptions(await screen.findByLabelText("Sell Water by"), "Case");
  await waitFor(() => expect(prices()).toEqual([24]));
  await change(user, "acme-b");
  await waitFor(() => expect(prices()).toEqual([22]));
  await press(user, "Undo Water: back to $24.00");
  expect(prices()).toEqual([24]);
  await press(user, "Use $22.00 for Water");
  expect(prices()).toEqual([22]);
  expect(await posted(user)).toMatchObject([{ unitLabel: "Case", unitPrice: 22 }]);
});

it("prices that can't be read: one sentence, never 'no price found'", async () => {
  const { user } = await open(COLA, GUM);
  await type(user, 0, "19");
  mockFailed = true;
  await change(user, "acme-b");
  expect(box()).toHaveTextContent(/^acme-b's prices couldn't be read just now\.$/);
  expect(prices()).toEqual([19, 24]);
  expect(button(/^(Use|Update|Undo)/)).not.toBeInTheDocument();
});

it("no price for the new customer: named, no button", async () => {
  const { user } = await open({ ...TEA, pricePerUnit: "0" }, COLA);
  await type(user, 0, "9");
  await change(user, "acme-b");
  expect(screen.getByText("Not changed: Tea (no price found for acme-b).")).toBeInTheDocument();
  expect(button(/for Tea$|^Undo Tea/)).not.toBeInTheDocument();
});

it("a limited person with the price switch gets the buttons (W-3599)", async () => {
  access = { limited: true, mayRecordPayments: false, pricesOpen: true };
  const { user } = await open(COLA);
  await change(user, "acme-b");
  await press(user, "Undo Cola: back to $20.00");
  expect(prices()).toEqual([20]);
});

it.each([
  ["no price right", false, false],
  ["a limited person without the switch", true, true],
])("%s: this customer's prices, and nothing to press", async (_name, right, limited) => {
  mockRight = right;
  access = { ...access, limited };
  const { user } = await open(COLA);
  await change(user, "acme-b");
  expect(prices()).toEqual([18]);
  expect(box()).toBeNull();
});

it("a line given free is named, without a button, and Update all leaves it free", async () => {
  const { user } = await open(COLA, GUM);
  await type(user, 0, "19");
  await type(user, 1, "0");
  await change(user, "acme-b");
  expect(screen.getByText("Not changed: Gum (acme-b's price is $22.80).")).toBeInTheDocument();
  expect(button(/for Gum$/)).not.toBeInTheDocument();
  await press(user, "Update the price");
  expect(prices()).toEqual([18, 0]);
});

it("a price that would bring a line below its own discount is named, without a button", async () => {
  const { user } = await open(COLA, GUM);
  await type(user, 0, "20");
  const [discount] = screen.getAllByLabelText<HTMLInputElement>("Line discount");
  await user.clear(discount);
  await user.type(discount, "20");
  await user.tab();
  await change(user, "acme-b");
  expect(screen.getByText("Not changed: Cola (acme-b's price is $18.00).")).toBeInTheDocument();
  expect(button(/for Cola$/)).not.toBeInTheDocument();
  expect(prices()).toEqual([20, 22.8]); // Gum by itself, with its Undo
  expect(button("Undo Gum: back to $24.00")).toBeInTheDocument();
});

it("a price typed while no customer is chosen stays, with the button", async () => {
  const { user } = await open(COLA);
  await user.click(screen.getByTitle("Remove customer"));
  await type(user, 0, "19");
  await pick(user, "acme-b");
  expect(prices()).toEqual([19]);
  expect(screen.queryByTitle(/^Changed from/)).not.toBeInTheDocument();
  expect(button("Use $18.00 for Cola")).toBeInTheDocument();
});

it("a scan right after a press, or on the button, adds its line", async () => {
  const { user } = await open(COLA);
  await change(user, "acme-b");
  await press(user, "Undo Cola: back to $20.00");
  const field = screen.getByPlaceholderText(/scan barcode, or type product name/i);
  await waitFor(() => expect(field).toHaveFocus());
  mockBarcodeProduct = TEA;
  await user.keyboard("CODE{Enter}");
  expect(await screen.findByDisplayValue("Tea")).toBeInTheDocument();
  expect(prices()).toEqual([20, 9]);

  act(() => screen.getByRole("button", { name: "Use $18.00 for Cola" }).focus());
  mockBarcodeProduct = GUM;
  await user.keyboard("CODE{Enter}");
  expect(await screen.findByDisplayValue("Gum")).toBeInTheDocument();
  expect(prices()[0]).toBe(20);
});

it("a New sale's Case line: its own price is the server's to work out, an undone one is sent", async () => {
  kind = /^new invoice/i;
  mockLadder = [CASE];
  const { user } = await open(WATER);
  await user.selectOptions(await screen.findByLabelText("Sell Water by"), "Case");
  await waitFor(() => expect(prices()).toEqual([24]));
  await change(user, "acme-b");
  await waitFor(() => expect(prices()).toEqual([22]));
  const sent = async () => {
    await user.click(screen.getByRole("button", { name: /issue invoice/i }));
    return createSaleMutate.mock.calls.at(-1)![0].items[0];
  };
  await press(user, "Undo Water: back to $24.00");
  expect(await sent()).toMatchObject({ unitLabel: "Case", unitPrice: 24 });
  await press(user, "Use $22.00 for Water");
  expect(await sent()).not.toHaveProperty("unitPrice");
  expect(createSaleMutate).toHaveBeenCalledTimes(2);
});
