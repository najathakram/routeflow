import * as React from "react";
import { normalizeScanCode } from "@routeflow/scanning";
import userEvent from "@testing-library/user-event";
import { act, cleanup, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewInvoicePage from "./page";

/** W-3205: a scan with the cursor in a price or count box adds the product; the box keeps its value. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
/** The customer's prices are still loading, or could not be read; loading() switches it. */
let mockLoading: boolean | "failed" = false;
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
    if (mockLoading === "failed") return { data: undefined, isError: true, error: {} };
    return mockLoading ? { data: undefined, isLoading: true, isPending: true } : { data: [] };
  },
}));
/** The rows of the scan field's list. */
let mockRows: unknown[] = [];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockRows } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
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
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

const ALPHA = { id: "p-a", name: "Alpha", pricePerUnit: "4.00", priceTier2: "3.00" };
const GAMMA = { id: "p-g", name: "Gamma", pricePerUnit: "2.00" };
const SODA = { id: "p-s", name: "Soda", pricePerUnit: "60.00", unitsPerBox: 24 };
const A = "1000000000009";
const B = "012345678905";
/** As the server answers it, with its barcode. */
const BETA = { id: "p-b", name: "Beta", pricePerUnit: "7.00", barcode: B };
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
/** The server's lookup: any form of the code (leading zeros ignored, last digit dropped), closest first. */
function mockLookup(code: string): Promise<unknown> {
  const stored = normalizeScanCode(code).find((c) => catalog[c]);
  return stored
    ? Promise.resolve({ data: { barcode: stored, ...catalog[stored] } })
    : Promise.reject({ response: { status: 404 } });
}
/** The answer to a search by name. */
let mockSearch: Promise<unknown> | undefined;
/** Selling units on: the answer with Soda's units. */
let mockUnits: Promise<unknown> | undefined;
const mockGet = jest.fn((url: string): Promise<unknown> => {
  if (url === "/products" && mockSearch) return mockSearch;
  if (url === "/billing/subscription" && mockUnits)
    return Promise.resolve({ data: { flags: ["flag.units_v1"] } });
  if (url === "/products/p-s/units" && mockUnits) return mockUnits;
  if (url === "/settings" && mockRole && !mockUnits)
    return Promise.resolve({ data: { invoiceLed: true } });
  if (!url.startsWith("/products/barcode/")) return Promise.resolve({ data: {} });
  const code = url.split("/").pop()!;
  return (mockAnswer ?? mockLookup)(code);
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

const FEE = /^fee or correction \(no products\)$/i;
async function form(basis = FEE, customer = "Acme Co") {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: basis }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(customer));
  return user;
}
async function open(code = A, name = "Alpha", basis = FEE, customer = "Acme Co") {
  const user = await form(basis, customer);
  await user.type(bar(), `${code}{Enter}`);
  await screen.findByDisplayValue(name);
  return user;
}
/** Click into a box (its value is selected) and type. */
async function into(user: User, el: HTMLElement, keys: string) {
  await user.click(el);
  if (keys) await user.keyboard(keys);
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

const loading = (on: boolean | "failed") =>
  act(async () => {
    mockLoading = on;
    mockViews.forEach((redraw) => redraw());
  });

beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  mockLoading = false;
  mockUnits = undefined;
  mockAnswer = undefined;
  mockSearch = undefined;
  mockRole = undefined;
  mockRows = [];
  Element.prototype.scrollIntoView = jest.fn();
});

