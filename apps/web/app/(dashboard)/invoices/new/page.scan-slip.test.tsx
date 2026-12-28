import * as React from "react";
import { normalizeScanCode } from "@routeflow/scanning";
import userEvent from "@testing-library/user-event";
import {
  act,
  cleanup,
  fireEvent,
  renderWithProviders,
  screen,
  waitFor,
  within,
} from "@/test-utils/render";
import NewInvoicePage from "./page";

/** W-3205: a barcode scanned into a number box of a line is said under that line. The page itself is as it was. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: {
      data: [{ id: "cust-1", businessName: "Acme Co" }],
    },
  }),
  useCustomerPrices: () => ({ data: [] }),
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
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useCreateInvoice: () => ({ mutate: jest.fn(), isPending: false }),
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

const A = "1000000000009";
const B = "012345678905";
const UPC = "614141000036";
const EAN = "4006381333931";
const CASE = "2000000000024";
const catalog: Record<string, Record<string, unknown>> = {
  [A]: { id: "p-a", name: "Alpha", pricePerUnit: "4.00" },
  [B]: { id: "p-b", name: "Beta", pricePerUnit: "7.00" },
  [UPC]: { id: "p-u", name: "Upc", pricePerUnit: "6.50" },
  [CASE]: {
    id: "p-c",
    name: "Case",
    pricePerUnit: "60.00",
    unitsPerBox: 24,
    scanMatch: { levels: ["BOX"] },
  },
};
/** The server's lookup: any form of the code (leading zeros ignored), closest first. */
function mockLookup(code: string): Promise<unknown> {
  const stored = normalizeScanCode(code).find((c) => catalog[c]);
  return stored
    ? Promise.resolve({ data: { barcode: stored, ...catalog[stored] } })
    : Promise.reject({ response: { status: 404 } });
}
/** Selling units on. */
let mockUnits = false;
const mockGet = jest.fn((url: string): Promise<unknown> => {
  if (url === "/billing/subscription" && mockUnits)
    return Promise.resolve({ data: { flags: ["flag.units_v1"] } });
  if (!url.startsWith("/products/barcode/")) return Promise.resolve({ data: {} });
  return mockLookup(url.split("/").pop()!);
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
const nap = (ms = 30) => act(async () => void (await new Promise((done) => setTimeout(done, ms))));
const WORDS = /^It looks like a barcode was scanned into /;
const slip = () => screen.queryByText(WORDS);
/** The products of the lines that have the words. */
const under = () =>
  screen.queryAllByText(WORDS).map((words) => {
    const row = within(words.parentElement!);
    return (row.queryByPlaceholderText("Description / product…") as HTMLInputElement)?.value;
  });
const add = (user: User, code: string) => user.type(bar(), `${code}{Enter}`);

/** An invoice for Acme Co with Alpha, then a line for each other code. */
async function open(...more: string[]) {
  return start(/^new invoice/i, A, ...more);
}
async function start(basis: RegExp, ...codes: string[]) {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: basis }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText("Acme Co"));
  for (const code of codes) {
    await add(user, code);
    await screen.findByDisplayValue(catalog[code].name as string);
  }
  return user;
}
/** Click into Alpha's price, or another box, and type. */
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
beforeEach(() => {
  jest.clearAllMocks();
  localStorage.clear();
  mockUnits = false;
  mockRole = undefined;
  Element.prototype.scrollIntoView = jest.fn();
});

const qty = () => screen.getByLabelText("Qty");
const pieces = () => screen.getByTitle("Extra pieces");
const packs = () => pieces().parentElement!.querySelector("input")!;

