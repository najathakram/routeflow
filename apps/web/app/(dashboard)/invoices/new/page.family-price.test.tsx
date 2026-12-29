import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent } from "@testing-library/react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import NewInvoicePage from "./page";

/** W-3138: type a price; the form asks once to use it for the other flavors; nothing moves by itself. */

jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
let mockCustomerPrices: Array<Record<string, unknown>> = [];
let mockRead: Record<string, unknown> = {};
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: {
      data: [
        { id: "cust-1", businessName: "Acme Co" },
        { id: "cust-2", businessName: "Beta Co" },
      ],
    },
  }),
  useCustomerPrices: () => ({ data: mockCustomerPrices, refetch: jest.fn(), ...mockRead }),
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
let mockPriceRight = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockPriceRight,
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    post: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

const flavor = (name: string, price = "13.00", o: Record<string, unknown> = {}) => ({
  id: `p-${name}`,
  name,
  variantName: name,
  kind: "VARIANT",
  parentProductId: "fam",
  parent: { id: "fam", name: "Cola" },
  unit: "Box",
  unitsPerBox: 10,
  pricePerUnit: price,
  ...o,
});

type User = ReturnType<typeof userEvent.setup>;
const rates = () => screen.getAllByLabelText("Unit price") as HTMLInputElement[];
const values = () => rates().map((r) => r.value);
const offer = () => screen.queryByRole("button", { name: /^Make / });
let clock = 1_000_000;

async function open(customer = "Acme Co") {
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(customer));
  return user;
}
async function add(user: User, ...names: string[]) {
  for (const name of names) {
    let inputs = screen.getAllByPlaceholderText("Description / product…") as HTMLInputElement[];
    if (inputs[inputs.length - 1].value) {
      await user.click(screen.getByRole("button", { name: /add line item/i }));
      inputs = screen.getAllByPlaceholderText("Description / product…") as HTMLInputElement[];
    }
    const input = inputs[inputs.length - 1];
    await user.click(input);
    await user.type(input, name.toLowerCase().slice(0, 3));
    await user.click(await screen.findByRole("button", { name: new RegExp(`Cola - ${name}`) }));
  }
}
async function type(user: User, row: number, price: string) {
  await user.click(rates()[row]);
  await user.keyboard(price);
  await user.tab();
}
const tap = async (user: User, name: string | RegExp) =>
  user.click(screen.getByRole("button", { name }));

beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
  localStorage.clear();
  mockCustomerPrices = [];
  mockRead = {};
  mockPriceRight = true;
  mockSearchProducts = ["Lime", "Mango", "Peach", "Grape", "Plum", "Kiwi"].map((n) =>
    flavor(n, "12.50"),
  );
  jest.spyOn(Date, "now").mockImplementation(() => clock);
});
const realMatchMedia = window.matchMedia;
afterEach(() => {
  window.matchMedia = realMatchMedia;
  jest.restoreAllMocks();
});