describe("W-3205 a scan in a price or count box", () => {
  it("adds the product and leaves the selected price as it was, cursor in the scan field", async () => {
    const user = await open();
    await into(user, price(), `${B}{Enter}`);
    await waitFor(() => expect(names()).toEqual(["Alpha", "Beta"]));
    expect(price().value).toBe("4.00");
    expect(bar()).toHaveFocus();
    expect(await sent(user)).toEqual([
      ["p-a", 4, 1],
      ["p-b", 7, 1],
    ]);
  });

  it("is seen behind a typed 3.45, where the digits do not show", async () => {
    const user = await open();
    await into(user, price(), `3.45${B}{Enter}`);
    await waitFor(() => expect(names()).toEqual(["Alpha", "Beta"]));
    await waitFor(() => expect(price().value).toBe("3.45"));
    expect((await sent(user))[0]).toEqual(["p-a", 3.45, 1]);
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
    await into(user, price(), `5${B}{Enter}`); // ends in B and in the 8 digits inside it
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

  it("keeps what was typed while the lookup runs, and a Save then sends it", async () => {
    const user = await open();
    const release = held();
    await into(user, price(), "12345678{Enter}");
    expect(price().value).toMatch(/^12345678/);
    expect(await sent(user)).toEqual([["p-a", 12345678, 1]]);
    await release();
  });

  it("changes nothing when a slow lookup finds nothing, and leaves the box as Enter does", async () => {
    const user = await open();
    const release = held();
    await into(user, price(), "12345678{Enter}");
    await release();
    expect(price().value).toBe("12345678.00");
    expect(price()).not.toHaveFocus();
  });

  it.each([
    ["an unknown code", undefined, ["Alpha"]],
    ["a product", BETA, ["Alpha", "Beta"]],
  ])("never overwrites what is typed during the lookup: %s", async (_, product, after) => {
    const user = await open();
    const release = held();
    await into(user, price(), `${B}{Enter}`);
    await into(user, price(), "9");
    await release(product);
    expect(price().value).toBe("9");
    expect(price()).toHaveFocus();
    await user.tab();
    expect(price().value).toBe("9.00");
    expect(names()).toEqual(after);
  });

  it("restores the price and keeps the cursor elsewhere after a click away", async () => {
    const user = await open();
    const release = held();
    await into(user, price(), `${B}{Enter}`);
    await user.click(bar());
    await release(BETA);
    await waitFor(() => expect(price().value).toBe("4.00"));
    expect(bar()).toHaveFocus();
    expect(names()).toEqual(["Alpha", "Beta"]);
  });

  it("adds the product when its line is removed during the lookup", async () => {
    const user = await open();
    await user.type(bar(), `${SODA_PACK}{Enter}`);
    await screen.findByDisplayValue("Soda");
    const release = held();
    await into(user, price(), `${B}{Enter}`);
    await user.click(screen.getAllByTitle("Remove item")[0]);
    await release(BETA);
    expect(names()).toEqual(["Soda", "Beta"]);
  });

  it.each([
    ["in order", [0, 1]],
    ["second first", [1, 0]],
  ])("adds both of two scans whose lookups answer %s", async (_, order) => {
    const user = await open();
    const waiting: Array<() => void> = [];
    mockAnswer = () => new Promise((ok) => waiting.push(() => ok({ data: BETA })));
    await into(user, price(), `${B}{Enter}`);
    await user.keyboard(`${B}{Enter}`);
    mockAnswer = undefined;
    for (const n of order) await act(async () => waiting[n]());
    await waitFor(() => expect(price().value).toBe("4.00"));
    expect(await sent(user)).toEqual([
      ["p-a", 4, 1],
      ["p-b", 7, 2],
    ]);
  });

  it("adds both when the first lookup answers while the second scan is being typed", async () => {
    const user = await open();
    const release = held();
    await into(user, price(), `${B}{Enter}`);
    await user.keyboard(B.slice(0, 6));
    await release(BETA);
    await user.keyboard(`${B.slice(6)}{Enter}`);
    await waitFor(() => expect(price().value).toBe("4.00"));
    expect(await sent(user)).toEqual([
      ["p-a", 4, 1],
      ["p-b", 7, 2],
    ]);
  });

  it("offers no family price at the barcode", async () => {
    const flavor = (name: string) => ({
      id: `p-${name}`,
      name,
      variantName: name,
      kind: "VARIANT",
      parentProductId: "fam",
      parent: { id: "fam", name: "Cola" },
      pricePerUnit: "13.00",
    });
    const [lime, mango] = ["3000000000001", "3000000000002"];
    catalog[lime] = flavor("Lime");
    catalog[mango] = flavor("Mango");
    let clock = 1_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => (clock += 1000));
    const user = await open(lime, "Cola - Lime");
    await user.type(bar(), `${mango}{Enter}`);
    await screen.findByDisplayValue("Cola - Mango");
    await into(user, price(), "12");
    await user.tab();
    await user.click(await screen.findByRole("button", { name: /^Make it \$12/ }));
    await into(user, price(1), `${B}{Enter}`);
    await waitFor(() => expect(names()).toContain("Beta"));
    expect(price(1).value).toBe("12.00");
    await user.tab();
    expect(screen.queryByRole("button", { name: /^Make .*12,?345/ })).not.toBeInTheDocument();
    jest.restoreAllMocks();
  });
});

describe("W-3205 the server's loose matching", () => {
  /** After these keys nothing is a scan: the number stays in the box and is what is sent. */
  async function staysTyped(keys: string) {
    const user = await open();
    await into(user, price(), `${keys}{Enter}`);
    await waitFor(() => expect(price()).not.toHaveFocus());
    expect(price().value).toBe(Number(keys).toFixed(2));
    expect(names()).toEqual(["Alpha"]);
    expect(await sent(user)).toEqual([["p-a", Number(keys), 1]]);
  }

  // INSIDE_B has no leading zero, B has one
  it.each(["10", "20", "100"].flatMap((typed) => [INSIDE_B, B].map((code) => [typed, code])))(
    "never shortens a typed %s before %s",
    async (typed, code) => staysTyped(typed + code),
  );

  it("never shortens a count of 10", async () => {
    const user = await open();
    await into(user, screen.getByLabelText("Qty"), `10${INSIDE_B}{Enter}`);
    await waitFor(() => expect(screen.getByLabelText("Qty")).not.toHaveFocus());
    expect(await sent(user)).toEqual([["p-a", 4, Number(`10${INSIDE_B}`)]]);
    expect(names()).toEqual(["Alpha"]);
  });

  // typed 1; the scanner sends B's 13-digit form
  it("stays typed: a typed 1, 12 digits stored, 13 sent", async () => staysTyped(`10${B}`));

  it.each(["5000000012345", "75000000012345"])(
    "adds nothing for %s, which ends in another product's short code",
    async (keys) => {
      catalog["12345"] = GAMMA;
      await staysTyped(keys);
      delete catalog["12345"];
    },
  );

  // the piece is stored without its check digit; the case code with a good check digit, and with a bad one
  it.each(["10360002914529", "10360002914527"])(
    "adds nothing for the unknown case code %s",
    async (keys) => {
      catalog["36000291452"] = GAMMA;
      await staysTyped(keys);
      delete catalog["36000291452"];
    },
  );

  it("adds nothing for an unknown 13-digit barcode that ends in a stored code", async () => {
    await staysTyped(`77774${INSIDE_B}`);
  });

  it.each([
    ["13 digits with a bad check digit", "77771", INSIDE_B, 77771],
    ["a bare scan of a code with a leading zero", "", B, 4],
    ["a typed 5, then a code with a leading zero", "5", B, 5],
    ["a typed 1, then the 12 stored digits", "1", B, 1],
    ["a typed 5, then a code without one", "5", INSIDE_B, 5],
  ])("still adds: %s", async (_, typed, code, value) => {
    const user = await open();
    await into(user, price(), `${typed}${code}{Enter}`);
    await waitFor(() => expect(names()).toHaveLength(2));
    await waitFor(() => expect(price().value).toBe(value.toFixed(2)));
    expect((await sent(user))[0]).toEqual(["p-a", value, 1]);
  });

  it.each([
    ["in order", [0, 1]],
    ["second first", [1, 0]],
  ])("ends on the typed 5 when two scans answer %s", async (_, order) => {
    const user = await open();
    const waiting: Array<() => void> = [];
    mockAnswer = (code) =>
      new Promise((ok, no) => waiting.push(() => void mockLookup(code).then(ok, no)));
    await into(user, price(), `5${B}{Enter}`);
    const first = waiting.splice(0);
    await user.keyboard(`${B}{Enter}`);
    const scans = [first, waiting.splice(0)];
    mockAnswer = undefined; // a scan's further lookups answer at once
    for (const n of order) await act(async () => scans[n].forEach((go) => go()));
    await waitFor(() => expect(price().value).toBe("5.00"));
    expect(await sent(user)).toEqual([
      ["p-a", 5, 1],
      ["p-b", 7, 2],
    ]);
  });
});

describe("W-3205 while the lookup runs", () => {
  /** `n` scans of `code`, each answered while the next one is half typed. */
  async function rhythm(user: User, code: string, n: number) {
    let release = held();
    await user.keyboard(`${code}{Enter}`);
    for (let k = 1; k < n; k++) {
      await user.keyboard(code.slice(0, 6));
      await release(catalog[code]);
      release = held();
      await user.keyboard(`${code.slice(6)}{Enter}`);
    }
    await release(catalog[code]);
  }

  it.each([
    [
      "a new product, price box",
      [A],
      B,
      () => price(),
      5,
      [
        ["p-a", 4, 1],
        ["p-b", 7, 5],
      ],
    ],
    [
      "a product on it, price box",
      [A, B],
      B,
      () => price(),
      5,
      [
        ["p-a", 4, 1],
        ["p-b", 7, 6],
      ],
    ],
    ["the line's own product, price box", [A], A, () => price(), 3, [["p-a", 4, 4]]],
    [
      "the line's own product, count box",
      [A],
      A,
      () => screen.getByLabelText("Qty"),
      4,
      [["p-a", 4, 5]],
    ],
    ["the line's own pack, pack box", [SODA_PACK], SODA_PACK, packs, 3, [["p-s", 60, 96]]],
  ] as const)("counts every scan in a steady run: %s", async (_, on, code, box, n, lines) => {
    const user = await open(on[0], catalog[on[0]].name as string);
    for (const c of on.slice(1)) {
      await user.type(bar(), `${c}{Enter}`);
      await screen.findByDisplayValue(catalog[c].name as string);
    }
    await user.click(box());
    await rhythm(user, code, n);
    expect(await sent(user)).toEqual(lines);
  });

  it("keeps a scan-field add that lands while a code is typed in another line's price", async () => {
    const user = await open();
    await user.type(bar(), `${B}{Enter}`);
    await screen.findByDisplayValue("Beta");
    const release = held();
    await user.type(bar(), `${B}{Enter}`);
    await into(user, price(), INSIDE_B.slice(0, 4));
    await release(BETA);
    await user.keyboard(`${INSIDE_B.slice(4)}{Enter}`);
    await waitFor(() => expect(names()).toContain("Gamma"));
    expect(await sent(user)).toEqual([
      ["p-a", 4, 1],
      ["p-b", 7, 2],
      ["p-g", 2, 1],
    ]);
  });

  it("sends the scanned product when Save is pressed right after a price typed over it", async () => {
    const user = await open();
    const release = held();
    await into(user, price(), `${B}{Enter}`);
    await into(user, price(), "9");
    await release(BETA);
    expect(await sent(user)).toEqual([
      ["p-a", 9, 1],
      ["p-b", 7, 1],
    ]);
  });

  it.each([
    ["price", () => price(), "", [Number(B), 1]],
    ["count", () => screen.getByLabelText("Qty"), "", [4, Number(B)]],
    ["price, 9 typed before", () => price(), "9.5", [Number(B), 1]],
  ] as const)(
    "another customer picked: never the first one's price, %s box",
    async (_, box, typed, value) => {
      const user = await open(A, "Alpha", FEE, "Acme Two");
      expect(price().value).toBe("3.00");
      if (typed) {
        await into(user, box(), typed);
        await user.tab();
      }
      const release = held();
      await into(user, box(), `${B}{Enter}`);
      await user.click(screen.getByRole("button", { name: /remove customer/i }));
      await user.click(screen.getByPlaceholderText(/search customers/i));
      await user.click(await screen.findByText("Acme Co"));
      await release(BETA);
      expect(await sent(user)).toEqual([
        ["p-a", ...value],
        ["p-b", 7, 1],
      ]);
    },
  );

  it.each(["0", "00", "0.00"])("keeps a typed %s: the item is free", async (typed) => {
    const user = await open();
    await into(user, price(), `${typed}${INSIDE_B}{Enter}`);
    await waitFor(() => expect(names()).toEqual(["Alpha", "Gamma"]));
    expect(await sent(user)).toEqual([
      ["p-a", 0, 1],
      ["p-g", 2, 1],
    ]);
  });

  it.each(["10.00", "5.0", "0.00"])(
    "still adds a code with a front 0 after a typed %s",
    async (typed) => {
      const user = await open();
      await into(user, price(), `${typed}${B}{Enter}`);
      await waitFor(() => expect(names()).toEqual(["Alpha", "Beta"]));
      expect((await sent(user))[0]).toEqual(["p-a", Number(typed), 1]);
    },
  );

  // the front 0 may be the scanner's, or missing in the stored code: as before, never the old price and never free
  it.each([
    ["12 digits", `0${B}`],
    ["8 digits, padded to 13", `00000${INSIDE_B}`],
    ["a code stored without its front 0", "012345678929"],
  ])("keeps the digits for 0 and then %s", async (_, keys) => {
    catalog["12345678929"] = GAMMA;
    const user = await open();
    await into(user, price(), `${keys}{Enter}`);
    await waitFor(() => expect(price()).not.toHaveFocus());
    delete catalog["12345678929"];
    expect(await sent(user)).toEqual([["p-a", Number(keys), 1]]);
  });

  it("does not join a price typed again after a click to the barcode", async () => {
    const user = await open();
    const release = held();
    await into(user, price(), `${B}{Enter}`);
    await into(user, price(), "9.25");
    await release(BETA);
    expect(await sent(user)).toEqual([
      ["p-a", 9.25, 1],
      ["p-b", 7, 1],
    ]);
  });

  it("leaves a fee alone where fees take no products", async () => {
    mockRole = "SUPER_ADMIN";
    const user = await form();
    await user.type(await screen.findByPlaceholderText("Description…"), "Late fee");
    await into(user, price(), "25");
    await user.tab();
    await into(user, price(), `${B}{Enter}`);
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(screen.getByPlaceholderText("Description…")).toHaveValue("Late fee");
    expect(price().value).toBe("12345678905.00"); // as before: the digits stay in the box, seen
  });

  it("changes nothing on a sale locked behind an unknown outcome", async () => {
    const user = await open(A, "Alpha", /^new invoice/i);
    const release = held();
    await into(user, price(), `${B}{Enter}`);
    await user.click(screen.getByRole("button", { name: /issue invoice/i }));
    await waitFor(() => expect(mockSale).toHaveBeenCalled());
    await act(async () =>
      mockSale.mock.calls[0][1].onError({ response: { status: 500, data: {} } }),
    );
    expect(price()).toBeDisabled();
    await release(BETA);
    expect(price().value).toBe("12345678905.00");
    expect(names()).toEqual(["Alpha"]);
  });
});

describe("W-3205 the customer's prices land or start loading in the middle of a scan", () => {
  const digits = Array.from({ length: 12 }, (_, n) => n);
  const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 30))));
  /** Both codes have 12 digits and end in Gamma's own code. */
  const cases = [
    ["price", B],
    ["count", B],
    ["price", `0000${INSIDE_B}`],
    ["count", `0000${INSIDE_B}`],
  ] as const;
  const boxOf = (box: string) => (box === "price" ? price() : screen.getAllByLabelText("Qty")[0]);
  /** Runs `scan` for every digit; what is sent each time. */
  async function each(scan: (n: number) => Promise<User>) {
    const all: unknown[] = [];
    for (const n of digits) {
      all.push(await sent(await scan(n)));
      mockCreate.mockClear();
      cleanup();
      localStorage.clear();
    }
    return all;
  }

  it.each(cases)(
    "landing after any digit: the digits stay, %s box, %s",
    async (box, code) => {
      const all = await each(async (n) => {
        const user = await open();
        await user.click(screen.getByRole("button", { name: /remove customer/i }));
        await loading(true);
        await user.click(screen.getByPlaceholderText(/search customers/i));
        await user.click(await screen.findByText("Acme Two"));
        await into(user, boxOf(box), code.slice(0, n + 1));
        await loading(false);
        await user.keyboard(`${code.slice(n + 1)}{Enter}`);
        await settle();
        return user;
      });
      const line = box === "price" ? ["p-a", Number(code), 1] : ["p-a", 3, Number(code)];
      expect(all).toEqual(digits.map(() => [line]));
    },
    120_000,
  );

  it.each(
    cases.flatMap(([box, code]) => [
      [box, code, "one digit"] as const,
      [box, code, "Enter"] as const,
    ]),
  )(
    "loading from any digit: the digits stay and the next scan works, %s box, %s, until %s",
    async (box, code, until) => {
      const all = await each(async (n) => {
        const user = await open();
        await into(user, boxOf(box), code.slice(0, n));
        await loading(true);
        await user.keyboard(code[n]);
        if (until === "one digit") await loading(false);
        await user.keyboard(`${code.slice(n + 1)}{Enter}`);
        await settle();
        await loading(false);
        expect(names()).toEqual(["Alpha"]);
        await into(user, boxOf(box), `${INSIDE_B}{Enter}`);
        await waitFor(() => expect(names()).toEqual(["Alpha", "Gamma"]));
        return user;
      });
      const line = box === "price" ? ["p-a", Number(code), 1] : ["p-a", 4, Number(code)];
      expect(all).toEqual(digits.map(() => [line, ["p-g", 2, 1]]));
    },
    120_000,
  );
});