describe("W-3205 a barcode scanned into a number box of a line is said, and nothing else changes", () => {
  it.each([
    ["1", `${B}{Enter}`, "Alpha 12345678905 x 1"],
    ["2", `3.45${B}{Tab}`, "Alpha 3.45 x 1"],
    ["3", `5.4${UPC}{Enter}`, "Alpha 5.46 x 1"],
    ["4", "5.45678905{Enter}", "Alpha 5.45 x 1"],
  ])("%s: %s in the price", async (_, keys, line) => {
    const user = await open();
    await scan(user, keys);
    const said = slip()?.textContent;
    expect(await sent(user)).toEqual([line]);
    expect(said).toBe(
      "It looks like a barcode was scanned into this line. Check its price and count. To add a product, scan it in the scan field.",
    );
  });

  it.each([
    ["count", A, qty, "Alpha 4 x 12345678905"],
    ["pack", CASE, packs, `Case 60 x ${12345678905 * 24}`],
    ["pieces", CASE, pieces, `Case 60 x ${24 + 12345678905}`],
  ])("5: in the %s box", async (_, on, box, line) => {
    const user = await start(/^new invoice/i, on);
    await scan(user, `${B}{Enter}`, box());
    const said = slip();
    expect(await sent(user)).toEqual([line]);
    expect(said).not.toBeNull();
  });

  it.each([false, true])("12: it stays when the box is left, selling units on: %s", async (on) => {
    mockUnits = on;
    if (on) mockRole = "OPERATOR";
    const user = await open();
    await scan(user, `${B}{Enter}`);
    await nap(300);
    expect(document.body).toHaveFocus();
    expect(price().value).toBe("12345678905.00");
    expect(slip()).not.toBeNull();
  });

  it("11: it stands in the line itself, takes no Tab stop, and a click on it does nothing", async () => {
    const user = await open(UPC);
    await scan(user, `${B}{Enter}`);
    expect(under()).toEqual(["Alpha"]);
    expect(slip()!.querySelector("a, button, input, [tabindex]")).toBeNull();
    expect(slip()).not.toHaveAttribute("tabindex");
    await user.click(slip()!);
    await nap();
    expect(document.body).toHaveFocus();
    expect(under()).toEqual(["Alpha"]);
    expect(await sent(user)).toEqual(["Alpha 12345678905 x 1", "Upc 6.5 x 1"]);
  });

  it("10: Tab walks as on a page that never said it", async () => {
    /** Where 12 Tabs lead after `keys` in Alpha's price. */
    async function walk(keys: string) {
      const user = await open(B);
      await scan(user, keys);
      const said = !!slip();
      const stops: unknown[] = [];
      const at = () =>
        [...document.querySelectorAll("a, button, input, select, textarea, [tabindex]")].indexOf(
          document.activeElement!,
        );
      for (let n = 0; n <= 12; n++) {
        stops.push([at(), document.activeElement!.getAttribute("aria-label")]);
        await user.tab();
      }
      cleanup();
      localStorage.clear();
      return { said, stops };
    }
    const plain = await walk("3.45{Tab}");
    const scanned = await walk(`3.45${EAN}{Tab}`);
    expect(scanned.stops).toEqual(plain.stops);
    expect(plain.said).toBe(false);
    expect(scanned.said).toBe(true);
  });

  it("10: after a scan and Tab, 4 Tabs and 6 set Beta's price", async () => {
    const user = await open(B);
    await scan(user, `3.45${EAN}{Tab}`);
    for (let n = 0; n < 4; n++) await user.tab();
    await user.keyboard("6{Tab}");
    expect(await sent(user)).toEqual(["Alpha 3.45 x 1", "Beta 6 x 1"]);
  });
});

describe("W-3205 any scanner", () => {
  it("13: no Enter and no Tab at the end", async () => {
    const user = await open();
    await scan(user, `3.45${B}`);
    const said = slip();
    expect(await sent(user)).toEqual(["Alpha 3.45 x 1"]);
    expect(said).not.toBeNull();
  });

  it.each([
    ["over 4.00", "", "012345678905", "Alpha 12345678905 x 1"],
    ["behind 3.45", "3.45", "3.45", "Alpha 3.45 x 1"],
  ])("14: the whole code at once, %s", async (_, before, holds, line) => {
    const user = await open();
    await scan(user, before || "{Shift}");
    fireEvent.input(price(), { target: { value: before + B }, data: B });
    await nap();
    const said = slip();
    expect(price().value).toBe(holds);
    expect(await sent(user)).toEqual([line]);
    expect(said).not.toBeNull();
  });

  it.each(["", "{Enter}"])("15: a second between the keys, then '%s'", async (end) => {
    const user = await open();
    await user.click(price());
    jest.useFakeTimers();
    try {
      const slow = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
      for (const digit of B) {
        await slow.keyboard(digit);
        act(() => void jest.advanceTimersByTime(1000));
      }
      if (end) await slow.keyboard(end);
    } finally {
      jest.useRealTimers();
    }
    await nap();
    expect(slip()).not.toBeNull();
  });

  it("16: a count typed over the old one starts again", async () => {
    const user = await open();
    await scan(user, "1200", qty());
    await user.click(document.body);
    await scan(user, "1250{Enter}", qty());
    expect(slip()).toBeNull();
    expect(await sent(user)).toEqual(["Alpha 4 x 1250"]);
  });

  it("22: the words come into view once, not under a finger, and the cursor stays", async () => {
    const user = await open();
    const reveal = Element.prototype.scrollIntoView as jest.Mock;
    const shown = () => reveal.mock.calls.filter((_, n) => reveal.mock.contexts[n] === slip());
    await user.click(price());
    fireEvent.pointerDown(document.body);
    await user.keyboard(B);
    await nap();
    expect(slip()).toBeNull();
    fireEvent.pointerUp(document.body);
    await nap();
    expect(shown()).toEqual([[{ block: "nearest" }]]);
    await user.keyboard("7");
    await nap();
    expect(shown()).toHaveLength(1);
    expect(price()).toHaveFocus();
  });

  it("20: a code in the count of a blank line", async () => {
    const user = await open();
    await user.click(screen.getByRole("button", { name: "Add line item" }));
    await scan(user, `${B}{Enter}`, screen.getAllByLabelText("Qty")[1]);
    expect(under()).toEqual([""]);
  });
});

