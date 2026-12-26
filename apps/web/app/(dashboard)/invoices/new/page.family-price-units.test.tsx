import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

/** W-3138: the family price on unit (Case) lines. Harness as page.unit-picker.test.tsx. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));

let mockRole: string | null = "OPERATOR";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockRole ? { id: "u1", role: mockRole } : null }),
}));

let mockCustomers: Array<Record<string, unknown>> = [];
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: mockCustomers } }),
  useCustomerPrices: () => ({ data: [] }),
}));

let mockFlags: string[] = ["flag.units_v1"];
let mockLadder: Array<Record<string, unknown>> = [];
let mockLadderGate: Promise<void> | null = null;
let mockLadderFail = false;
let mockOver: Record<string, Record<string, unknown>> = {};
let mockBarcodeProduct: Record<string, unknown> | undefined;
let flagOn = true;
jest.mock("@/lib/api/units-v2", () => ({
  usePricesV2Enabled: () => flagOn,
  usePricesV2Pending: () => false,
}));
let layerResponder: () => Promise<unknown> = () => Promise.resolve({ data: {} });
const mockGet = jest.fn(async (url: string) => {
  if (url === "/customers/cust-1/price-layer") return layerResponder();
  if (url === "/billing/subscription") return { data: { flags: mockFlags } };
  if (/^\/products\/[^/]+\/units$/.test(url)) {
    if (mockLadderGate) await mockLadderGate;
    if (mockLadderFail) throw new Error("units down");
    return {
      data: mockLadder.map((l) => ({
        ...l,
        ...(mockOver[url.split("/")[2]] ?? {}),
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

const level = (over: Record<string, unknown>) => ({
  id: "u-case",
  productId: "p-24",
  label: "Case",
  factorToBase: 12,
  price: "24.00",
  priceTier2: null,
  priceTier3: "22.00",
  priceTier4: null,
  priceTier5: null,
  isDefaultSelling: false,
  sortOrder: 0,
  ...over,
});
const BOXED = {
  id: "p-24",
  name: "Soda",
  unit: "Box",
  pricePerUnit: "48",
  priceTier3: "44",
  unitsPerBox: 24,
  scanMatch: { levels: ["BOX", "UNIT"] },
};
const THREE_PACK = { id: "p-3", name: "Gum", unit: "Box", pricePerUnit: "10", unitsPerBox: 3 };

async function open(tier?: number) {
  mockCustomers = [{ id: "cust-1", businessName: "Acme Co", pricingTier: tier }];
  const user = userEvent.setup();
  const view = renderWithProviders(<NewInvoicePage />);
  await user.click(
    await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
  );
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  return { user, ...view };
}
async function scan(user: ReturnType<typeof userEvent.setup>, product: Record<string, unknown>) {
  mockBarcodeProduct = product;
  const input = screen.getByPlaceholderText(/scan barcode, or type product name/i);
  await user.click(input);
  await user.type(input, "CODE{Enter}");
  await screen.findByDisplayValue(String(product.name));
}
const posted = () =>
  (createInvoiceMutate.mock.calls[0][0] as { items: Array<Record<string, unknown>> }).items;
const btn = (re: RegExp) => screen.getByRole("button", { name: re });
const notChecking = () =>
  waitFor(() => expect(screen.queryByText(/checking this customer/i)).not.toBeInTheDocument());

// list $48 (pack), Case $24 list; tier 3 pack $44, Case $22. The customer's typed pack $40 puts the Case at $21 (customer-shape).
const layerOf = (complete = true, products: Record<string, unknown[]> | null = null) => ({
  data: {
    customerId: "cust-1",
    complete,
    products: products ?? {
      "p-24": [
        {
          ref: "pack",
          label: null,
          price: 40,
          listPrice: 48,
          source: "customer",
          aboveList: false,
        },
        {
          ref: "u-case",
          label: "Case",
          price: 21,
          listPrice: 24,
          source: "customer-shape",
          aboveList: false,
        },
      ],
    },
  },
});

beforeEach(() => {
  jest.clearAllMocks();
  Element.prototype.scrollIntoView = jest.fn();
  URL.createObjectURL = jest.fn(() => "blob:preview");
  URL.revokeObjectURL = jest.fn();
  mockRole = "OPERATOR";
  mockFlags = ["flag.units_v1"];
  mockLadder = [level({})];
  mockLadderGate = null;
  mockLadderFail = false;
  mockBarcodeProduct = undefined;
  mockSearchProducts = [];
  flagOn = true;
  layerResponder = () => Promise.resolve(layerOf());
  createInvoiceMutateAsync.mockResolvedValue({ id: "inv-1" });
  updateInvoiceMutateAsync.mockResolvedValue({ id: "inv-1" });
});

const fl = (n: string) => ({
  ...BOXED,
  id: "p-" + n,
  name: n,
  parentProductId: "fam",
  parent: { id: "fam", name: "Cola" },
  scanMatch: { levels: ["BOX"] },
});
const rates = () => screen.getAllByLabelText("Unit price") as HTMLInputElement[];
const vals = () => rates().map((r) => r.value);
const makes = () => screen.queryAllByRole("button", { name: /^Make / }).map((b) => b.textContent);
async function scan2(user: ReturnType<typeof userEvent.setup>, n: string, i: number) {
  mockBarcodeProduct = fl(n);
  const input = screen.getByPlaceholderText(/scan barcode, or type product name/i);
  await user.click(input);
  await user.type(input, "CODE{Enter}");
  await waitFor(() => expect(rates()).toHaveLength(i + 1));
}
const typeAt = async (user: ReturnType<typeof userEvent.setup>, i: number, v: string) => {
  await user.click(rates()[i]);
  await user.keyboard(v);
  await user.tab();
  await act(() => new Promise((r) => setTimeout(r, 20)));
};
const toCase = async (user: ReturnType<typeof userEvent.setup>, i: number) =>
  user.selectOptions((await screen.findAllByRole("combobox", { name: /^Sell .* by$/ }))[i], "Case");
describe("W-3138 unit lines", () => {
  beforeEach(() => {
    mockOver = {};
  });
  it("a price the customer has on the Case only is special: it stays, and is named", async () => {
    layerResponder = () =>
      Promise.resolve(
        layerOf(true, {
          "p-Mango": [
            {
              ref: "u-case",
              label: "Case",
              price: 18,
              listPrice: 24,
              source: "customer",
              aboveList: false,
            },
          ],
        }),
      );
    const { user } = await open(1);
    await notChecking();
    await scan2(user, "Lime", 0);
    await scan2(user, "Mango", 1);
    await toCase(user, 0);
    await toCase(user, 1);
    await waitFor(() => expect(vals()).toEqual(["24.00", "18.00"]));
    await typeAt(user, 0, "22");
    expect(makes()).toEqual([]);
    expect(vals()).toEqual(["22.00", "18.00"]);
  });
  it("a unit change on the typed line offers nothing nobody typed", async () => {
    flagOn = false;
    mockOver = { "p-Mango": { price: "26.00" } };
    const { user } = await open(1);
    await scan2(user, "Lime", 0);
    await scan2(user, "Mango", 1);
    await toCase(user, 1);
    await typeAt(user, 0, "45");
    await toCase(user, 0);
    await waitFor(() => expect(vals()).toEqual(["24.00", "26.00"]));
    expect(makes()).toEqual([]);
  });

  const changed = async (customer: boolean) => {
    flagOn = false;
    let user = userEvent.setup();
    if (customer) user = (await open(1)).user;
    else {
      renderWithProviders(<NewInvoicePage />);
      await user.click(
        await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
      );
    }
    await scan2(user, "Lime", 0);
    await scan2(user, "Mango", 1);
    await typeAt(user, 0, "45");
    await user.click(screen.getByRole("button", { name: "Make it $45.00 too" }));
    return user;
  };
  const undo = () => screen.queryByRole("button", { name: "Undo 1 price" });
  it.each([
    ["preview", /^preview$/i],
    ["save as draft", /save as draft/i],
  ])("%s refused with no customer: nothing saved, Undo stays", async (_n, re) => {
    const user = await changed(false);
    await user.click(btn(re));
    expect(await screen.findByText("Please select a customer.")).toBeInTheDocument();
    expect(undo()).toBeInTheDocument();
  });
  it("a save the server refuses keeps Undo", async () => {
    const user = await changed(true);
    createInvoiceMutate.mockImplementation((_d: unknown, o: { onError: (e: unknown) => void }) =>
      o.onError(new Error("down")),
    );
    await user.click(btn(/save as draft/i));
    expect(createInvoiceMutate).toHaveBeenCalled();
    expect(undo()).toBeInTheDocument();
  });
  it("a preview that works keeps Undo", async () => {
    const user = await changed(true);
    await user.click(btn(/^preview$/i));
    await user.click(await screen.findByRole("button", { name: "Close" }));
    expect(undo()).toBeInTheDocument();
  });
});