describe.each([
  ["fee", FEE],
  ["sale", /^new invoice/i],
] as const)("W-3205 a scan-field scan is never lost to loading prices, %s", (kind, basis) => {
  const beta = { ...BETA, priceTier2: "6.00" };
  const pick = async (user: User, name: string) => {
    const remove = screen.queryByRole("button", { name: /remove customer/i });
    if (remove) await user.click(remove);
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText(name));
  };
  const scan = (user: User, code: string) => user.type(bar(), `${code}{Enter}`);
  async function lines(user: User) {
    if (kind === "fee") return sent(user);
    await user.click(screen.getByRole("button", { name: /issue invoice/i }));
    await waitFor(() => expect(mockSale).toHaveBeenCalled());
    const { items } = mockSale.mock.calls[0][0] as { items: Array<Record<string, unknown>> };
    return items.map(({ productId, unitPrice, qty }) => [productId, unitPrice, qty]);
  }
  /** Alpha on Acme Co's invoice, Beta scanned and not answered yet. */
  async function scanned() {
    const user = await open(A, "Alpha", basis);
    const release = held();
    await scan(user, B);
    return { user, release };
  }
  const two = [
    ["p-a", 3, 1],
    ["p-b", 6, 1],
  ];

  it("another customer picked, prices still loading at the answer", async () => {
    const { user, release } = await scanned();
    await loading(true);
    await pick(user, "Acme Two");
    await release(beta);
    await loading(false);
    expect(await lines(user)).toEqual(two);
  });

  it("the customer switched twice", async () => {
    const { user, release } = await scanned();
    await loading(true);
    await pick(user, "Acme Two");
    await pick(user, "Acme Co");
    await release(beta);
    await loading(false);
    expect(await lines(user)).toEqual([
      ["p-a", 4, 1],
      ["p-b", 7, 1],
    ]);
  });

  it("scanned before any customer was picked", async () => {
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: basis }));
    await scan(user, A);
    await screen.findByDisplayValue("Alpha");
    const release = held();
    await scan(user, B);
    await loading(true);
    await pick(user, "Acme Two");
    await release(beta);
    await loading(false);
    expect(await lines(user)).toEqual(two);
  });

  it("the prices cannot be read: the product is there, priced once they are", async () => {
    const { user, release } = await scanned();
    await loading("failed");
    await pick(user, "Acme Two");
    await release(beta);
    expect(names()).toEqual(["Alpha", "Beta"]);
    await loading(false);
    expect(await lines(user)).toEqual(two);
  });

  it("two scans open at once, answered second first", async () => {
    const user = await open(A, "Alpha", basis);
    const first = held();
    await scan(user, B);
    const second = held();
    await scan(user, INSIDE_B);
    await loading(true);
    await pick(user, "Acme Two");
    await second(GAMMA);
    await first(beta);
    await loading(false);
    expect(await lines(user)).toEqual([
      ["p-a", 3, 1],
      ["p-g", 2, 1],
      ["p-b", 6, 1],
    ]);
  });

  it("a piece code open while the code shared by box and piece adds the box", async () => {
    let units!: (answer: unknown) => void;
    mockUnits = new Promise((ok) => (units = ok));
    mockRole = "OPERATOR";
    const codes = [SODA_PACK, SODA_UNIT, SODA_PACK].map((code, i) => ({
      code,
      level: i ? "UNIT" : "BOX",
    }));
    const user = await open(A, "Alpha", basis);
    const piece = held();
    await scan(user, SODA_UNIT);
    const box = held();
    await scan(user, SODA_PACK);
    await box({ ...SODA, barcodes: codes, scanMatch: { levels: ["BOX", "UNIT"] } });
    await piece({ ...SODA, barcodes: codes, scanMatch: { levels: ["UNIT"] } });
    await act(async () =>
      units({
        data: [
          {
            id: "u-c",
            productId: "p-s",
            label: "Case",
            factorToBase: 12,
            price: "33.00",
            isDefaultSelling: true,
            sortOrder: 0,
          },
        ],
      }),
    );
    expect(await lines(user)).toEqual([
      ["p-a", 4, 1],
      ["p-s", 60, 25],
    ]);
  });
});