describe("W-3205 the words belong to their line", () => {
  it("17: a scan into two lines, then one price typed again", async () => {
    const user = await open(UPC);
    await scan(user, `${B}{Enter}`);
    await scan(user, `${B}{Enter}`, price(1));
    expect(under()).toEqual(["Alpha", "Upc"]);
    await scan(user, "4");
    expect(under()).toEqual(["Upc"]);
  });

  it("18: a count typed, then a reason, in another line leaves them", async () => {
    const user = await open(UPC);
    await scan(user, `${B}{Enter}`);
    await scan(user, "3{Enter}", screen.getAllByLabelText("Qty")[1]);
    expect(under()).toEqual(["Alpha"]);
    await scan(user, "6", price(1));
    await user.click(screen.getByRole("button", { name: "Add a reason, Upc" }));
    await user.keyboard("dented");
    await nap();
    expect(under()).toEqual(["Alpha"]);
  });

  it("19: beside a line that can't be sold", async () => {
    const user = await open(UPC);
    await scan(user, "0{Tab}", screen.getAllByLabelText("Qty")[1]);
    await scan(user, `3.45${B}{Enter}`);
    expect(under()).toEqual(["Alpha"]);
    expect(screen.getByText(/^Enter a quantity of 1 or more/)).toBeInTheDocument();
  });
});

describe("W-3205 the words go when a line changes", () => {
  const said = async (...more: string[]) => {
    const user = await open(...more);
    await scan(user, `${B}{Enter}`);
    expect(slip()).not.toBeNull();
    return user;
  };

  it("6: the price typed again, then the product scanned in the scan field", async () => {
    const user = await said();
    await scan(user, "4");
    expect(slip()).toBeNull();
    await add(user, B);
    await screen.findByDisplayValue("Beta");
    await nap();
    expect(slip()).toBeNull();
    expect(screen.getAllByText("$11.00").length).toBeGreaterThan(0);
    expect(await sent(user)).toEqual(["Alpha 4 x 1", "Beta 7 x 1"]);
  });

  it("21: not under a press", async () => {
    const user = await said();
    let answer = () => {};
    mockGet.mockImplementationOnce(
      () => new Promise((done) => (answer = () => void mockLookup(B).then(done))),
    );
    await add(user, B);
    await user.pointer({ keys: "[MouseLeft>]", target: document.body });
    answer();
    await screen.findByDisplayValue("Beta");
    await nap();
    expect(slip()).not.toBeNull();
    await user.pointer("[/MouseLeft]");
    await nap();
    expect(slip()).toBeNull();
  });

  it("a key that changes nothing does not keep them through the next scan", async () => {
    const user = await said(CASE);
    await scan(user, "1", packs()); // over the 1 that is there
    expect(slip()).not.toBeNull();
    await add(user, CASE);
    await nap();
    expect(packs()).toHaveValue(2);
    expect(slip()).toBeNull();
  });

  it("7: the product scanned in the scan field first", async () => {
    const user = await said();
    await add(user, B);
    await screen.findByDisplayValue("Beta");
    await nap();
    expect(slip()).toBeNull();
    expect(await sent(user)).toEqual(["Alpha 12345678905 x 1", "Beta 7 x 1"]);
  });

  it("8: the line removed", async () => {
    const user = await said(UPC);
    await user.click(screen.getAllByTitle("Remove item")[0]);
    await nap();
    expect(slip()).toBeNull();
    expect(await sent(user)).toEqual(["Upc 6.5 x 1"]);
  });
});

describe("W-3205 9: nothing is said for", () => {
  it.each(["9.25", "999999.99", "1000000", "678905", "AB-12"])("the price %s", async (keys) => {
    const user = await open();
    await scan(user, `${keys}{Enter}`);
    expect(slip()).toBeNull();
    expect(await sent(user)).toEqual([`Alpha ${parseFloat(keys.replace(/[^\d.]/g, ""))} x 1`]);
  });

  it("the count 100000", async () => {
    const user = await open();
    await scan(user, "100000{Enter}", qty());
    expect(slip()).toBeNull();
    expect(await sent(user)).toEqual(["Alpha 4 x 100000"]);
  });

  it("a code typed into the line's product name", async () => {
    const user = await open();
    await scan(user, `${B}{Tab}`, screen.getByDisplayValue("Alpha"));
    expect(slip()).toBeNull();
  });

  it("a fee or correction", async () => {
    const user = await start(/^fee or correction \(no products\)$/i, A);
    await scan(user, `${B}{Enter}`);
    expect(price().value).toBe("12345678905.00");
    expect(slip()).toBeNull();
  });
});
