import * as React from "react";
import { normalizeScanCode } from "@routeflow/scanning";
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
/** The server's lookup: any form of the code (leading zeros ignored, last digit dropped), closest first. */
function mockLookup(code: string): Promise<unknown> {
  const stored = normalizeScanCode(code).find((c) => catalog[c]);
  return stored
    ? Promise.resolve({ data: { barcode: stored, ...catalog[stored] } })
    : Promise.reject({ response: { status: 404 } });
}
const mockGet = jest.fn((url: string) => {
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
    await user.keyboard("9");
    await release(product);
    expect(price().value).toBe("9");
    expect(price()).toHaveFocus();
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

  it("keeps the family price Undo and offers nothing at the barcode", async () => {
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
    await user.click(screen.getByRole("button", { name: /^Undo: back to \$13/ }));
    expect(price(1).value).toBe("13.00");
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
