import * as React from "react";
import { normalizeScanCode } from "@routeflow/scanning";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

/** W-3205: a barcode scanned into a price is offered as one press. Without a press the page is as it was. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
/** The customer's prices are still loading. */
let mockLoading = false;
const mockViews = new Set<() => void>();
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: {
      data: [
        { id: "cust-1", businessName: "Acme Co" },
        { id: "cust-2", businessName: "Acme Two", pricingTier: 2 },
      ],
    },
  }),
  useCustomerPrices: () => {
    const [, redraw] = jest.requireActual("react").useReducer((n: number) => n + 1, 0);
    jest.requireActual("react").useEffect(() => {
      mockViews.add(redraw);
      return () => void mockViews.delete(redraw);
    }, []);
    return mockLoading ? { data: undefined, isLoading: true, isPending: true } : { data: [] };
  },
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
let mockRole: string | undefined;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockRole ? { id: "u1", role: mockRole, tenantSlug: "acme" } : null }),
}));
const mockSale = jest.fn();
let mockSaving = false;
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockSale, isPending: mockSaving }),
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

const A = "1000000000009";
const B = "012345678905";
const UPC = "614141000036";
const SODA = "2000000000024";
const ALPHA = { id: "p-a", name: "Alpha", pricePerUnit: "4.00", priceTier2: "3.00" };
const catalog: Record<string, Record<string, unknown>> = {
  [A]: ALPHA,
  [B]: { id: "p-b", name: "Beta", pricePerUnit: "7.00" },
  [UPC]: { id: "p-u", name: "Upc", pricePerUnit: "6.50" },
  [`6${UPC}`]: { id: "p-x", name: "Xtra", pricePerUnit: "9.00" },
  "45678905": { id: "p-g", name: "Gamma", pricePerUnit: "2.00" },
  // one code for its box and its piece: the line waits for the default unit
  [SODA]: {
    id: "p-s",
    name: "Soda",
    pricePerUnit: "60.00",
    unitsPerBox: 24,
    barcodes: ["BOX", "UNIT"].map((level) => ({ code: SODA, level })),
    scanMatch: { levels: ["BOX", "UNIT"] },
  },
};
/** Set by a test to answer the next barcode lookups itself. */
let mockAnswer: ((code: string) => Promise<unknown>) | undefined;
/** The server's lookup: any form of the code (leading zeros ignored), closest first. */
function mockLookup(code: string): Promise<unknown> {
  const stored = normalizeScanCode(code).find((c) => catalog[c]);
  return stored
    ? Promise.resolve({ data: { barcode: stored, ...catalog[stored] } })
    : Promise.reject({ response: { status: 404 } });
}
/** Selling units on, and still loading. */
let mockUnits = false;
const mockGet = jest.fn((url: string): Promise<unknown> => {
  if (url === "/billing/subscription" && mockUnits)
    return Promise.resolve({ data: { flags: ["flag.units_v1"] } });
  if (url === "/products/p-s/units") return new Promise(() => {});
  if (url === "/settings" && mockRole && !mockUnits)
    return Promise.resolve({ data: { invoiceLed: true } });
  if (!url.startsWith("/products/barcode/")) return Promise.resolve({ data: {} });
  return (mockAnswer ?? mockLookup)(url.split("/").pop()!);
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
const price = (row = 0) => screen.getAllByLabelText("Unit price")[row] as HTMLInputElement;
const redraw = () => act(async () => mockViews.forEach((view) => view()));
const nap = (ms = 30) => act(async () => void (await new Promise((done) => setTimeout(done, ms))));
const offers = () => screen.queryAllByRole("button", { name: /^Add .+, price / });
const words = () => offers().map((b) => b.textContent);
const add = (user: User, code: string) => user.type(bar(), `${code}{Enter}`);

async function pick(user: User, customer: string) {
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(customer));
}
async function open(customer = "Acme Co", basis = /^new invoice/i) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: basis }));
  await pick(user, customer);
  await add(user, A);
  await screen.findByDisplayValue("Alpha");
  return user;
}
/** Click into Alpha's price (its value is selected) and type; every answer has landed after it. */
async function scan(user: User, keys: string, box: HTMLElement = price()) {
  await user.click(box);
  await user.keyboard(keys);
  await nap();
}
/** What Issue invoice sends: name, price, count. */
async function sent(user: User) {
  await user.click(screen.getByRole("button", { name: /issue invoice/i }));
  await waitFor(() => expect(mockSale).toHaveBeenCalled());
  const { items } = mockSale.mock.calls[0][0] as { items: Array<Record<string, unknown>> };
  const name = (id: unknown) => Object.values(catalog).find((p) => p.id === id)?.name;
  return items.map((l) => `${name(l.productId)} ${l.unitPrice} x ${l.qty}`);
}
/** Barcode lookups the test answers itself: found, or failed. */
function held() {
  const waiting: Array<(fail?: boolean) => void> = [];
  mockAnswer = (code) =>
    new Promise((ok, no) =>
      waiting.push((fail) =>
        fail ? no({ response: { status: 500 } }) : void mockLookup(code).then(ok, no),
      ),
    );
  return async (fail?: boolean) => {
    mockAnswer = undefined;
    await act(async () => waiting.forEach((go) => go(fail)));
    await nap();
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  mockLoading = mockUnits = mockSaving = false;
  mockAnswer = undefined;
  mockRole = undefined;
  Element.prototype.scrollIntoView = jest.fn();
});

