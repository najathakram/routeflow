import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

/** W-3205: a scan with the cursor in a price or count box adds the product; the box keeps its value. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: { data: [{ id: "cust-1", businessName: "Acme Co" }] } }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
const mockCreate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: mockCreate, isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: jest.fn(), isPending: false }),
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

const ALPHA = { id: "p-a", name: "Alpha", pricePerUnit: "4.00" };
const BETA = { id: "p-b", name: "Beta", pricePerUnit: "7.00" };
const GAMMA = { id: "p-g", name: "Gamma", pricePerUnit: "2.00" };
const SODA = { id: "p-s", name: "Soda", pricePerUnit: "60.00", unitsPerBox: 24 };
const A = "1000000000009";
const B = "012345678905";
const INSIDE_B = "45678905";
const SODA_PACK = "2000000000024";
const SODA_UNIT = "2000000000017";
const catalog: Record<string, Record<string, unknown>> = {
  [A]: ALPHA,
  [B]: BETA,
  [INSIDE_B]: GAMMA,
  [SODA_PACK]: { ...SODA, scanMatch: { levels: ["BOX"] } },
  [SODA_UNIT]: { ...SODA, scanMatch: { levels: ["UNIT"] } },
};
/** Set by a test to answer the next barcode lookups itself. */
let mockAnswer: ((code: string) => Promise<unknown>) | undefined;
const mockGet = jest.fn((url: string) => {
  if (!url.startsWith("/products/barcode/")) return Promise.resolve({ data: {} });
  const code = url.split("/").pop()!;
  if (mockAnswer) return mockAnswer(code);
  return catalog[code]
    ? Promise.resolve({ data: catalog[code] })
    : Promise.reject({ response: { status: 404 } });
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

type User = ReturnType<typeof userEvent.setup>;
const bar = () => screen.getByPlaceholderText(/scan barcode, or type product name/i);
/** The pack count box of a boxed line. */
const packs = () => screen.getByTitle("Extra pieces").parentElement!.querySelector("input")!;
const price = (row = 0) => screen.getAllByLabelText("Unit price")[row] as HTMLInputElement;
const names = () =>
  screen
    .getAllByPlaceholderText("Description / product…")
    .map((el) => (el as HTMLInputElement).value)
    .filter(Boolean);

async function open(code = A, name = "Alpha") {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(
    await screen.findByRole("button", { name: /^fee or correction \(no products\)$/i }),
  );
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  await user.type(bar(), `${code}{Enter}`);
  await screen.findByDisplayValue(name);
  return user;
}
/** Click into a box (its value is selected) and type. */
async function into(user: User, el: HTMLElement, keys: string) {
  await user.click(el);
  await user.keyboard(keys);
}
async function sent(user: User) {
  await user.click(screen.getByRole("button", { name: /save as draft/i }));
  await waitFor(() => expect(mockCreate).toHaveBeenCalled());
  const dto = mockCreate.mock.calls[0][0] as { items: Array<Record<string, unknown>> };
  return dto.items.map(({ productId, unitPrice, qty }) => [productId, unitPrice, qty]);
}
/** A barcode lookup the test releases itself. */
function held() {
  let done!: (product?: unknown) => void;
  mockAnswer = () =>
    new Promise((ok, no) => {
      done = (p) => (p ? ok({ data: p }) : no({ response: { status: 404 } }));
    });
  return async (product?: unknown) => {
    mockAnswer = undefined;
    await act(async () => done(product));
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  mockAnswer = undefined;
  Element.prototype.scrollIntoView = jest.fn();
});

describe("W-3205 a scan in a price or count box", () => {
  it("adds the product and leaves the selected price as it was, cursor kept", async () => {
    const user = await open();
    await into(user, price(), `${B}{Enter}`);
    await waitFor(() => expect(names()).toEqual(["Alpha", "Beta"]));
    expect(price().value).toBe("4.00");
    expect(price()).toHaveFocus();
    expect(await sent(user)).toEqual([
      ["p-a", 4, 1],
      ["p-b", 7, 1],
    ]);
  });

  it("is seen behind a typed 3.50, where the digits do not show", async () => {
    const user = await open();
    await into(user, price(), `3.50${B}{Enter}`);
    await waitFor(() => expect(names()).toEqual(["Alpha", "Beta"]));
    await waitFor(() => expect(price().value).toBe("3.50"));
    expect((await sent(user))[0]).toEqual(["p-a", 3.5, 1]);
  });

  it("works twice in a row", async () => {
    const user = await open();
    await into(user, price(), `${B}{Enter}`);
    await waitFor(() => expect(names()).toEqual(["Alpha", "Beta"]));
    await user.keyboard(`${B}{Enter}`);
    await waitFor(() => expect(screen.getAllByLabelText("Qty")[1]).toHaveValue("2.000"));
    expect(price().value).toBe("4.00");
    expect(await sent(user)).toEqual([
      ["p-a", 4, 1],
      ["p-b", 7, 2],
    ]);
  });

  it("leaves the plain count box's count", async () => {
    const user = await open();
    await into(user, screen.getByLabelText("Qty"), `${B}{Enter}`);
    await waitFor(() => expect(names()).toEqual(["Alpha", "Beta"]));
    expect(await sent(user)).toEqual([
      ["p-a", 4, 1],
      ["p-b", 7, 1],
    ]);
  });

  it.each([
    ["unit", SODA_UNIT, 24 + 1],
    ["pack", SODA_PACK, 48],
  ])("adds by the %s barcode, scanned in the pack count box", async (_, code, qty) => {
    const user = await open(SODA_PACK, "Soda");
    await into(user, packs(), `${code}{Enter}`);
    await waitFor(() => {
      expect(packs()).toHaveValue(code === SODA_UNIT ? 1 : 2);
      expect(screen.getByTitle("Extra pieces")).toHaveValue(code === SODA_UNIT ? 1 : 0);
    });
    expect(await sent(user)).toEqual([["p-s", 60, qty]]);
  });

  it("takes the longest barcode the digits end in, after typed digits too", async () => {
    const user = await open();
    await into(user, price(), `50${B}{Enter}`); // ends in B and in the 8 digits inside it
    await waitFor(() => expect(names()).toEqual(["Alpha", "Beta"]));
  });

  it.each([
    ["an unknown code", "99999999{Enter}", 99999999],
    ["a short number", "1234567{Enter}", 1234567],
    ["a price with cents", "12.50{Enter}", 12.5],
    ["a barcode with Backspace in it", "012345{Backspace}5678905{Enter}", 12345678905],
  ])("keeps %s as the price", async (_, keys, value) => {
    const user = await open();
    await into(user, price(), keys);
    await waitFor(() => expect(price().value).toBe(value.toFixed(2)));
  });

  it.each([
    ["click", async (user: User) => user.click(price())],
    ["blur", async (user: User) => user.click(screen.getByText("Line items"))],
  ])("does not join digits across a %s", async (_, between) => {
    const user = await open();
    await into(user, price(), B.slice(0, 6));
    await between(user);
    await into(user, price(), `${B.slice(6)}{Enter}`);
    expect(names()).toEqual(["Alpha"]);
  });

  it("keeps the digits as the price when the lookup fails", async () => {
    const user = await open();
    mockAnswer = () => Promise.reject({ response: { status: 500 } });
    await into(user, price(), `${B}{Enter}`);
    await waitFor(() => expect(price().value).toBe("12345678905.00"));
    expect(names()).toEqual(["Alpha"]);
  });

  it("shows and sends the old price while the lookup runs", async () => {
    const user = await open();
    const release = held();
    await into(user, price(), `${B}{Enter}`);
    expect(price().value).toBe("4.00");
    expect(price()).toHaveFocus();
    expect(await sent(user)).toEqual([["p-a", 4, 1]]);
    await release(BETA);
    expect(names()).toEqual(["Alpha", "Beta"]);
  });

  it.each([
    ["an unknown code", undefined],
    ["a product", BETA],
  ])("never overwrites what is typed during the lookup: %s", async (_, product) => {
    const user = await open();
    const release = held();
    await into(user, price(), `${B}{Enter}`);
    await user.keyboard("9");
    await release(product);
    expect(price().value).toBe("9");
    expect(price()).toHaveFocus();
  });
});
