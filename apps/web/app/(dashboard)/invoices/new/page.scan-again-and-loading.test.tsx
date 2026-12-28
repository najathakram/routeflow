import * as React from "react";
import { normalizeScanCode } from "@routeflow/scanning";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

/** W-3272: a scan of the line's own product adds one more. W-3308: nothing is dropped while the prices load. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
let mockLoading: boolean | "failed" = false;
let mockOverrides: Record<string, unknown[]> = {};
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
  useCustomerPrices: (id?: string) => {
    const [, redraw] = jest.requireActual("react").useReducer((n: number) => n + 1, 0);
    jest.requireActual("react").useEffect(() => {
      mockViews.add(redraw);
      return () => void mockViews.delete(redraw);
    }, []);
    if (mockLoading === "failed") return { data: undefined, isError: true, error: {} };
    return mockLoading
      ? { data: undefined, isLoading: true, isPending: true }
      : { data: mockOverrides[id ?? ""] ?? [] };
  },
}));
let mockRows: unknown[] = [];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockRows } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
let mockV2 = false;
jest.mock("@/lib/api/units-v2", () => ({
  usePricesV2Enabled: () => mockV2,
  usePricesV2Pending: () => false,
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => true,
}));
let mockRole: string | undefined;
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: mockRole ? { id: "u1", role: mockRole, tenantSlug: "acme" } : null }),
}));
const mockCreate = jest.fn();
const mockSale = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: mockCreate, isPending: false }),
  useUpdateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
/** The real scanner button (a wedge types into the field); its onScan is kept for the camera. */
const mockCameras = new Map<unknown, (code: string) => void>();
jest.mock("@/components/BarcodeScannerButton", () => {
  const real = jest.requireActual("@/components/BarcodeScannerButton");
  return {
    ...real,
    BarcodeScannerButton: (props: any) => {
      mockCameras.set(props.inputRef, props.onScan);
      return jest.requireActual("react").createElement(real.BarcodeScannerButton, props);
    },
  };
});
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

const ALPHA = { id: "p-a", name: "Alpha", pricePerUnit: "4.00", priceTier2: "3.00" };
const BETA = { id: "p-b", name: "Beta", pricePerUnit: "7.00", priceTier2: "6.00" };
const SODA = {
  id: "p-s",
  name: "Soda",
  pricePerUnit: "60.00",
  priceTier2: "48.00",
  unitsPerBox: 24,
};
const A = "1000000000009";
const B = "012345678905";
const SODA_PACK = "2000000000024";
const SODA_UNIT = "2000000000017";
const SODA_SHARED = "2000000000031";
const codes = [
  { code: SODA_SHARED, level: "BOX" },
  { code: SODA_SHARED, level: "UNIT" },
];
const catalog: Record<string, Record<string, unknown>> = {
  [A]: ALPHA,
  [B]: BETA,
  [SODA_PACK]: { ...SODA, scanMatch: { levels: ["BOX"] } },
  [SODA_UNIT]: { ...SODA, scanMatch: { levels: ["UNIT"] } },
  [SODA_SHARED]: { ...SODA, barcodes: codes, scanMatch: { levels: ["BOX", "UNIT"] } },
};
let mockAnswer: ((code: string) => Promise<unknown>) | undefined;
function mockLookup(code: string): Promise<unknown> {
  const stored = normalizeScanCode(code).find((c) => catalog[c]);
  return stored
    ? Promise.resolve({ data: { barcode: stored, ...catalog[stored] } })
    : Promise.reject({ response: { status: 404 } });
}
let mockUnits: unknown[] | undefined;
let mockMemory: Record<string, unknown> = {};
let mockLayer: Promise<unknown> | undefined;
const mockGet = jest.fn((url: string): Promise<unknown> => {
  if (url === "/billing/subscription" && mockUnits)
    return Promise.resolve({ data: { flags: ["flag.units_v1"] } });
  if (url === "/products/p-s/units" && mockUnits) return Promise.resolve({ data: mockUnits });
  if (url === "/orders/price-history") return Promise.resolve({ data: mockMemory });
  if (url.endsWith("/price-layer") && mockLayer) return mockLayer;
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
const field = (row = 0) =>
  screen.getAllByPlaceholderText("Description / product…")[row] as HTMLInputElement;
const packs = () => screen.getByTitle("Extra pieces").parentElement!.querySelector("input")!;
const price = (row = 0) => screen.getAllByLabelText("Unit price")[row] as HTMLInputElement;
const names = () =>
  screen
    .getAllByPlaceholderText("Description / product…")
    .map((el) => (el as HTMLInputElement).value)
    .filter(Boolean);
/** A wedge scanner: it types the code and Enter into the focused field. */
const wedge = (user: User, code: string, el: HTMLElement) => user.type(el, `${code}{Enter}`);
const camera = (code: string, el: HTMLInputElement) =>
  act(async () => {
    for (const [ref, onScan] of mockCameras)
      if ((ref as React.RefObject<HTMLInputElement>)?.current === el) await onScan(code);
  });
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 200))));