const NUMBER = "Alpha 12345678905 x 1";

describe("W-3205 one press puts a barcode scanned into a price right", () => {
  it.each([
    ["1", `${B}{Enter}`, "Add Beta, price back to $4.00", ["Alpha 4 x 1", "Beta 7 x 1"], "$11.00"],
    ["2", `5${B}{Enter}`, "Add Beta, price $5.00", ["Alpha 5 x 1", "Beta 7 x 1"], "$12.00"],
    ["3", `3.45${B}{Tab}`, "Add Beta, price $3.45", ["Alpha 3.45 x 1", "Beta 7 x 1"], "$10.45"],
    ["4", `5.4${B}{Enter}`, "Add Beta, price $5.40", ["Alpha 5.4 x 1", "Beta 7 x 1"], "$12.40"],
    ["7", `${A}{Enter}`, "Add Alpha, price back to $4.00", ["Alpha 4 x 2"], "$8.00"],
  ])("%s: %s", async (_, keys, button, lines, total) => {
    const user = await open();
    await scan(user, keys);
    expect(words()).toContain(button);
    expect(screen.getByText("A barcode was scanned into this price.")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: button }));
    await nap(60);
    expect(words()).toEqual([]);
    expect(bar()).toHaveFocus();
    expect(screen.getAllByText(total).length).toBeGreaterThan(0);
    expect(await sent(user)).toEqual(lines);
  });

  it.each([
    [
      "5: 0, then Beta",
      `0${B}`,
      ["Add Beta, price back to $4.00", "Add Beta, price $0.00"],
      ["Alpha 0 x 1", "Beta 7 x 1"],
    ],
    [
      "6: 6, then a code stored with and without it",
      `6${UPC}`,
      ["Add Xtra, price back to $4.00", "Add Upc, price $6.00"],
      ["Alpha 6 x 1", "Upc 6.5 x 1"],
    ],
  ])("both readings are named, %s", async (_, keys, both, second) => {
    const user = await open();
    await scan(user, `${keys}{Enter}`);
    expect(words()).toEqual(both);
    await user.click(offers()[1]);
    await nap(60);
    expect(await sent(user)).toEqual(second);
  });

  it("8: back to the customer's own price, which the next customer changes again", async () => {
    const user = await open("Acme Two");
    await scan(user, `${B}{Enter}`);
    expect(words()).toEqual(["Add Beta, price back to $3.00"]);
    await user.click(offers()[0]);
    expect(price().value).toBe("3.00");
    await user.click(screen.getByRole("button", { name: /remove customer/i }));
    await pick(user, "Acme Co");
    expect(await sent(user)).toEqual(["Alpha 4 x 1", "Beta 7 x 1"]);
  });

  it("a scan that starts on the button goes to the scan field", async () => {
    const user = await open();
    await scan(user, `${B}{Enter}`);
    act(() => offers()[0].focus());
    fireEvent.keyDown(offers()[0], { key: "6" });
    expect(bar()).toHaveFocus();
    expect(await sent(user)).toEqual([NUMBER]);
  });
});