describe("W-3205 after the answer", () => {
  it.each([
    ["price", () => price(), 12, 1],
    ["count", () => screen.getAllByLabelText("Qty")[0], 4, 12],
  ] as const)("a click into the %s box, then 12: 12 is sent", async (_, box, unitPrice, qty) => {
    for (const at of [0, 2, 4]) {
      const user = await open();
      await into(user, box(), `${B}{Enter}`);
      await waitFor(() => expect(names()).toEqual(["Alpha", "Beta"]));
      await user.pointer({ target: box(), offset: at, keys: "[MouseLeft]" });
      await user.keyboard("12");
      expect((await sent(user))[0]).toEqual(["p-a", unitPrice, qty]);
      mockCreate.mockClear();
      cleanup();
      localStorage.clear();
    }
  });
});

describe("W-3205 the scan field answers for the line whose box is scanned into", () => {
  /** Alpha in the scan field, unanswered; then Gamma's keys in a box of Alpha's line. */
  async function both(box: () => HTMLElement, first: string) {
    const user = await open();
    const field = held();
    await user.type(bar(), `${A}{Enter}`);
    await into(user, box(), first);
    return { user, field };
  }
  const boxes = [
    ["price", () => price()],
    ["discount", () => screen.getByLabelText("Line discount")],
    ["count", () => screen.getByLabelText("Qty")],
  ] as const;

  it.each(boxes)("mid-code, %s box", async (_, box) => {
    const { user, field } = await both(box, INSIDE_B.slice(0, 4));
    await field(ALPHA);
    await user.keyboard(`${INSIDE_B.slice(4)}{Enter}`);
    await waitFor(() => expect(names()).toContain("Gamma"));
    expect(await sent(user)).toEqual([
      ["p-a", 4, 2],
      ["p-g", 2, 1],
    ]);
  });

  it.each(boxes)("before the box's own answer, %s box", async (_, box) => {
    const { user, field } = await both(box, "");
    const own = held();
    await user.keyboard(`${INSIDE_B}{Enter}`);
    // held() answers through the shared mock: the first one released is the scan field's
    await field(ALPHA);
    await own(catalog[INSIDE_B]);
    await waitFor(() => expect(names()).toContain("Gamma"));
    expect(await sent(user)).toEqual([
      ["p-a", 4, 2],
      ["p-g", 2, 1],
    ]);
  });

  it("is in the sale when Save is pressed while a price is typed", async () => {
    const { user, field } = await both(() => price(), "9");
    await field(ALPHA);
    expect(await sent(user)).toEqual([["p-a", 9, 2]]);
  });

  it.each(["before", "after"])("and the count box is left %s its answer", async (left) => {
    const { user, field } = await both(() => screen.getByLabelText("Qty"), "");
    const own = held();
    await user.keyboard(`${INSIDE_B}{Enter}`);
    const leave = () => user.click(screen.getByPlaceholderText(/notes/i));
    if (left === "before") await leave();
    await field(ALPHA);
    if (left === "after") await leave();
    await own(catalog[INSIDE_B]);
    await waitFor(() => expect(names()).toContain("Gamma"));
    expect(await sent(user)).toEqual([
      ["p-a", 4, 2],
      ["p-g", 2, 1],
    ]);
  });
});