const FEE = /^fee or correction \(no products\)$/i;
const SALE = /^new invoice/i;
async function pick(user: User, name: string) {
  const remove = screen.queryByRole("button", { name: /remove customer/i });
  if (remove) await user.click(remove);
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(name));
}
async function form(basis = FEE, customer = "Acme Co") {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: basis }));
  await pick(user, customer);
  return user;
}
async function open(code = A, name = "Alpha", basis = FEE, customer = "Acme Co") {
  const user = await form(basis, customer);
  await wedge(user, code, bar());
  await screen.findByDisplayValue(name);
  return user;
}
async function type(user: User, el: HTMLElement, value: string) {
  await user.clear(el);
  await user.type(el, value);
  await user.tab();
}
type Sent = Array<Record<string, unknown>>;
const short = (items: Sent) =>
  items.map(({ productId, unitPrice, qty }) => [productId, unitPrice, qty]);
async function draft(user: User): Promise<Sent> {
  await user.click(screen.getByRole("button", { name: /save as draft/i }));
  await waitFor(() => expect(mockCreate).toHaveBeenCalled());
  return (mockCreate.mock.calls[0][0] as { items: Sent }).items;
}
const sent = async (user: User) => short(await draft(user));
async function sale(user: User): Promise<Sent> {
  await user.click(screen.getByRole("button", { name: /issue invoice/i }));
  await waitFor(() => expect(mockSale).toHaveBeenCalled());
  return (mockSale.mock.calls[0][0] as { items: Sent }).items;
}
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
const loading = (on: boolean | "failed") =>
  act(async () => {
    mockLoading = on;
    mockViews.forEach((redraw) => redraw());
  });
const unit = (over: Record<string, unknown> = {}) => ({
  id: "u-c",
  productId: "p-s",
  label: "Case",
  factorToBase: 12,
  price: null,
  priceTier2: null,
  priceTier3: null,
  priceTier4: null,
  priceTier5: null,
  isDefaultSelling: true,
  sortOrder: 0,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  mockLoading = false;
  mockOverrides = {};
  mockRows = [];
  mockV2 = false;
  mockRole = undefined;
  mockUnits = undefined;
  mockAnswer = undefined;
  mockMemory = {};
  mockLayer = undefined;
  mockCameras.clear();
  Element.prototype.scrollIntoView = jest.fn();
});