describe("W-3138 New sale: one price for all flavors", () => {
  it("asks on leaving the box, moves nothing by itself, then one tap moves the other flavors", async () => {
    const user = await open();
    await add(user, "Lime", "Mango", "Peach", "Grape", "Plum");
    await user.click(rates()[0]);
    await user.keyboard("12");
    expect(offer()).not.toBeInTheDocument(); // not per key
    await user.tab();
    expect(screen.getByText("The other 4 flavors are still $12.50.")).toBeInTheDocument();
    expect(values()).toEqual(["12.00", "12.50", "12.50", "12.50", "12.50"]);
    await tap(user, "Make the other 4 $12.00");
    expect(values()).toEqual(["12.00", "12.00", "12.00", "12.00", "12.00"]);
    expect(screen.getByText("You set 4 Cola flavors to $12.00.")).toBeInTheDocument();
  });

  it("Undo ignores a double tap, puts the prices back and offers again", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    await tap(user, "Make it $12.00 too");
    await tap(user, /^Undo:/);
    expect(values()).toEqual(["12.00", "12.00"]);
    clock += 700;
    await tap(user, /^Undo:/);
    expect(values()).toEqual(["12.00", "12.50"]);
    expect(screen.getByRole("button", { name: "Make it $12.00 too" })).toBeInTheDocument();
  });

  it("price first, add after: the added flavors are offered and one tap covers all", async () => {
    mockSearchProducts = ["Lime", "Mango", "Peach"].map((n) => flavor(n));
    const user = await open();
    await add(user, "Lime");
    await type(user, 0, "12");
    await add(user, "Mango", "Peach");
    expect(
      screen.getByText("You set $12.00 for this family. 2 flavors are still $13.00."),
    ).toBeInTheDocument();
    await tap(user, "Make the 2 $12.00");
    expect(values()).toEqual(["12.00", "12.00", "12.00"]);
  });

  it("a cleared box then a new price still offers the flavors at the old price", async () => {
    mockSearchProducts = ["Lime", "Mango"].map((n) => flavor(n, "13.50"));
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "13.50");
    await type(user, 1, "13.50");
    await user.clear(rates()[0]);
    await user.tab();
    expect(offer()).not.toBeInTheDocument(); // T is 0
    await type(user, 0, "12");
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00"]);
  });

  it("a special price stays and is named", async () => {
    mockSearchProducts = [
      flavor("Lime"),
      flavor("Mango"),
      flavor("Peach", "13.00", { priceTier2: "9.00" }),
    ];
    mockCustomerPrices = [{ productId: "p-Peach", pricingTier: 2, product: mockSearchProducts[2] }];
    const user = await open();
    await add(user, "Lime", "Mango", "Peach");
    await type(user, 0, "12");
    expect(screen.getByText(/Peach stays at \$9\.00\./)).toBeInTheDocument();
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00", "9.00"]);
  });

  it("another pack size stays, and says so", async () => {
    mockSearchProducts = [
      flavor("Lime"),
      flavor("Mango"),
      flavor("Plum", "25.00", { unitsPerBox: 20 }),
    ];
    const user = await open();
    await add(user, "Lime", "Mango", "Plum");
    await type(user, 0, "12");
    expect(screen.getByText(/The boxes of 20 stay as they are\./)).toBeInTheDocument();
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00", "25.00"]);
  });

  it("no offer for staff without the right to change prices", async () => {
    mockPriceRight = false;
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    expect(offer()).not.toBeInTheDocument();
  });

  it("Enter in the price box asks, and never presses the button", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await user.click(rates()[0]);
    await user.keyboard("12{Enter}{Enter}");
    expect(offer()).toBeInTheDocument();
    expect(offer()).not.toHaveFocus();
    expect(values()).toEqual(["12.00", "12.50"]);
  });

  it("shows nothing between pointer down and pointer up, so the tap lands where it was aimed", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await user.click(rates()[0]);
    await user.keyboard("12");
    const next = screen.getAllByPlaceholderText("Description / product…")[1];
    await user.pointer({ keys: "[MouseLeft>]", target: next });
    await act(() => new Promise((r) => setTimeout(r, 20))); // a finger held down
    expect(offer()).not.toBeInTheDocument();
    await user.pointer({ keys: "[/MouseLeft]", target: next });
    expect(await screen.findByRole("button", { name: "Make it $12.00 too" })).toBeInTheDocument();
    expect(next).toHaveFocus();
  });

  const scanBox = () => screen.getByPlaceholderText(/scan barcode, or type product name/i);
  const press = async (user: User, name: RegExp, key: string) => {
    const button = await screen.findByRole("button", { name });
    act(() => button.focus());
    clock += 700;
    await user.keyboard(key);
    await waitFor(() => expect(scanBox()).toHaveFocus());
  };
  /** A wedge: digits, then Enter, into whatever holds the cursor. */
  const wedge = async (user: User, code = "12345678905") => {
    jest.mocked(apiClient.get).mockImplementation((url: string) => {
      if (url.startsWith("/products/barcode/")) return Promise.reject(new Error("unknown"));
      return Promise.resolve({ data: {} });
    });
    await user.keyboard(`${code}{Enter}`);
    await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith(`/products/barcode/${code}`));
  };

  it.each([
    ["Enter", "{Enter}"],
    ["Space", " "],
  ])(
    "accepting by %s hands the cursor to the scan field: a scan moves no price",
    async (_n, key) => {
      const user = await open();
      await add(user, "Lime", "Mango");
      await type(user, 0, "12");
      await press(user, /^Make /, key);
      await wedge(user);
      expect(values()).toEqual(["12.00", "12.00"]);
      expect(screen.getByText("You set 1 Cola flavor to $12.00.")).toBeInTheDocument();
    },
  );

  it.each([
    ["Enter", "{Enter}"],
    ["Space", " "],
  ])("Undo by %s hands the cursor to the scan field: a scan moves no price", async (_n, key) => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    await tap(user, "Make it $12.00 too");
    await waitFor(() => expect(scanBox()).toHaveFocus()); // the first press's own cursor move
    await press(user, /^Undo:/, key);
    expect(values()).toEqual(["12.00", "12.50"]);
    await wedge(user);
    expect(values()).toEqual(["12.00", "12.50"]);
  });

  it("accept by Enter, then two scans in a row: both looked up, no price moves, Undo not pressed", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    await press(user, /^Make /, "{Enter}");
    clock += 700;
    await wedge(user);
    await wedge(user, "98765432109");
    expect(values()).toEqual(["12.00", "12.00"]);
    expect(screen.getByRole("button", { name: /^Undo:/ })).toBeInTheDocument();
  });

  it("a mouse accept with the cursor put back in a price box: a scan writes no price", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    await user.click(rates()[0]);
    await tap(user, "Make it $12.00 too");
    await waitFor(() => expect(scanBox()).toHaveFocus());
    await wedge(user);
    expect(values()).toEqual(["12.00", "12.00"]);
  });

  it("on a phone no field takes the cursor after a press, so no keyboard rises", async () => {
    window.matchMedia = jest.fn().mockReturnValue({ matches: true }) as never;
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    await user.click(rates()[0]);
    await tap(user, "Make it $12.00 too");
    await act(() => new Promise((r) => setTimeout(r, 60)));
    expect(screen.getByText("You set 1 Cola flavor to $12.00.")).toHaveFocus();
  });

  it("Tab back to Undo, then a scan: it goes to the scan field and Undo is not pressed", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    await press(user, /^Make /, "{Enter}");
    const undo = screen.getByRole("button", { name: /^Undo:/ });
    for (let i = 0; i < 60 && document.activeElement !== undo; i++) await user.tab();
    expect(undo).toHaveFocus();
    clock += 700;
    await wedge(user);
    expect(values()).toEqual(["12.00", "12.00"]);
    expect(screen.getByRole("button", { name: /^Undo:/ })).toBeInTheDocument();
  });

  /** Half-typed text left in the scan box, its list open; then a keyboard press on `name`. */
  const leftover = async (user: User, name: RegExp) => {
    await user.type(scanBox(), "kiw");
    await screen.findByRole("option", { name: /Kiwi/ });
    await press(user, name, "{Enter}");
  };
  const inputs = () => Array.from(document.querySelectorAll("input"), (i) => i.value);

  it.each([
    ["accept", /^Make /],
    ["Undo", /^Undo:/],
  ])("%s by Enter twice with text left in the scan box adds nothing", async (_n, name) => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    if (name.source.includes("Undo")) {
      await tap(user, "Make it $12.00 too");
      await waitFor(() => expect(scanBox()).toHaveFocus()); // the first press's own cursor move
    }
    await leftover(user, name);
    const before = inputs();
    await user.keyboard("{Enter}");
    await act(() => new Promise((r) => setTimeout(r, 60)));
    expect(inputs()).toEqual(before);
  });

  it("a scan after half-typed text reads only the scanned code", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    await leftover(user, /^Make /);
    await wedge(user);
  });

  it("accept and Undo take the cursor to the scan field without scrolling the page", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    for (const name of [/^Make /, /^Undo:/]) {
      act(() => scanBox().blur());
      const focus = jest.spyOn(scanBox(), "focus");
      clock += 700;
      await tap(user, name);
      await waitFor(() => expect(scanBox()).toHaveFocus());
      expect(focus.mock.calls).toEqual([[{ preventScroll: true }]]);
      focus.mockRestore();
    }
  });

  it("after a press the sentence is brought into view, clear of the bar, without moving focus", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    const shown = jest.mocked(Element.prototype.scrollIntoView);
    for (const name of [/^Make /, /^Undo:/]) {
      shown.mockClear();
      clock += 700;
      await tap(user, name);
      const sentence = () => screen.getByRole("button", { name: /^(Make|Undo:)/ }).parentElement;
      await waitFor(() => expect(shown.mock.contexts).toContain(sentence()));
      expect(shown.mock.calls[shown.mock.contexts.indexOf(sentence()!)]).toEqual([
        { block: "nearest" },
      ]);
      expect(scanBox()).toHaveFocus();
    }
  });

  it("after a keyboard accept, Tab reaches Undo and a held Enter there is stopped", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    await press(user, /^Make /, "{Enter}");
    const undo = screen.getByRole("button", { name: /^Undo:/ });
    for (let i = 0; i < 60 && document.activeElement !== undo; i++) await user.tab();
    expect(undo).toHaveFocus();
    expect(fireEvent.keyDown(undo, { key: "Enter", repeat: true })).toBe(false); // no click follows
  });

  it("after Undo of a second change the cursor stays on the sentence", async () => {
    window.matchMedia = jest.fn().mockReturnValue({ matches: true }) as never;
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    const arrived = (text: string) => waitFor(() => expect(screen.getByText(text)).toHaveFocus());
    await tap(user, "Make it $12.00 too");
    await arrived("You set 1 Cola flavor to $12.00.");
    clock += 700;
    await type(user, 0, "11");
    await tap(user, "Make it $11.00 too");
    await arrived("You set 1 Cola flavor to $11.00.");
    clock += 700;
    await tap(user, /^Undo:/);
    await arrived("The other flavor is still $12.00.");
  });

  it("a customer change keeps the typed prices and says which", async () => {
    const user = await open();
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    await tap(user, "Make it $12.00 too");
    await user.click(screen.getByTitle("Remove customer"));
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Beta Co"));
    await waitFor(() => expect(screen.getByText("2 flavors keep $12.00.")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /^Undo:/ })).not.toBeInTheDocument();
  });

  it("offers nothing while the customer's prices could not be read", async () => {
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    await add(user, "Lime", "Mango");
    mockRead = { data: undefined, isError: true, error: { response: { status: 500 } } };
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
    await type(user, 0, "12");
    expect(offer()).not.toBeInTheDocument();
  });

  it("keeps Undo, and it works, after the typed line is removed", async () => {
    const user = await open();
    await add(user, "Lime", "Mango", "Peach");
    await type(user, 0, "12");
    await tap(user, "Make the other 2 $12.00");
    clock += 700;
    await user.click(screen.getAllByRole("button", { name: /^remove (line|cola|item)/i })[0]);
    await tap(user, /^Undo:/);
    expect(values()).toEqual(["12.50", "12.50"]);
  });

  /** 12.50 to 12.37 on two flavors. */
  async function changed() {
    const user = await open();
    await add(user, "Lime", "Mango", "Peach");
    await type(user, 0, "12.37");
    await tap(user, "Make the other 2 $12.37");
    clock += 700;
    return user;
  }

  it("a scanned flavor brings its offer beside the Undo, and Undo leaves the new line", async () => {
    const user = await changed();
    await add(user, "Kiwi");
    expect(screen.getByText(/1 flavor is still \$12\.50\./)).toBeInTheDocument();
    expect(offer()).toBeInTheDocument();
    await tap(user, /^Undo:/);
    expect(values()).toEqual(["12.37", "12.50", "12.50", "12.50"]);
  });

  it("Undo goes back one family change: only the last one", async () => {
    const user = await changed();
    await add(user, "Kiwi");
    await tap(user, "Make it $12.37 too");
    clock += 700;
    await tap(user, /^Undo:/);
    expect(values()).toEqual(["12.37", "12.37", "12.37", "12.50"]);
  });

  it("a price typed by hand keeps the Undo and stays", async () => {
    const user = await changed();
    await type(user, 1, "11");
    await tap(user, /^Undo:/);
    expect(values()).toEqual(["12.37", "11.00", "12.50"]);
  });

  it("an added special flavor: a double tap never moves the family to its price", async () => {
    mockSearchProducts = [
      flavor("Lime"),
      flavor("Mango"),
      flavor("Peach", "13.00", { priceTier2: "9.00" }),
    ];
    mockCustomerPrices = [{ productId: "p-Peach", pricingTier: 2, product: mockSearchProducts[2] }];
    const user = await open();
    await add(user, "Lime");
    await type(user, 0, "12");
    await add(user, "Mango", "Peach");
    await user.dblClick(screen.getByRole("button", { name: "Make it $12.00 too" }));
    clock += 700;
    expect(values()).toEqual(["12.00", "12.00", "9.00"]);
    expect(offer()).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Undo:/ })).toBeInTheDocument();
  });

  it("an added special flavor: one press moves Mango and offers no special price", async () => {
    mockSearchProducts = [
      flavor("Lime"),
      flavor("Mango"),
      flavor("Peach", "13.00", { priceTier2: "9.00" }),
    ];
    mockCustomerPrices = [{ productId: "p-Peach", pricingTier: 2, product: mockSearchProducts[2] }];
    const user = await open();
    await add(user, "Lime");
    await type(user, 0, "12");
    await add(user, "Mango", "Peach");
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00", "9.00"]);
    expect(offer()).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Undo:/ })).toBeInTheDocument();
  });

  it("a held Tab passes the button, a held Space does not press it; the new offer is above Undo", async () => {
    const user = await changed();
    await add(user, "Kiwi");
    const undo = screen.getByRole("button", { name: /^Undo:/ });
    expect(fireEvent.keyDown(undo, { key: "Tab", repeat: true })).toBe(true);
    expect(fireEvent.keyDown(undo, { key: " ", repeat: true })).toBe(false);
    expect(offer()!.compareDocumentPosition(undo)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  it("says what was set and what comes back, with commas; a keyboard Undo goes to the scan field", async () => {
    mockSearchProducts = ["Lime", "Mango", "Peach"].map((n) => flavor(n, "1250.00"));
    const user = await open();
    await add(user, "Lime", "Mango", "Peach");
    await type(user, 0, "1199.50");
    await tap(user, "Make the other 2 $1,199.50");
    expect(screen.getByText("You set 2 Cola flavors to $1,199.50.")).toBeInTheDocument();
    const undo = screen.getByRole("button", { name: "Undo: back to $1,250.00" });
    // the first press's own cursor move (30 ms) is over
    await waitFor(() => expect(scanBox()).toHaveFocus());
    clock += 700;
    act(() => undo.focus());
    await user.keyboard("{Enter}");
    expect(values()).toEqual(["1199.50", "1250.00", "1250.00"]);
    await waitFor(() => expect(scanBox()).toHaveFocus());
  });

  it("lines first, tap, then the first customer: Undo is gone, never back to list price", async () => {
    mockSearchProducts = ["Lime", "Mango"].map((n) => flavor(n, "13.00", { priceTier2: "11.75" }));
    const user = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await user.click(await screen.findByRole("button", { name: /^new invoice/i }));
    await add(user, "Lime", "Mango");
    await type(user, 0, "12");
    await tap(user, "Make it $12.00 too");
    mockCustomerPrices = mockSearchProducts.map((p) => ({
      productId: p.id,
      pricingTier: 2,
      product: p,
    }));
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Co"));
    expect(screen.queryByRole("button", { name: /^Undo:/ })).not.toBeInTheDocument();
    expect(values()).toEqual(["12.00", "12.00"]);
  });
});