describe("W-3205 a front 0: the codes already sent on the page tell the scanner's from a typed one", () => {
  const C = "850000000018";
  /** Gamma stored as `stored`; after `before` in the scan field, `keys` in the first line's price box. */
  async function scan(stored: string, before: string[], keys: string) {
    catalog[stored] = GAMMA;
    const user = await open();
    for (const code of before) {
      await user.type(bar(), `${code}{Enter}`);
      await waitFor(() => expect(bar()).toHaveValue(""));
      await screen.findByDisplayValue("Beta");
    }
    await into(user, price(), `${keys}{Enter}`);
    await act(async () => void (await new Promise((done) => setTimeout(done, 50))));
    delete catalog[stored];
    const lines = await sent(user);
    return [lines[0][1], ...names()];
  }

  it("a typed 0 before 12 digits is free once a 12-digit code was scanned", async () => {
    expect(await scan(C, [B], `0${C}`)).toEqual([0, "Alpha", "Beta", "Gamma"]);
  });

  it("a typed 0 before 13 digits is free once a 13-digit code was scanned", async () => {
    expect(await scan("4000000000013", [], "04000000000013")).toEqual([0, "Alpha", "Gamma"]);
  });

  it("never bills a free item when the code is stored with its front 0", async () => {
    expect(await scan(`0${C}`, [B], `0${C}`)).toEqual([0, "Alpha", "Beta", "Gamma"]);
  });

  it("stays typed when the page has not seen the scanner", async () => {
    expect(await scan(`0${C}`, [], `0${C}`)).toEqual([Number(C), "Alpha"]);
  });

  it("a scanner that adds a front 0", async () => {
    expect(await scan(C, [`0${B}`], `0${C}`)).toEqual([4, "Alpha", "Beta", "Gamma"]);
  });

  it("both shapes seen: the digits stay", async () => {
    expect(await scan(C, [B, `0${B}`], `0${C}`)).toEqual([Number(C), "Alpha", "Beta"]);
  });

  it("a code sent with its list on screen was typed by hand: it tells nothing", async () => {
    mockRows = [{ id: "p-b", name: "Beta", isActive: true }];
    catalog[C] = GAMMA;
    const user = await open();
    await user.type(bar(), B);
    // the list has settled on the whole code (150 ms)
    await act(async () => void (await new Promise((done) => setTimeout(done, 250))));
    await user.keyboard("{Enter}");
    await screen.findByDisplayValue("Beta");
    mockRows = [];
    await into(user, price(), `0${C}{Enter}`);
    await waitFor(() => expect(price()).not.toHaveFocus());
    delete catalog[C];
    expect((await sent(user))[0]).toEqual(["p-a", Number(C), 1]);
  });
});