describe("W-3272: a scan of the line's own product adds one more", () => {
  it.each(["wedge", "camera"])("a boxed product at 3 cases is 4 (%s)", async (how) => {
    const user = await open(SODA_PACK, "Soda");
    await type(user, packs(), "3");
    if (how === "wedge") await wedge(user, SODA_PACK, field());
    else await camera(SODA_PACK, field());
    await waitFor(() => expect(packs()).toHaveValue(4));
    expect(await sent(user)).toEqual([["p-s", 60, 96]]);
  });

  it.each(["wedge", "camera"])("a plain product at 3 is 4 (%s)", async (how) => {
    const user = await open();
    await type(user, screen.getByLabelText("Qty"), "3");
    if (how === "wedge") await wedge(user, A, field());
    else await camera(A, field());
    await settle();
    expect(await sent(user)).toEqual([["p-a", 4, 4]]);
  });

  it("a piece code is one more piece, the cases stay", async () => {
    const user = await open(SODA_PACK, "Soda");
    await type(user, packs(), "3");
    await wedge(user, SODA_UNIT, field());
    await settle();
    expect(await sent(user)).toEqual([["p-s", 60, 73]]);
  });

  it("a typed price, discount and tax tick stay", async () => {
    const user = await open();
    await type(user, price(), "5");
    await type(user, screen.getByLabelText("Line discount"), "1");
    const tax = screen.queryByRole("checkbox", { name: /tax/i });
    if (tax) await user.click(tax);
    await wedge(user, A, field());
    await settle();
    const items = await draft(user);
    expect(short(items)).toEqual([["p-a", 5, 2]]);
    expect(Number(items[0].discount)).toBe(1);
  });

  it("another product scanned starts the line fresh, as before", async () => {
    const user = await open();
    await type(user, price(), "5");
    await wedge(user, B, field());
    await screen.findByDisplayValue("Beta");
    expect(await sent(user)).toEqual([["p-b", 7, 1]]);
  });

  it("an empty line takes the scan, as before", async () => {
    const user = await form();
    await wedge(user, A, field());
    await screen.findByDisplayValue("Alpha");
    expect(await sent(user)).toEqual([["p-a", 4, 1]]);
  });

  it("a pick by hand from the list starts over, as before", async () => {
    const user = await open();
    await type(user, price(), "5");
    mockRows = [ALPHA];
    await user.clear(field());
    await user.type(field(), "Al");
    await user.click(await screen.findByText("Alpha", { selector: "[data-testid=picker-name]" }));
    expect(await sent(user)).toEqual([["p-a", 4, 1]]);
  });

  it("a scan after the field was left empty and returned to starts fresh", async () => {
    const user = await open();
    await type(user, price(), "5");
    await user.clear(field());
    await user.click(screen.getByPlaceholderText(/notes/i));
    await wedge(user, A, field());
    await settle();
    expect(await sent(user)).toEqual([["p-a", 4, 1]]);
  });

  it("three quick scans are three more", async () => {
    const user = await open();
    await user.click(field());
    await user.keyboard(`${A}{Enter}${A}{Enter}${A}{Enter}`);
    await settle();
    expect(await sent(user)).toEqual([["p-a", 4, 4]]);
  });

  it("two scans whose lookups answer late are two more", async () => {
    const user = await open();
    const waiting: Array<() => void> = [];
    mockAnswer = () => new Promise((ok) => waiting.push(() => ok({ data: ALPHA })));
    await user.click(field());
    await user.keyboard(`${A}{Enter}${A}{Enter}`);
    mockAnswer = undefined;
    await act(async () => waiting.forEach((go) => go()));
    await settle();
    expect(await sent(user)).toEqual([["p-a", 4, 3]]);
  });

  it("units on: a Case line takes one more Case, the unit stays", async () => {
    mockRole = "OPERATOR";
    mockUnits = [unit({ price: "33.00" })];
    const user = await open(SODA_SHARED, "Soda");
    await settle();
    await wedge(user, SODA_SHARED, field());
    await settle();
    const items = await draft(user);
    expect(short(items)).toEqual([["p-s", 33, 2]]);
    expect(items[0].unitLabel).toBe("Case");
  });

  it("units on: a piece code on a Case line is a piece line, the Case stays", async () => {
    mockRole = "OPERATOR";
    mockUnits = [unit({ price: "33.00" })];
    const user = await open(SODA_SHARED, "Soda");
    await settle();
    await wedge(user, SODA_UNIT, field());
    await settle();
    expect(await sent(user)).toEqual([
      ["p-s", 33, 1],
      ["p-s", 60, 1],
    ]);
  });
});

/** Acme Co's form with the prices about to be read for `customer`. */
async function whileLoading(basis = FEE, customer = "Acme Two") {
  const user = await form(basis, "Acme Co");
  await loading(true);
  await pick(user, customer);
  return user;
}