describe("W-3205 without a press the sale is as before", () => {
  const back = ["Add Beta, price back to $4.00"];
  it.each([
    ["1", `${B}{Enter}`, NUMBER, back],
    ["3", `3.45${B}{Tab}`, "Alpha 3.45 x 1", ["Add Beta, price $3.45"]],
    ["9", `${B}{Enter}12{Enter}`, NUMBER, back],
    ["10", `${B}{Enter}12.50{Tab}`, NUMBER, back],
    ["12", "5.9012345678905{Enter}", "Alpha 5.9 x 1", ["Add Beta, price $5.90"]],
    ["13", "5.45678905{Enter}", "Alpha 5.45 x 1", []],
    ["14", `5{Backspace}${B}{Enter}`, NUMBER, []],
  ])("%s: %s", async (_, keys, line, buttons) => {
    const user = await open();
    await scan(user, keys);
    const shown = words();
    expect(await sent(user)).toEqual([line]);
    expect(shown).toEqual(buttons);
  });

  it.each(["AB-12", "678905"])("11: %s before the answer", async (keys) => {
    const user = await open();
    const release = held();
    await scan(user, `${B}{Enter}`);
    await user.keyboard(`${keys}{Enter}`);
    await release();
    expect(await sent(user)).toEqual([NUMBER]);
  });

  it("15: a scan in the count box", async () => {
    const user = await open();
    await scan(user, `${B}{Enter}`, screen.getByLabelText("Qty"));
    expect(words()).toEqual([]);
    expect(await sent(user)).toEqual(["Alpha 4 x 12345678905"]);
  });

  it("the cursor is nowhere after Enter, also when the offer comes", async () => {
    const user = await open();
    const release = held();
    await scan(user, `${B}{Enter}`);
    expect(document.body).toHaveFocus();
    await release();
    expect(document.body).toHaveFocus();
    expect(price().value).toBe("12345678905.00");
  });
});

describe("W-3205 the offer goes when the page has moved on", () => {
  async function offered() {
    const user = await open();
    await scan(user, `${B}{Enter}`);
    expect(offers()).toHaveLength(1);
    return user;
  }

  it("the price typed again, before and after the answer", async () => {
    const user = await open();
    const release = held();
    await scan(user, `${B}{Enter}`);
    await scan(user, "9{Enter}");
    await release();
    expect(offers()).toHaveLength(0);
    await scan(user, `${B}{Enter}`);
    expect(words()).toEqual(["Add Beta, price back to $9.00"]);
    await scan(user, "9");
    expect(offers()).toHaveLength(0);
  });

  it("the line removed", async () => {
    const user = await offered();
    await add(user, UPC);
    await screen.findByDisplayValue("Upc");
    expect(offers()).toHaveLength(1);
    await user.click(screen.getAllByTitle("Remove item")[0]);
    expect(offers()).toHaveLength(0);
  });

  it("the customer switched while the answer is out", async () => {
    const user = await open();
    const release = held();
    await scan(user, `${B}{Enter}`);
    await user.click(screen.getByRole("button", { name: /remove customer/i }));
    await pick(user, "Acme Two");
    await release();
    expect(offers()).toHaveLength(0);
  });

  it("the sale saving, then locked behind an unknown outcome", async () => {
    const user = await offered();
    mockSaving = true;
    await redraw();
    expect(offers()).toHaveLength(0);
    mockSaving = false;
    await redraw();
    expect(offers()).toHaveLength(1);
    await sent(user);
    await act(async () =>
      mockSale.mock.calls[0][1].onError({ response: { status: 500, data: {} } }),
    );
    expect(offers()).toHaveLength(0);
  });

  it("the customer's prices loading", async () => {
    await offered();
    mockLoading = true;
    await redraw();
    expect(offers()).toHaveLength(0);
  });

  it("a unit loading", async () => {
    mockUnits = true;
    mockRole = "OPERATOR";
    const user = await offered();
    await add(user, SODA);
    await screen.findByDisplayValue("Soda");
    expect(offers()).toHaveLength(0);
  });

  it("the lookup failed", async () => {
    const user = await open();
    const release = held();
    await scan(user, `${B}{Enter}`);
    await release(true);
    expect(offers()).toHaveLength(0);
    expect(await sent(user)).toEqual([NUMBER]);
  });

  it("a fee or correction", async () => {
    const user = await open("Acme Co", /^fee or correction \(no products\)$/i);
    await scan(user, `${B}{Enter}`);
    expect(offers()).toHaveLength(0);
  });
});