describe("W-3205 nothing waits for a box scan", () => {
  /** Gamma's code in a box, unanswered; then `code` in the scan field, answered. */
  async function boxThenField(user: User, box: HTMLElement, code: string) {
    const own = held();
    await into(user, box, `${INSIDE_B}{Enter}`);
    mockAnswer = undefined;
    await user.click(bar());
    await user.keyboard(`${code}{Enter}`);
    await act(async () => void (await new Promise((done) => setTimeout(done, 20))));
    return own;
  }

  it.each([
    [
      "another product",
      B,
      "9.25",
      [
        ["p-a", 9.25, 1],
        ["p-b", 7, 1],
      ],
    ],
    ["the line's own", A, "9.25", [["p-a", 9.25, 2]]],
  ])("price typed again, then Save: %s", async (_, code, typed, lines) => {
    const user = await open();
    await boxThenField(user, price(), code);
    await into(user, price(), typed);
    expect(await sent(user)).toEqual(lines);
  });

  it("the line scanned into is removed, then Save", async () => {
    const user = await open();
    await user.type(bar(), `${SODA_PACK}{Enter}`);
    await screen.findByDisplayValue("Soda");
    await boxThenField(user, price(), B);
    await user.click(screen.getAllByTitle("Remove item")[0]);
    expect((await sent(user)).map(([id]) => id)).toEqual(["p-s", "p-b"]);
  });

  it("a piece for the line whose count box shows the code is kept when the answer comes", async () => {
    const user = await open();
    const own = await boxThenField(user, screen.getByLabelText("Qty"), A);
    await own(catalog[INSIDE_B]);
    expect(await sent(user)).toEqual([
      ["p-a", 4, 2],
      ["p-g", 2, 1],
    ]);
  });

  it.each([
    ["price", () => price()],
    ["count", () => screen.getByLabelText("Qty")],
  ] as const)("a name pick answered while a code is typed, %s box", async (_, box) => {
    const user = await open();
    let found!: () => void;
    const answer = { data: { data: [{ ...ALPHA, sku: "ALPHA" }] } };
    mockSearch = new Promise((ok) => (found = () => ok(answer)));
    await user.type(bar(), "ALPHA{Enter}");
    await into(user, box(), INSIDE_B.slice(0, 4));
    await act(async () => found());
    await user.keyboard(`${INSIDE_B.slice(4)}{Enter}`);
    await waitFor(() => expect(names()).toContain("Gamma"));
    expect(await sent(user)).toEqual([
      ["p-a", 4, 2],
      ["p-g", 2, 1],
    ]);
  });

  it("a sale locked behind an unknown outcome has it already", async () => {
    const user = await open(A, "Alpha", /^new invoice/i);
    const own = await boxThenField(user, price(), B);
    await user.click(screen.getByRole("button", { name: /issue invoice/i }));
    await waitFor(() => expect(mockSale).toHaveBeenCalled());
    const ids = mockSale.mock.calls[0][0].items.map((i: { productId: string }) => i.productId);
    expect(ids).toEqual(["p-a", "p-b"]);
    await act(async () =>
      mockSale.mock.calls[0][1].onError({ response: { status: 500, data: {} } }),
    );
    await own(catalog[INSIDE_B]);
    expect(names()).toEqual(["Alpha", "Beta"]);
  });
});