describe("W-3308: scans and picks while the prices load", () => {
  it.each(["draft", "sale"])("a scan in the scan field is there once (%s)", async (kind) => {
    const user = await whileLoading(kind === "sale" ? SALE : FEE);
    await wedge(user, A, bar());
    await settle();
    expect(names()).toEqual(["Alpha"]);
    await loading(false);
    expect(short(await (kind === "sale" ? sale : draft)(user))).toEqual([["p-a", 3, 1]]);
  });

  it("a pick from the scan field's list", async () => {
    const user = await whileLoading();
    mockRows = [ALPHA];
    await user.type(bar(), "Al");
    await user.click(await screen.findByText("Alpha", { selector: "[data-testid=picker-name]" }));
    await loading(false);
    expect(await sent(user)).toEqual([["p-a", 3, 1]]);
  });

  it("a pick in a line's field", async () => {
    const user = await whileLoading();
    mockRows = [ALPHA];
    await user.type(field(), "Al");
    await user.click(await screen.findByText("Alpha", { selector: "[data-testid=picker-name]" }));
    await loading(false);
    expect(await sent(user)).toEqual([["p-a", 3, 1]]);
  });

  it.each(["wedge", "camera"])("a %s scan in a line's field", async (how) => {
    const user = await whileLoading();
    if (how === "wedge") await wedge(user, A, field());
    else await camera(A, field());
    await settle();
    await loading(false);
    expect(await sent(user)).toEqual([["p-a", 3, 1]]);
  });

  it("a price typed while loading stays", async () => {
    const user = await whileLoading();
    await wedge(user, A, bar());
    await screen.findByDisplayValue("Alpha");
    await type(user, price(), "5");
    await loading(false);
    expect(await sent(user)).toEqual([["p-a", 5, 1]]);
  });

  it("switched twice: the last customer's price", async () => {
    const user = await whileLoading();
    await wedge(user, A, bar());
    await screen.findByDisplayValue("Alpha");
    await pick(user, "Acme Co");
    await loading(false);
    expect(await sent(user)).toEqual([["p-a", 4, 1]]);
  });

  it("the same product scanned twice is one line of 2", async () => {
    const user = await whileLoading();
    await wedge(user, A, bar());
    await screen.findByDisplayValue("Alpha");
    await wedge(user, A, bar());
    await settle();
    await loading(false);
    expect(await sent(user)).toEqual([["p-a", 3, 2]]);
  });

  it.each(["the scan field", "a line's field"])(
    "answered after the new prices are in, %s: the new price",
    async (where) => {
      const user = await form(FEE, "Acme Co");
      const release = held();
      await wedge(user, B, where === "the scan field" ? bar() : field());
      await pick(user, "Acme Two");
      await release(BETA);
      await settle();
      expect(await sent(user)).toEqual([["p-b", 6, 1]]);
    },
  );

  it("a line's own product, answered after a customer switch: one more, at the new price", async () => {
    const user = await open();
    const release = held();
    await wedge(user, A, field());
    await pick(user, "Acme Two");
    await release(ALPHA);
    await settle();
    expect(await sent(user)).toEqual([["p-a", 3, 2]]);
  });

  it("the prices cannot be read after the product landed: Save held until a price is typed", async () => {
    const user = await whileLoading();
    await wedge(user, A, bar());
    await screen.findByDisplayValue("Alpha");
    await loading("failed");
    expect(screen.getByRole("button", { name: /save as draft/i })).toBeDisabled();
    await type(user, price(), "5");
    expect(await sent(user)).toEqual([["p-a", 5, 1]]);
  });

  it("the customer's last price still starts a line added while loading", async () => {
    mockMemory = {
      "p-a": {
        lastPrice: 2.5,
        stickyPrice: null,
        listPriceAtTime: 4,
        lastDay: "2026-09-26",
        lastUnitsPerBox: null,
      },
    };
    const user = await whileLoading(FEE, "Acme Two");
    await settle();
    await wedge(user, A, bar());
    await screen.findByDisplayValue("Alpha");
    await loading(false);
    await settle();
    // the same as a scan made once the prices were in
    const late = await sent(user);
    mockCreate.mockClear();
    await user.click(screen.getByRole("button", { name: /remove item/i }));
    await wedge(user, A, bar());
    await screen.findByDisplayValue("Alpha");
    expect(late).toEqual(await sent(user));
  });

  it("an override's tier applies to a line added while loading", async () => {
    mockOverrides = { "cust-2": [{ productId: "p-b", pricingTier: 1, product: BETA }] };
    const user = await whileLoading();
    await wedge(user, B, bar());
    await screen.findByDisplayValue("Beta");
    await loading(false);
    expect(await sent(user)).toEqual([["p-b", 7, 1]]);
  });

  it.each([
    ["a Case default", [unit()], "p-s", 30, 1],
    ["no default", [unit({ isDefaultSelling: false })], "p-s", 60, 24],
  ])("units on, %s: the override's tier, not the customer's", async (_, units, id, at, qty) => {
    mockRole = "OPERATOR";
    mockUnits = units;
    mockOverrides = { "cust-2": [{ productId: "p-s", pricingTier: 1, product: SODA }] };
    const user = await whileLoading();
    await wedge(user, SODA_SHARED, bar());
    await screen.findByDisplayValue("Soda");
    await settle();
    await loading(false);
    await settle();
    expect(await sent(user)).toEqual([[id, at, qty]]);
  });

  it("the price layer pending: the product is there, at the layer price once read", async () => {
    mockV2 = true;
    let answer!: (v: unknown) => void;
    mockLayer = new Promise((ok) => (answer = ok));
    const user = await form(FEE, "Acme Co");
    await wedge(user, A, bar());
    await settle();
    expect(names()).toEqual(["Alpha"]);
    const row = { ref: "pack", label: null, price: 2, listPrice: 4, source: "customer" };
    await act(async () =>
      answer({ data: { customerId: "cust-1", complete: true, products: { "p-a": [row] } } }),
    );
    await settle();
    expect(await sent(user)).toEqual([["p-a", 2, 1]]);
  });

  it("the prices cannot be read: a scan is refused (W-745)", async () => {
    const user = await form();
    await loading("failed");
    await wedge(user, A, bar());
    await wedge(user, A, field());
    await settle();
    expect(names()).not.toContain("Alpha");
  });
});
