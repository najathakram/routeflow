import * as React from "react";
import { normalizeScanCode } from "@routeflow/scanning";
import userEvent from "@testing-library/user-event";
import { act, cleanup, renderWithProviders, screen, waitFor } from "@/test-utils/render";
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
/** The "New product" window: close it, or create, with the answer held until the test gives it. */
let mockMade: Promise<unknown> = Promise.resolve({});
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: ({ isOpen, onClose, onCreated }: any) => {
    const { createElement: el, Fragment } = jest.requireActual("react");
    const button = (label: string, onClick: () => void) =>
      el("button", { type: "button", onClick }, label);
    // as the real window: the answer calls back what was there when Create was pressed
    const create = () =>
      void mockMade.then((made) => {
        onCreated(made);
        onClose();
      });
    return isOpen
      ? el(
          Fragment,
          null,
          button("close new product", onClose),
          button("create new product", create),
        )
      : null;
  },
}));

const CUSTOMERS = [
  { id: "cust-1", businessName: "Acme Co" },
  { id: "cust-2", businessName: "Acme Two", pricingTier: 2 },
];
const SODA_AT_50 = {
  "p-s": {
    lastPrice: 50,
    stickyPrice: null,
    listPriceAtTime: 60,
    lastDay: "2026-09-26",
    lastUnitsPerBox: 24,
  },
};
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
let mockBetaUnits: unknown[] = [];
let mockMemory: Record<string, unknown> = {};
let mockLayer: Promise<unknown> | undefined;
const mockGet = jest.fn((url: string): Promise<unknown> => {
  if (url === "/billing/subscription" && mockUnits)
    return Promise.resolve({ data: { flags: ["flag.units_v1"] } });
  if (url === "/products/p-s/units" && mockUnits)
    return Promise.resolve(mockUnits).then((data) => ({ data })); // a promise holds the read
  if (url.endsWith("/units")) return Promise.resolve({ data: mockBetaUnits });
  if (url === "/orders/price-history") return Promise.resolve({ data: mockMemory });
  if (url.endsWith("/price-layer") && mockLayer) return mockLayer;
  // the reads a restore makes to price a kept draft again
  const product = [ALPHA, BETA, SODA].find((p) => url === `/products/${p.id}`);
  if (product) return Promise.resolve({ data: product });
  const [, who, prices] = /^\/customers\/(cust-[12])(\/prices)?$/.exec(url) ?? [];
  if (who && prices) return Promise.resolve({ data: mockOverrides[who] ?? [] });
  if (who) return Promise.resolve({ data: CUSTOMERS.find((c) => c.id === who) });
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
/**
 * A wedge scanner: it types the code and Enter into the focused field. A browser stamps a key when it is pressed, jsdom
 * when it is handled: on a busy machine a scan would read as typing. So the keys carry a scanner's pace of their own.
 */
async function wedge(user: User, code: string, el: HTMLElement) {
  let at = new Event("now").timeStamp;
  const stamp = jest.spyOn(Event.prototype, "timeStamp", "get").mockImplementation(() => at);
  const key = () => void (at += 5);
  window.addEventListener("keyup", key, true);
  await user.type(el, `${code}{Enter}`);
  window.removeEventListener("keyup", key, true);
  stamp.mockRestore();
}
const camera = (code: string, el: HTMLInputElement) =>
  act(async () => {
    for (const [ref, onScan] of mockCameras)
      if ((ref as React.RefObject<HTMLInputElement>)?.current === el) await onScan(code);
  });
const settle = (ms = 200) =>
  act(async () => void (await new Promise((done) => setTimeout(done, ms))));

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
  mockBetaUnits = [];
  mockAnswer = undefined;
  mockMemory = {};
  mockLayer = undefined;
  mockCameras.clear();
  mockMade = Promise.resolve({});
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
    await user.click((await screen.findAllByRole("option", { name: /Alpha/ }))[0]);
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
    // list is 60.00. A loose product (Alpha) is never started at the last price on this page, before this change too
    mockMemory = SODA_AT_50;
    const user = await whileLoading(FEE, "Acme Co");
    await settle();
    await wedge(user, SODA_PACK, bar());
    await screen.findByDisplayValue("Soda");
    expect(price().value).toBe("60.00");
    await loading(false);
    await settle();
    expect(price().value).toBe("50.00");
    expect(await sent(user)).toEqual([["p-s", 50, 24]]);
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

/** Alpha on a line at a typed 5.00, 3 of them. */
async function typedLine(basis = FEE) {
  const user = await open(A, "Alpha", basis);
  await type(user, price(), "5");
  await type(user, screen.getByLabelText("Qty"), "3");
  return user;
}
/** Presses Save when it can be pressed; every line that went out. */
async function saved(user: User) {
  await settle();
  const save = screen.getByRole("button", { name: /save as draft/i });
  if (!(save as HTMLButtonElement).disabled) await user.click(save);
  await settle();
  return mockCreate.mock.calls.flatMap(([dto]) => short((dto as { items: Sent }).items));
}
const items = () => (mockCreate.mock.calls[0]?.[0] as { items: Sent } | undefined)?.items ?? [];
const closeNewProduct = async (user: User) =>
  user.click(await screen.findByRole("button", { name: "close new product" }));
/** Leaves the page once the draft is written, comes back with the prices in and restores it. */
async function leaveAndRestore(user: User) {
  await act(async () => void (await new Promise((done) => setTimeout(done, 1500))));
  cleanup();
  mockLoading = false;
  renderWithProviders(<NewInvoicePage />);
  const restore = await screen
    .findByRole("button", { name: /^restore$/i }, { timeout: 3000 })
    .catch(() => null);
  if (restore) await user.click(restore);
  await settle();
  return !!restore;
}
async function removeFirstLine(user: User) {
  await user.click(screen.getByRole("button", { name: /add line item/i }));
  await user.click(screen.getAllByRole("button", { name: /remove item/i })[0]);
  expect(names()).toEqual([]);
}
const UNKNOWN = "4000000000006";

describe("what a line remembers after typing, and late or failed answers", () => {
  it("letters, then price 9.00, then own code by camera: 3 x 4.00", async () => {
    const user = await typedLine();
    await user.type(field(), "x");
    await type(user, price(), "9");
    await camera(A, field());
    expect(await saved(user)).toEqual([["p-a", 4, 3]]);
  });

  it("letters, then a discount of 1.00, then own code by camera: 3 x 4.00", async () => {
    const user = await typedLine();
    await user.type(field(), "x");
    await type(user, screen.getByLabelText("Line discount"), "1");
    await camera(A, field());
    expect(await saved(user)).toEqual([["p-a", 4, 3]]);
    expect(Number(items()[0].discount)).toBe(1);
  });

  it.each([
    ["typed 5.00", true, 5],
    ["no typed price", false, 3],
  ])("own code answered after a customer switch, %s: 2 lines' worth", async (_, typed, at) => {
    const user = await open();
    if (typed) await type(user, price(), "5");
    const release = held();
    await wedge(user, A, field());
    await pick(user, "Acme Two");
    await release(ALPHA);
    expect(await saved(user)).toEqual([["p-a", at, 2]]);
  });

  it.each(["wedge", "camera"])("field emptied, then own code (%s): 3 x 4.00", async (how) => {
    const user = await typedLine();
    await user.clear(field());
    if (how === "wedge") await wedge(user, A, field());
    else await camera(A, field());
    expect(await saved(user)).toEqual([["p-a", 4, 3]]);
  });

  // only an emptied field drops what the line was
  it.each(["wedge", "camera"])(
    "letters typed over the name, then own code (%s): 4 x 5.00",
    async (how) => {
      const user = await typedLine();
      await user.type(field(), "xy");
      await settle(1100); // past SCAN_STALL_MAX_MS: sooner, a wedge reads as the tail of the typing (SA-1159)
      if (how === "wedge") await wedge(user, A, field());
      else await camera(A, field());
      expect(await saved(user)).toEqual([["p-a", 5, 4]]);
    },
  );

  it("a letter typed and deleted: 3 x 5.00", async () => {
    const user = await typedLine();
    await user.type(field(), "x{Backspace}");
    await user.tab();
    expect(await saved(user)).toEqual([["p-a", 5, 3]]);
  });

  it("the old name typed again over the field: 3 x 5.00", async () => {
    const user = await typedLine();
    await user.type(field(), "Alpha", { initialSelectionStart: 0, initialSelectionEnd: 5 });
    await user.tab();
    expect(await saved(user)).toEqual([["p-a", 5, 3]]);
  });

  it.each(["an unknown code", "a failed lookup"])(
    "%s, window closed: 3 x 5.00 and the name back",
    async (what) => {
      const user = await typedLine();
      if (what === "a failed lookup")
        mockAnswer = () => Promise.reject({ response: { status: 500 } });
      await wedge(user, what === "a failed lookup" ? A : UNKNOWN, field());
      await closeNewProduct(user);
      expect(field()).toHaveValue("Alpha");
      expect(await saved(user)).toEqual([["p-a", 5, 3]]);
    },
  );

  it("an unknown code, window closed, New invoice: Issue sells 3 at 5.00", async () => {
    const user = await typedLine(SALE);
    await wedge(user, UNKNOWN, field());
    await closeNewProduct(user);
    await settle();
    await user.click(screen.getByRole("button", { name: /issue invoice/i }));
    await settle();
    expect(mockSale.mock.calls.flatMap(([d]) => short((d as { items: Sent }).items))).toEqual([
      ["p-a", 5, 3],
    ]);
  });

  it("an unknown code on 3 boxes at 60.00, window closed: 180.00", async () => {
    const user = await open(SODA_PACK, "Soda");
    await type(user, packs(), "3");
    await wedge(user, UNKNOWN, field());
    await closeNewProduct(user);
    expect(await saved(user)).toEqual([["p-s", 60, 72]]);
  });

  it("an unknown code on 2 Cases at 33.00, window closed: 66.00", async () => {
    mockRole = "OPERATOR";
    mockUnits = [unit({ price: "33.00" })];
    const user = await open(SODA_SHARED, "Soda");
    await settle();
    await wedge(user, SODA_SHARED, bar());
    await settle();
    await wedge(user, UNKNOWN, field());
    await closeNewProduct(user);
    expect(await saved(user)).toEqual([["p-s", 33, 2]]);
    expect(items()[0].unitLabel).toBe("Case");
  });

  it("prices cannot be read, own code: 4 x 5.00", async () => {
    const user = await typedLine();
    await loading("failed");
    await wedge(user, A, field());
    expect(await saved(user)).toEqual([["p-a", 5, 4]]);
  });

  it("free text at 25.00 takes one more letter and keeps 25.00", async () => {
    const user = await form();
    await user.type(field(), "Delivery fee");
    await type(user, price(), "25");
    await user.type(field(), "s");
    await user.tab();
    expect(field()).toHaveValue("Delivery fees");
    expect(await saved(user)).toEqual([[undefined, 25, 1]]);
  });

  it("scanned while loading, left, restored: not there", async () => {
    mockRole = "OPERATOR";
    mockOverrides = { "cust-2": [{ productId: "p-a", pricingTier: 1, product: ALPHA }] };
    const user = await whileLoading();
    await wedge(user, A, bar());
    await screen.findByDisplayValue("Alpha");
    await leaveAndRestore(user);
    expect(names()).toEqual([]);
  });

  it("units on, a Case scanned while loading, left, restored: not there", async () => {
    mockRole = "OPERATOR";
    mockUnits = [unit()];
    const user = await whileLoading();
    await wedge(user, SODA_SHARED, bar());
    await screen.findByDisplayValue("Soda");
    await leaveAndRestore(user);
    expect(names()).toEqual([]);
  });

  it('Beta picked over "Be" while loading, left, restored: the row is still "Be"', async () => {
    mockRole = "OPERATOR";
    mockRows = [BETA];
    const user = await whileLoading();
    await user.type(field(), "Be");
    await user.click(await screen.findByText("Beta", { selector: "[data-testid=picker-name]" }));
    expect(await leaveAndRestore(user)).toBe(true);
    expect(names()).toEqual(["Be"]);
    expect((await saved(user)).filter(([id]) => id)).toEqual([]);
  });

  it("units on, own code sent, line removed before the answer: nothing", async () => {
    mockRole = "OPERATOR";
    mockUnits = [unit({ price: "33.00" })];
    const user = await open(SODA_SHARED, "Soda");
    await settle();
    const release = held();
    await wedge(user, SODA_SHARED, field());
    await removeFirstLine(user);
    await release(catalog[SODA_SHARED]);
    await settle();
    expect(names()).toEqual([]);
  });

  // `was` is priced with the line's own "waited" flag, else 60.00
  it("last price: typed in the waiting line, prices in, letter deleted: 24 at 50.00", async () => {
    mockMemory = SODA_AT_50;
    const user = await whileLoading(FEE, "Acme Co");
    await settle();
    await wedge(user, SODA_PACK, bar());
    await screen.findByDisplayValue("Soda");
    await user.type(field(), "x");
    await loading(false);
    await settle();
    await user.type(field(), "{Backspace}");
    await user.tab();
    expect(await saved(user)).toEqual([["p-s", 50, 24]]);
  });
});

describe("guards: unchanged behaviour", () => {
  it.each([FEE, SALE])(
    "a piece code open while the code shared by box and piece adds the box (%s)",
    async (basis) => {
      let units!: (answer: unknown[]) => void;
      mockUnits = new Promise((ok) => (units = ok)) as unknown as unknown[];
      mockRole = "OPERATOR";
      const user = await open(A, "Alpha", basis);
      const piece = held();
      await wedge(user, SODA_UNIT, bar());
      const box = held();
      await wedge(user, SODA_PACK, bar());
      await box(catalog[SODA_SHARED]);
      await piece({ ...catalog[SODA_UNIT], barcodes: codes });
      await act(async () => units([unit({ price: "33.00" })]));
      await settle();
      const press = basis === SALE ? sale : draft;
      expect(short(await press(user))).toEqual([
        ["p-a", 4, 1],
        ["p-s", 60, 25],
      ]);
    },
  );

  it("second own scan half in when the first answers: 3 x 4.00", async () => {
    const user = await open();
    const release = held();
    await user.click(field());
    await user.keyboard(`${A}{Enter}`);
    await user.keyboard(A.slice(0, 6));
    await release(ALPHA);
    await user.keyboard(`${A.slice(6)}{Enter}`);
    expect(await saved(user)).toEqual([["p-a", 4, 3]]);
  });

  it('"Beta" typed and not picked on New invoice stops the sale', async () => {
    const user = await open(A, "Alpha", SALE);
    await user.clear(field());
    await user.type(field(), "Beta");
    await user.tab();
    await settle();
    await user.click(screen.getByRole("button", { name: /issue invoice/i }));
    await settle();
    expect(mockSale).not.toHaveBeenCalled();
  });

  it.each([
    ["0.00", undefined, 0],
    ["with a price, 25.00", "25", 25],
  ])('"Delivery fee" over a product line: %s', async (_, value, at) => {
    const user = await typedLine();
    await user.clear(field());
    await user.type(field(), "Delivery fee");
    await user.tab();
    if (value) await type(user, price(), value);
    expect(await saved(user)).toEqual([[undefined, at, 3]]);
  });

  it.each([
    ["answers late", () => void held()],
    ["never answers", () => void (mockAnswer = () => new Promise(() => undefined))],
  ])("Save before the lookup %s: text, 3 x 0.00", async (_, arm) => {
    const user = await typedLine();
    arm();
    await wedge(user, A, field());
    expect(await saved(user)).toEqual([[undefined, 0, 3]]);
  });

  it("another product's code replaces the line: 3 x 7.00", async () => {
    const user = await typedLine();
    await wedge(user, B, field());
    await screen.findByDisplayValue("Beta");
    expect(await saved(user)).toEqual([["p-b", 7, 3]]);
  });

  it("a removed line stays removed when its lookup answers", async () => {
    const user = await open();
    const release = held();
    await wedge(user, A, field());
    await removeFirstLine(user);
    await release(ALPHA);
    await settle();
    expect(names()).toEqual([]);
  });

  it("a count typed while loading is kept in the draft: 7 x 3.00", async () => {
    mockRole = "OPERATOR";
    const user = await open();
    await loading(true);
    await pick(user, "Acme Two");
    await type(user, screen.getByLabelText("Qty"), "7");
    expect(await leaveAndRestore(user)).toBe(true);
    expect(await saved(user)).toEqual([["p-a", 3, 7]]);
  });
});

const GAMMA = { id: "p-g", name: "Gamma", pricePerUnit: "7.00" };
/** A Case line of Soda, 2 of them at a typed 33.00. */
async function twoCases() {
  mockRole = "OPERATOR";
  mockUnits = [unit({ price: "33.00" })];
  const user = await open(SODA_SHARED, "Soda");
  await settle();
  await type(user, price(), "33");
  await wedge(user, SODA_SHARED, bar()); // the second Case
  await settle();
  return user;
}
const create = async (user: User) =>
  user.click(await screen.findByRole("button", { name: "create new product" }));

describe("late answers, the new-product window, and a restored line", () => {
  it("2 Cases, prices cannot be read, own code: the refusal is said, the line stays", async () => {
    const user = await twoCases();
    await loading("failed");
    await settle();
    const said = () => screen.queryAllByText(/couldn.t load this customer.s prices/i).length;
    const before = said();
    await wedge(user, SODA_SHARED, field());
    await settle();
    expect(said()).toBeGreaterThan(before);
    await loading(false);
    await settle();
    expect(await saved(user)).toEqual([["p-s", 33, 2]]);
  });

  it("2 Cases, unknown code, product created, window closed before the answer: 2 x 7.00", async () => {
    const user = await twoCases();
    let answer!: (made: unknown) => void;
    mockMade = new Promise((ok) => (answer = ok));
    await wedge(user, UNKNOWN, field());
    await create(user);
    await closeNewProduct(user);
    await act(async () => answer(GAMMA));
    await settle();
    await draft(user);
    expect(items()).toEqual([expect.objectContaining({ productId: "p-g", unitPrice: 7, qty: 2 })]);
    expect(Object.keys(items()[0]).filter((k) => /^(unit|pack|piece|sellBy)/i.test(k))).toEqual([
      "unitPrice",
    ]);
  });

  it.each(["close", "create"])(
    "the window from a line's field, %s: the cursor is back in the scan field",
    async (how) => {
      const user = await open();
      mockMade = Promise.resolve(GAMMA);
      await wedge(user, UNKNOWN, field());
      if (how === "close") await closeNewProduct(user);
      else await create(user);
      await settle();
      expect(bar()).toHaveFocus();
    },
  );

  it('"Change" pressed before a line\'s lookup answers: the scan still counts', async () => {
    const user = await open();
    const release = held();
    await wedge(user, A, field());
    await user.click(screen.getByRole("button", { name: /^change$/i }));
    await release(ALPHA);
    await settle();
    await user.click(await screen.findByRole("button", { name: FEE }));
    expect(await saved(user)).toEqual([["p-a", 4, 2]]);
  });

  it.each([
    ["own code", SALE],
    ["own code", FEE],
    ["letter deleted", SALE],
    ["unknown code, window closed", SALE],
  ])(
    "Change to New invoice, then the %s (begun on %s): the line of 3 at 5.00 is whole",
    async (how, begun) => {
      const user = await typedLine(begun);
      const release = held();
      if (how === "letter deleted") await user.type(field(), "x");
      else await wedge(user, how === "own code" ? A : UNKNOWN, field());
      await user.click(screen.getByRole("button", { name: /^change$/i }));
      await user.click(await screen.findByRole("button", { name: SALE }));
      if (how === "letter deleted") await user.type(field(), "{Backspace}");
      else await release(how === "own code" ? ALPHA : undefined);
      await settle();
      if (how.startsWith("unknown")) await closeNewProduct(user);
      expect(short(await sale(user))).toEqual([["p-a", 5, how === "own code" ? 4 : 3]]);
    },
  );

  it("closed while Create runs: the late answer leaves what is typed in the scan field", async () => {
    const user = await open();
    let answer!: (made: unknown) => void;
    mockMade = new Promise((ok) => (answer = ok));
    await wedge(user, UNKNOWN, field());
    await create(user);
    await closeNewProduct(user);
    await user.type(bar(), "half typed");
    await act(async () => answer(GAMMA));
    await settle();
    expect(bar()).toHaveValue("half typed");
  });

  const own = (id: string, pricingTier: number) => ({
    [id]: [{ productId: "p-a", pricingTier, product: ALPHA }],
  });
  it.each([
    ["tier price to list", "Acme Two", "Acme Co", {}, undefined, 4],
    ["list to tier price", "Acme Co", "Acme Two", {}, undefined, 3],
    [
      "customer price to the next one's",
      "Acme Co",
      "Acme Two",
      { ...own("cust-1", 2), ...own("cust-2", 1) },
      undefined,
      4,
    ],
    ["typed price stays", "Acme Two", "Acme Co", {}, "5", 5],
  ])("restored line, other customer, own code: %s", async (_, was, now, overrides, typed, at) => {
    mockRole = "OPERATOR"; // a kept draft needs a signed-in user
    mockOverrides = overrides as typeof mockOverrides;
    const user = await open(A, "Alpha", FEE, was);
    if (typed) await type(user, price(), typed);
    await type(user, screen.getByLabelText("Qty"), "3");
    expect(await leaveAndRestore(user)).toBe(true);
    await pick(user, now);
    await settle();
    await wedge(user, A, field());
    expect(await saved(user)).toEqual([["p-a", at, 4]]);
  });

  it("restored Case line, other customer, own code", async () => {
    mockRole = "OPERATOR";
    mockUnits = [unit({ priceTier2: "24.00", price: "30.00" })];
    const user = await open(SODA_SHARED, "Soda", FEE, "Acme Two");
    await settle();
    expect(await leaveAndRestore(user)).toBe(true);
    await pick(user, "Acme Co");
    await settle();
    await wedge(user, SODA_SHARED, field());
    expect(await saved(user)).toEqual([["p-s", 30, 2]]);
  });
});

describe("a late lookup after Change, and a kept draft's line scanned again", () => {
  it("Beta sent while loading, answered on the chooser after the prices: the override, 7.00", async () => {
    mockRole = "OPERATOR";
    mockOverrides = { "cust-2": [{ productId: "p-b", pricingTier: 1, product: BETA }] };
    const user = await open();
    await loading(true);
    await pick(user, "Acme Two");
    const release = held();
    await wedge(user, B, field());
    await user.click(screen.getByRole("button", { name: /^change$/i }));
    await loading(false);
    await release(BETA);
    await user.click(await screen.findByRole("button", { name: FEE }));
    // never Acme Two's tier price (6.00) over their own price for Beta, and the kept draft has it
    expect(await saved(user)).toEqual([["p-b", 7, 1]]);
  });

  /** A draft of Soda or Alpha, kept and restored. */
  async function restored(code: string, name: string, customer: string, typed?: string) {
    mockRole = "OPERATOR";
    const user = await open(code, name, FEE, customer);
    if (typed) await type(user, price(), typed);
    return user;
  }

  it("restored, new customer, scan field then the line's field: 5 x 4.00", async () => {
    const user = await restored(A, "Alpha", "Acme Two");
    await type(user, screen.getByLabelText("Qty"), "3");
    expect(await leaveAndRestore(user)).toBe(true);
    await pick(user, "Acme Co");
    await settle();
    await wedge(user, A, bar());
    await settle();
    await wedge(user, A, field());
    expect(await saved(user)).toEqual([["p-a", 4, 5]]);
  });

  it.each([
    ["the last price, 50.00", undefined, 50],
    ["a typed price stays", "5", 5],
  ])("restored boxed line whose customer last paid 50.00: %s", async (_, typed, at) => {
    const user = await restored(SODA_PACK, "Soda", "Acme Co", typed);
    mockMemory = SODA_AT_50;
    expect(await leaveAndRestore(user)).toBe(true);
    await settle();
    await wedge(user, SODA_PACK, field());
    expect(await saved(user)).toEqual([["p-s", at, 48]]);
  });

  it.each([
    ["started at the last price", undefined, 50],
    ["typed", "5", 5],
  ])("a line picked here, %s, keeps its price through a second scan", async (_, typed, at) => {
    mockMemory = SODA_AT_50;
    const user = await open(SODA_PACK, "Soda");
    await settle();
    if (typed) await type(user, price(), typed);
    await wedge(user, SODA_PACK, field());
    expect(await saved(user)).toEqual([["p-s", at, 48]]);
  });
});

describe("a late answer reads the page as it is now", () => {
  it("asked while loading, Change, prices, then the line's own code: 2 x 7.00", async () => {
    mockRole = "OPERATOR";
    mockOverrides = { "cust-2": [{ productId: "p-b", pricingTier: 1, product: BETA }] };
    const user = await open(B, "Beta");
    await loading(true);
    await pick(user, "Acme Two");
    const release = held();
    await wedge(user, B, field());
    await user.click(screen.getByRole("button", { name: /^change$/i }));
    await loading(false);
    await release(BETA);
    await user.click(await screen.findByRole("button", { name: FEE }));
    expect(await saved(user)).toEqual([["p-b", 7, 2]]);
  });

  it("restored boxed line, last paid 50.00, the scan field first, then the line: 50.00", async () => {
    mockRole = "OPERATOR";
    const user = await open(SODA_PACK, "Soda");
    mockMemory = SODA_AT_50;
    expect(await leaveAndRestore(user)).toBe(true);
    await settle();
    await wedge(user, SODA_PACK, bar());
    await settle();
    await wedge(user, SODA_PACK, field());
    expect(await saved(user)).toEqual([["p-s", 50, 72]]);
  });

  it("back to tier, then the line's own code: the tier price stays, not the last paid", async () => {
    mockMemory = SODA_AT_50;
    const user = await open(SODA_PACK, "Soda");
    await settle();
    await user.click(screen.getByRole("button", { name: /^back to \$/i }));
    await wedge(user, SODA_PACK, field());
    expect(await saved(user)).toEqual([["p-s", 60, 48]]);
  });
});

describe("W-3444: a slow scan on an empty line is kept when that line is gone", () => {
  /** A camera leaves the line empty while its code is looked up; a wedge scanner's digits stand in it. */
  const ask = (code: string) => {
    const [[, onScan]] = [...mockCameras].filter(
      ([ref]) => (ref as React.RefObject<HTMLElement>)?.current === field(),
    );
    act(() => void onScan(code));
  };
  const asked = async () => {
    const user = await form();
    const release = held();
    ask(B);
    return { user, release };
  };

  it.each(["the scan field filled it", "another line with the same product"])("%s", async (how) => {
    const { user, release } = await asked();
    mockAnswer = undefined;
    const same = how.startsWith("another");
    await wedge(user, same ? B : A, bar());
    await screen.findByDisplayValue(same ? "Beta" : "Alpha");
    await release(BETA);
    await settle();
    expect(await saved(user)).toEqual(
      same
        ? [["p-b", 7, 2]]
        : [
            ["p-a", 4, 1],
            ["p-b", 7, 1],
          ],
    );
  });

  it("Change pressed first, answered on the chooser", async () => {
    const { user, release } = await asked();
    await user.click(screen.getByRole("button", { name: /^change$/i }));
    await release(BETA);
    await user.click(await screen.findByRole("button", { name: FEE }));
    expect(await saved(user)).toEqual([["p-b", 7, 1]]);
  });

  it("the empty line was removed: the scan was meant", async () => {
    const { user, release } = await asked();
    await removeFirstLine(user);
    await release(BETA);
    await settle();
    expect(await saved(user)).toEqual([["p-b", 7, 1]]);
  });

  it("two scans of one code answered before a redraw count 2", async () => {
    const user = await form();
    const answers: Array<() => void> = [];
    mockAnswer = () => new Promise((ok) => answers.push(() => ok({ data: BETA })));
    ask(B);
    ask(B);
    await act(async () => answers.forEach((answer) => answer()));
    expect(await saved(user)).toEqual([["p-b", 7, 2]]);
  });
});

describe("W-3445: a slow scan never takes a line from what came after it", () => {
  /** The first code scanned waits for its answer; every later one is answered at once. */
  const slow = async (user: User, code: string) => {
    const release = held();
    await wedge(user, code, field());
    mockAnswer = undefined;
    return release;
  };

  it.each(["scanned", "picked from the list"])(
    "another product %s meanwhile: both",
    async (how) => {
      const user = await open();
      const release = await slow(user, B);
      if (how === "scanned") await wedge(user, SODA_PACK, field());
      else {
        mockRows = [SODA];
        await user.clear(field());
        await user.type(field(), "So");
        await user.click(
          await screen.findByText("Soda", { selector: "[data-testid=picker-name]" }),
        );
      }
      await screen.findByDisplayValue("Soda");
      await type(user, price(), "55");
      await release(BETA);
      await settle();
      expect(names()).toEqual(["Soda", "Beta"]);
      expect(await saved(user)).toEqual([
        ["p-s", 55, 24],
        ["p-b", 7, 1],
      ]);
    },
  );

  it("answered on the chooser after Change: both", async () => {
    const user = await open();
    const release = await slow(user, B);
    await wedge(user, SODA_PACK, field());
    await screen.findByDisplayValue("Soda");
    await user.click(screen.getByRole("button", { name: /^change$/i }));
    await release(BETA);
    await user.click(await screen.findByRole("button", { name: FEE }));
    expect(await saved(user)).toEqual([
      ["p-s", 60, 24],
      ["p-b", 7, 1],
    ]);
  });

  it("the line's own code scanned after it: one more, and the other product", async () => {
    const user = await open();
    const release = await slow(user, B);
    await wedge(user, A, field());
    await settle();
    await release(BETA);
    await settle();
    expect(await saved(user)).toEqual([
      ["p-a", 4, 2],
      ["p-b", 7, 1],
    ]);
  });

  it("answered in the order scanned: the last one has the line, as before", async () => {
    const user = await open();
    const first = await slow(user, B);
    const second = await slow(user, SODA_PACK);
    await first(BETA);
    await second(SODA);
    await settle();
    expect(names()).toEqual(["Soda"]);
  });
});

describe("W-3446: the box price behind a Case line", () => {
  const unitOf = (row = 0) => field(row).parentElement!.parentElement!.querySelector("select")!;
  const sellBy = async (user: User, name: RegExp, row = 0) => {
    const to = [...unitOf(row).options].find((o) => name.test(o.textContent ?? ""))!;
    await user.selectOptions(unitOf(row), to);
    await settle();
  };
  const boxLine = async () => {
    mockRole = "OPERATOR";
    mockUnits = [unit({ price: "30.00", priceTier2: "24.00" })];
    const user = await open(SODA_PACK, "Soda");
    await settle();
    return user;
  };

  it.each([
    ["box", /^each/i, 24],
    ["piece", /^piece/i, 1],
  ])("another customer, back to %s: that customer's 48.00", async (_n, back, qty) => {
    const user = await boxLine();
    await sellBy(user, /^case/i);
    await pick(user, "Acme Two");
    await settle();
    expect(price()).toHaveValue("24.00");
    await sellBy(user, back);
    expect(await sent(user)).toEqual([["p-s", 48, qty]]);
  });

  const betaCase = () =>
    unit({ id: "u-b", productId: "p-b", price: "70.00", isDefaultSelling: false });
  /** A second line picks its unit: the first line did not change. */
  const andBetaByCase = async (user: User) => {
    await wedge(user, B, bar());
    await settle();
    await sellBy(user, /^case/i, 1);
  };

  it("a second line picks a unit, another customer, back to the box: that customer's 48.00", async () => {
    mockBetaUnits = [betaCase()];
    const user = await boxLine();
    await sellBy(user, /^case/i);
    await andBetaByCase(user);
    await pick(user, "Acme Two");
    await settle();
    await sellBy(user, /^each/i);
    expect(price()).toHaveValue("48.00");
  });

  /** Soda by the Case at a typed 25.00, then Beta by the Case. */
  const typedCaseAndBeta = async () => {
    mockBetaUnits = [betaCase()];
    const user = await boxLine();
    await sellBy(user, /^case/i);
    await type(user, price(), "25");
    await andBetaByCase(user);
    return user;
  };

  it("prices by unit on: a typed Case price stays when a second line picks a unit", async () => {
    mockV2 = true;
    const row = { ref: "u-c", label: "Case", price: 28, listPrice: 30, source: "customer" };
    const pack = { ref: "pack", label: null, price: 60, listPrice: 60, source: "list" };
    mockLayer = Promise.resolve({
      data: { customerId: "cust-1", complete: true, products: { "p-s": [pack, row] } },
    });
    await typedCaseAndBeta();
    await settle();
    expect(price()).toHaveValue("25.00");
  });

  it("a typed Case price stays in the kept draft after a second line picked a unit", async () => {
    const user = await typedCaseAndBeta();
    expect(await leaveAndRestore(user)).toBe(true);
    await settle();
    expect(price()).toHaveValue("25.00");
  });

  it("a typed box price stays: another customer, and then the line's own code", async () => {
    const user = await boxLine();
    await type(user, price(), "55");
    await sellBy(user, /^case/i);
    await pick(user, "Acme Two");
    await settle();
    await sellBy(user, /^each/i);
    expect(price()).toHaveValue("55.00");
    await wedge(user, SODA_PACK, field());
    await settle();
    expect(await sent(user)).toEqual([["p-s", 55, 48]]);
  });
});
