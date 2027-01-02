import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import EditInvoicePage from "./page";

/** W-3138: type a price on Edit invoice; one question for the other flavors; the save carries only that. */

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
let mockInvoice: Record<string, unknown>;
/** What a colleague saved meanwhile: the page reads it at the next re-read. */
let mockFresh: Record<string, unknown> | undefined;
const mockUpdate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({
    data: mockInvoice,
    isLoading: false,
    isError: false,
    refetch: async () => ({ data: (mockInvoice = mockFresh ?? mockInvoice), isError: false }),
  }),
  useUpdateInvoice: () => ({ mutate: mockUpdate, mutateAsync: jest.fn(), isPending: false }),
  useVoidInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useVoidSale: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
const mockPreview = jest.fn();
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({ mutate: mockPreview, isPending: false }),
}));
/** Units on: every product is also sold by a Case of 12. */
let mockUnits = false;
let mockCatalog: Array<{ id: string }> = [];
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => mockUnits,
  useUnitsFlag: () => ({ enabled: mockUnits, isLoading: false, isError: false }),
  useProductUnits: () => ({
    data: mockUnits
      ? [{ id: "u-case", label: "Case", factorToBase: 12, price: 30, sortOrder: 0 }]
      : undefined,
    isLoading: false,
    isError: false,
  }),
}));
let mockPrices: Record<string, unknown>;
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: { id: "c1", businessName: "Acme Co" }, isLoading: false }),
  useCustomerPrices: () => mockPrices,
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: (ids: string[]) => ({
    data: mockUnits
      ? ids.map((id) => ({
          id,
          name: id.slice(2),
          pricePerUnit: 13,
          parentProductId: "fam",
          parent: { id: "fam", name: "Cola" },
        }))
      : mockCatalog.filter((p) => ids.includes(p.id)),
  }),
  useProducts: () => ({ data: { data: mockCatalog } }),
}));
let mockRight = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockRight,
}));
/** Staff who may change an invoice and its prices, and never read an order. */
let mockLimited = false;
jest.mock("@/lib/staff-access", () => ({
  ...jest.requireActual("@/lib/staff-access"),
  useStaffAccess: () => ({ limited: mockLimited, pricesOpen: mockLimited }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(async () => ({ data: {} })), post: jest.fn() },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

/** A stored box line of 10, two boxes, unless `over` says otherwise. */
const line = (name: string, unitPrice = 13, over: Record<string, unknown> = {}) => ({
  id: `li-${name}`,
  orderItemId: `oi-${name}`,
  productId: `p-${name}`,
  description: name,
  qty: 20,
  boxes: 2,
  pieces: 0,
  unitsPerBox: 10,
  unitPrice,
  discount: 0,
  taxRate: 0,
  priceType: "STANDARD",
  product: {
    id: `p-${name}`,
    name,
    unit: "Box",
    unitsPerBox: 10,
    parentProductId: "fam",
    parent: { id: "fam", name: "Cola" },
  },
  ...over,
});
const cases = (name: string, factor: number) =>
  line(name, 13, { unitLabel: "Case", qty: factor, boxes: 1, unitsPerBox: factor });
const piece = (name: string) =>
  line(name, 13, { qty: 4, boxes: null, pieces: null, unitsPerBox: null });
/** Stored as a plain count of boxes: no box and piece split, its size only on the row (B683). */
const counted = (name: string, size: number, unitPrice: number) =>
  line(name, unitPrice, {
    qty: 2,
    boxes: null,
    pieces: null,
    unitsPerBox: size,
    product: { ...line(name).product, unitsPerBox: size },
  });
const invoice = (items: unknown[], over: Record<string, unknown> = {}) => ({
  id: "inv-1",
  invoiceNumber: "INV-0001",
  customerId: "c1",
  status: "DRAFT",
  issueDate: "2026-12-20T00:00:00.000Z",
  dueDate: "2027-01-19T00:00:00.000Z",
  updatedAt: "2026-12-21T10:00:00.000Z",
  discount: 0,
  shippingFee: 0,
  items,
  payments: [],
  ...over,
});

/** The draft of an order not delivered: the only draft here whose unit lines can be edited. */
const mirrored = {
  orderId: "o1",
  order: { status: "PENDING", orderNumber: "1042" },
  pendingMirror: true,
  editAction: "EDIT_ORDER",
  linesEditableBeforeDelivery: true,
};

let clock = 1_000_000;
beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
  mockUpdate.mockReset();
  mockPrices = { data: [], isLoading: false };
  mockRight = true;
  mockLimited = false;
  mockUnits = false;
  mockCatalog = [];
  mockFresh = undefined;
  mockPreview.mockReset();
  jest.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

async function open(items: unknown[], over: Record<string, unknown> = {}) {
  mockInvoice = invoice(items, over);
  const user = userEvent.setup();
  renderWithProviders(<EditInvoicePage />);
  await screen.findAllByLabelText("Unit price");
  return user;
}
type User = ReturnType<typeof userEvent.setup>;
const rates = () => screen.getAllByLabelText("Unit price") as HTMLInputElement[];
const values = () => rates().map((r) => r.value);
async function type(user: User, row: number, price: string) {
  await user.click(rates()[row]);
  await user.keyboard(price);
  await user.tab();
  await act(() => new Promise((r) => setTimeout(r, 0)));
}
const offer = () => screen.queryByRole("button", { name: /^Make / });
/** Press, then wait for the cursor to reach the sentence, so no key can run ahead of it. */
const tap = async (user: User, name: string | RegExp) => {
  clock += 700;
  const button = screen.getByRole("button", { name });
  const sentence = button.parentElement!.querySelector("[role=status]");
  await user.click(button);
  await waitFor(() => expect(sentence).toHaveFocus());
};
const save = async (user: User) => {
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  return mockUpdate.mock.calls.at(-1)![0];
};
const reasons = () => screen.queryAllByRole("button", { name: /^Add a reason/ }).length;

it("one question, one tap: the six flavors are saved at the new price and nothing else changes", async () => {
  const user = await open([
    line("Lime"),
    line("Mango", 13, { taxRate: 0.08, discount: 1 }),
    line("Peach", 13, { promoFreeUnits: 1 }),
    line("Grape"),
    line("Plum"),
    line("Kiwi"),
  ]);
  const before = await save(user);
  await type(user, 0, "12");
  expect(values().slice(1)).toEqual(Array(5).fill("13.00")); // nothing moves by itself
  expect(screen.getByText("The other 5 flavors are still $13.00.")).toBeInTheDocument();
  await tap(user, "Make the other 5 $12.00");
  expect(values()).toEqual(Array(6).fill("12.00"));
  expect(await save(user)).toEqual({
    ...before,
    items: before.items.map((i: object) => ({ ...i, unitPrice: 12 })),
  });
});

it("the customer's own price and a price typed earlier stay, and are named", async () => {
  mockPrices = { data: [{ productId: "p-Peach", pricingTier: 2 }], isLoading: false };
  const user = await open([
    line("Lime"),
    line("Mango"),
    line("Peach", 9),
    line("Grape", 11, { priceType: "MANUAL" }),
  ]);
  await type(user, 0, "12");
  expect(screen.getByText(/2 flavors keep their own prices\./)).toBeInTheDocument();
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12.00", "12.00", "9.00", "11.00"]);
});

it("a Case of 4 stays when a Case of 2 changes", async () => {
  const user = await open([cases("Lime", 2), cases("Mango", 2), cases("Peach", 4)], mirrored);
  await type(user, 0, "12");
  expect(screen.getByText(/The cases stay as they are\./)).toBeInTheDocument();
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12.00", "12.00", "13.00"]);
});

const sale = { status: "SENT", orderId: "o1", issuedEditOn: true, editAction: "EDIT" };
/** The unit and price of every line the last Save sent. */
const sent = async (user: User) => {
  await user.click(screen.getByRole("button", { name: /save changes/i }));
  return (mockPreview.mock.calls.at(-1) ?? mockUpdate.mock.calls.at(-1))![0].items.map(
    (i: { unitLabel?: string; unitPrice: number }) => [i.unitLabel || "", i.unitPrice],
  );
};

const said = () => screen.getAllByRole("status").map((el) => el.textContent);

describe.each([
  ["a draft", {}],
  ["a sent sale", sale],
])("lines stored as a count of boxes, on %s", (_, over) => {
  it("a price never crosses from a box of 10 to a box of 20", async () => {
    const user = await open([counted("Lime", 10, 13), counted("Mango", 20, 26)], over);
    await type(user, 0, "12");
    expect(offer()).not.toBeInTheDocument();
    expect(await sent(user)).toEqual([
      ["", 12],
      ["", 26],
    ]);
  });

  it("names each flavor that can't take the price, in the question and beside the Undo", async () => {
    const user = await open(
      [
        line("Lime"),
        line("Mango"),
        line("Peach", 13, { pieces: 5, unitsPerBox: null }), // its pack size can't be read
        piece("Grape"),
        line("Plum"),
      ],
      { ...over, creditedLineIds: ["li-Plum"] },
    );
    await type(user, 0, "12");
    const why =
      " Peach can't be changed here, so it stays at $13.00." +
      " Grape has no box size here, so it stays at $13.00." +
      " Plum was credited or returned, so it stays at $13.00.";
    expect(said()).toContain(`One other flavor is still $13.00.${why}`);
    await tap(user, "Make it $12.00 too");
    expect(said()).toContain(`You set 1 Cola flavor to $12.00.${why}`);
  });

  it("the same size is asked, stored with a split or without; the other size is named", async () => {
    const user = await open(
      [counted("Lime", 10, 13), counted("Mango", 10, 13), line("Peach"), counted("Grape", 20, 26)],
      over,
    );
    await type(user, 0, "12");
    expect(screen.getByText(/The boxes of 20 stay as they are\./)).toBeInTheDocument();
    await tap(user, "Make the other 2 $12.00");
    expect(await sent(user)).toEqual([
      ["", 12],
      ["", 12],
      ["", 12],
      ["", 26],
    ]);
  });
});

it.each([
  ["a draft", {}],
  ["a sent invoice", { ...sale, orderId: undefined }],
  ["a sent sale", sale],
])("a returned or credited line on %s is not asked and does not ask", async (_, over) => {
  const user = await open([line("Lime"), line("Mango"), line("Peach")], {
    ...over,
    creditedLineIds: ["li-Mango"],
  });
  await type(user, 1, "12");
  expect(offer()).not.toBeInTheDocument();
  await type(user, 0, "11");
  expect(
    screen.getByText(
      "One other flavor is still $13.00. Mango was credited or returned, so it stays at $12.00.",
    ),
  ).toBeInTheDocument();
  await tap(user, "Make it $11.00 too");
  expect(values()).toEqual(["11.00", "12.00", "11.00"]);
});

it.each([
  ["a draft", {}],
  ["a sent sale", sale],
])(
  "a price set on Adjust prices keeps no mark, so on %s it stays and is named",
  async (_, over) => {
    const user = await open([line("Lime"), line("Mango"), line("Grape", 11)], over);
    await type(user, 0, "12");
    expect(
      screen.getByText("One other flavor is still $13.00, and Grape stays at $11.00."),
    ).toBeInTheDocument();
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00", "11.00"]);
  },
);

it("a promo price stays and is named", async () => {
  const user = await open([line("Lime"), line("Mango"), line("Peach", 9, { priceType: "PROMO" })]);
  await type(user, 0, "12");
  expect(screen.getByText(/Peach stays at \$9\.00\./)).toBeInTheDocument();
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12.00", "12.00", "9.00"]);
});

// W-3647: a discount nobody touched gives way at 0.00; the server takes it back when the amount goes up
it("a discount over the new total: the price saves with it, and Undo saves the old price", async () => {
  const user = await open([line("Lime"), line("Mango", 13, { discount: 25 })]);
  await type(user, 0, "12");
  const without = await save(user);
  expect(without.items[1]).toMatchObject({ unitPrice: 13, discount: 25 });
  await tap(user, "Make it $12.00 too");
  expect((await save(user)).items[1]).toMatchObject({ unitPrice: 12, discount: 25 });
  expect(screen.queryByText("Line discount cannot exceed the line total.")).toBeNull();
  await tap(user, /^Undo:/);
  expect(await save(user)).toEqual(without);
  expect(mockUpdate).toHaveBeenCalledTimes(3);
});

/** Undo knows only this page's old prices, so it ends when the page reads the invoice again. */
describe("a colleague saved in between", () => {
  const stale = { response: { status: 409, data: { code: "INVOICE_STALE" } } };
  const newer = (mango: number, over = {}) =>
    invoice([line("Lime"), line("Mango", mango)], {
      ...over,
      updatedAt: "2026-12-21T11:00:00.000Z",
    });

  it("a sent sale: no Undo over their price, and a second save sends the same", async () => {
    const user = await open([line("Lime"), line("Mango")], sale);
    await type(user, 0, "12");
    await tap(user, "Make it $12.00 too");
    mockFresh = newer(14, sale);
    mockPreview.mockImplementationOnce((_dto, o) => o.onError(stale));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await screen.findByText(/Mango changed while you were editing\. Yours is kept\./);
    expect(screen.queryByRole("button", { name: /^Undo:/ })).not.toBeInTheDocument();
    const kept = [
      ["", 12],
      ["", 12],
    ];
    expect(await sent(user)).toEqual(kept);
    expect(await sent(user)).toEqual(kept);
  });

  it("a draft: after Reload there is no Undo over their price and no old question", async () => {
    const user = await open([line("Lime"), line("Mango"), line("Peach")]);
    await type(user, 0, "12");
    await tap(user, "Make the other 2 $12.00");
    mockUpdate.mockImplementationOnce((_dto, o) => o.onError(stale));
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    mockInvoice = invoice([line("Lime", 12), line("Mango", 12), line("Peach")], {
      updatedAt: "2026-12-21T11:00:00.000Z",
    });
    await user.click(await screen.findByRole("button", { name: /reload/i }));
    await waitFor(() => expect(values()).toEqual(["12.00", "12.00", "13.00"]));
    expect(screen.queryByRole("button", { name: /^(Undo|Make)/ })).not.toBeInTheDocument();
  });
});

it("a line sold by the piece stays when the box price changes", async () => {
  const user = await open([line("Lime"), line("Mango"), piece("Peach")]);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12.00", "12.00", "13.00"]);
});

it("Undo, then Save: the body of a save without the tap, and its reason link is gone", async () => {
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, 0, "12");
  const without = await save(user);
  expect(reasons()).toBe(1);
  await tap(user, "Make it $12.00 too");
  expect(reasons()).toBe(2);
  await tap(user, /^Undo:/);
  expect(reasons()).toBe(1);
  expect(await save(user)).toEqual(without);
});

it("Undo leaves a price typed after the tap, and a line removed after it stays removed", async () => {
  const user = await open([line("Lime"), line("Mango"), line("Peach"), line("Grape")]);
  await type(user, 0, "12");
  await tap(user, "Make the other 3 $12.00");
  await type(user, 1, "12.5");
  await user.click(screen.getAllByRole("button", { name: "Remove line" })[3]);
  await tap(user, /^Undo:/);
  expect(values()).toEqual(["12.00", "12.50", "13.00"]);
  expect((await save(user)).items.map((i: any) => [i.id, i.unitPrice])).toEqual([
    ["li-Lime", 12],
    ["li-Mango", 12.5],
    ["li-Peach", 13],
  ]);
});

it("Escape in the price box, on the sentence and on the button changes nothing", async () => {
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, 0, "12");
  await user.click(rates()[0]);
  await user.keyboard("{Escape}");
  await user.tab();
  const button = await screen.findByRole("button", { name: "Make it $12.00 too" });
  act(() => button.focus());
  await user.keyboard("{Escape}");
  expect(values()).toEqual(["12.00", "13.00"]);
  await tap(user, "Make it $12.00 too");
  await user.keyboard("{Escape}");
  expect(values()).toEqual(["12.00", "12.00"]);
  await tap(user, /^Undo:/);
  expect(values()).toEqual(["12.00", "13.00"]);
});

it("2 boxes and 5 pieces: the amount shown follows the tap and the Undo", async () => {
  const part = { qty: 25, boxes: 2, pieces: 5 };
  const user = await open([line("Lime"), line("Mango", 13, { ...part, discount: 1 })]);
  const amounts = () => screen.getAllByTestId("line-amount").map((e) => e.textContent);
  expect(amounts()).toEqual(["$26.00", "$31.50"]);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  expect(amounts()).toEqual(["$24.00", "$29.00"]);
  await tap(user, /^Undo:/);
  expect(amounts()).toEqual(["$24.00", "$31.50"]);
});

it.each([
  ["a read-only sale", { ...mirrored, linesEditableBeforeDelivery: false }],
  ["the price right missing", {}],
  ["the customer's prices unread", {}],
])("no question with %s", async (name, over) => {
  if (name.includes("right")) mockRight = false;
  if (name.includes("unread")) mockPrices = { data: undefined, isError: true };
  const user = await open([line("Lime"), line("Mango")], over);
  await type(user, 0, "12");
  expect(offer()).not.toBeInTheDocument();
});

it("no question for the NSF fee, nor for a price of 0", async () => {
  const user = await open([line("Lime"), line("Mango", 13, { systemKind: "NSF_FEE" })]);
  await type(user, 0, "12");
  expect(offer()).not.toBeInTheDocument();
  await type(user, 0, "0");
  expect(offer()).not.toBeInTheDocument();
});

it("a second plain save after a refused one sends the same body", async () => {
  mockUpdate.mockImplementation((_dto, o) =>
    o.onError({ response: { status: 400, data: { code: "REFUSED" } } }),
  );
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  const first = await save(user);
  expect(await save(user)).toEqual(first);
});

/** A wedge: digits, then Enter, into whatever holds the cursor. */
async function wedge(user: User) {
  jest.mocked(apiClient.get).mockClear();
  clock += 700;
  await user.keyboard("12345678905{Enter}");
  expect(apiClient.get).not.toHaveBeenCalledWith("/products/barcode/12345678905");
}

it("a scan after the press changes no price and presses nothing, also from the button", async () => {
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  const said = screen.getByText("You set 1 Cola flavor to $12.00.");
  await wedge(user);
  expect(values()).toEqual(["12.00", "12.00"]);
  await user.tab();
  expect(screen.getByRole("button", { name: /^Undo:/ })).toHaveFocus();
  await wedge(user);
  expect(said).toHaveFocus();
  expect(values()).toEqual(["12.00", "12.00"]);
  expect(screen.getByRole("button", { name: /^Undo:/ })).toBeInTheDocument();
});

it("after Undo of a second change the cursor is on the sentence and Tab reaches the button", async () => {
  const user = await open([line("Lime"), line("Mango")]);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  await type(user, 0, "11");
  await tap(user, "Make it $11.00 too");
  await tap(user, /^Undo:/);
  await waitFor(() => expect(screen.getByText("The other flavor is still $12.00.")).toHaveFocus());
  await user.tab();
  expect(screen.getByRole("button", { name: "Make it $11.00 too" })).toHaveFocus();
});

/** W-3151: the unit of a line on a sent sale can be changed; a price never crosses units. */
describe("after a unit change on a sent sale", () => {
  const each = (name: string) => ({
    ...line(name),
    qty: 4,
    boxes: null,
    pieces: null,
    unitsPerBox: null,
    product: { id: `p-${name}`, name, parentProductId: "fam", parent: { id: "fam", name: "Cola" } },
  });
  const openSale = async (...names: string[]) => {
    mockUnits = true;
    return open(names.map(each), sale);
  };
  const sellBy = (user: User, name: string, unit: string) =>
    user.selectOptions(screen.getByRole("combobox", { name: `Sell ${name} by` }), unit);

  it("a Case price typed after the change goes to the other Case, never to a single", async () => {
    const user = await openSale("Lime", "Mango", "Peach");
    await sellBy(user, "Lime", "Case");
    await sellBy(user, "Mango", "Case");
    await type(user, 0, "28");
    await tap(user, "Make it $28.00 too");
    expect(await sent(user)).toEqual([
      ["Case", 28],
      ["Case", 28],
      ["", 13],
    ]);
  });

  it("a sibling changed to Case is neither offered nor changed", async () => {
    const user = await openSale("Lime", "Mango", "Peach");
    await sellBy(user, "Mango", "Case");
    await type(user, 0, "12");
    await tap(user, "Make it $12.00 too");
    expect(await sent(user)).toEqual([
      ["", 12],
      ["Case", 30],
      ["", 12],
    ]);
  });

  it("a unit changed after a family price was taken offers its price to nobody", async () => {
    const user = await openSale("Lime", "Mango");
    await type(user, 0, "12");
    await tap(user, "Make it $12.00 too");
    await sellBy(user, "Lime", "Case");
    expect(offer()).not.toBeInTheDocument();
    expect(await sent(user)).toEqual([
      ["Case", 30],
      ["", 12],
    ]);
  });

  it("Undo leaves a line that changed unit, even one whose Case price is the family price", async () => {
    const user = await openSale("Lime", "Mango", "Peach");
    await type(user, 0, "30");
    await tap(user, "Make the other 2 $30.00");
    await sellBy(user, "Mango", "Case");
    await tap(user, /^Undo:/);
    expect(await sent(user)).toEqual([
      ["", 30],
      ["Case", 30],
      ["", 13],
    ]);
  });
});

const loose = (flavor: string) => {
  const own = { name: `Acme Bar 15K 5CT - ${flavor}`, parentProductId: null, parent: null };
  return { ...line(flavor), product: { ...line(flavor).product, ...own } };
};

describe("flavors that are single products (W-3657)", () => {
  const row = (flavor: string) => ({ ...loose(flavor).product, pricePerUnit: 13 });

  it("moves the flavor at the old price, leaves the credited one, and saves the Undo of one", async () => {
    const lines = [loose("Mint"), loose("Lime"), loose("Kiwi"), loose("Plum")];
    const user = await open(lines, { creditedLineIds: ["li-Lime"] });
    await type(user, 0, "12");
    expect(said()).toContain(
      "2 other flavors are still $13.00. Acme Bar 15K 5CT - Lime was credited or returned, so it stays at $13.00.",
    );
    await tap(user, "Make the other 2 $12.00");
    expect(values()).toEqual(["12.00", "13.00", "12.00", "12.00"]);
    clock += 700;
    await user.click(screen.getByRole("button", { name: "Undo Kiwi: back to $13.00" }));
    const saved: Array<{ unitPrice: number }> = (await save(user)).items;
    expect(saved.map((i) => i.unitPrice)).toEqual([12, 13, 13, 12]);
  });

  it("asks for a flavor added at the same list price", async () => {
    mockCatalog = [row("Mint"), row("Kiwi")];
    const user = await open([loose("Mint")]);
    await type(user, 0, "12");
    await user.click(screen.getByRole("button", { name: /add line item/i }));
    const search = screen.getAllByPlaceholderText(/search for a product|description \/ product/i);
    await user.type(search.at(-1)!, "Kiwi");
    await user.click(await screen.findByRole("button", { name: /^Acme Bar 15K 5CT - Kiwi/ }));
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00"]);
  });
});

/** The server's answer for Peach's order line: the discount its next save keeps (undefined: the order can't be read). */
const orderKeeps = (lineDiscount?: string, after?: Promise<void>) =>
  (apiClient.get as jest.Mock).mockImplementation(async (url: string) => {
    if (url !== "/orders/o1") return { data: {} };
    await after;
    if (lineDiscount === undefined) throw new Error("no order");
    return { data: { id: "o1", lineItems: [{ id: "oi-Peach", lineDiscount }] } };
  });
/** Open the invoice, and wait until its order has answered. */
const openRead = async (...args: Parameters<typeof open>) => {
  const user = await open(...args);
  await waitFor(() => expect(apiClient.get).toHaveBeenCalledWith("/orders/o1"));
  await act(() => new Promise((r) => setTimeout(r, 20)));
  return user;
};
const ten = { subtotal: 16, discount: 10 };
/** 1.5 boxes without a split, less 10.00. */
const partBox = { qty: 1.5, boxes: null, pieces: null, subtotal: 9.5 };

describe("a line with a discount", () => {
  afterEach(() => (apiClient.get as jest.Mock).mockImplementation(async () => ({ data: {} })));

  it.each([
    ["in the amount only", { subtotal: 16, discount: 0 }, mirrored],
    ["on a line with free units", { subtotal: 3, discount: 10, promoFreeUnits: 1 }, mirrored],
    ["on a count its boxes contradict", { subtotal: 16, qty: 20, boxes: 3 }, mirrored],
    ["billed, voided and billed again", ten, sale],
    ["the same, on a part box", { ...partBox, discount: 10 }, sale],
  ])("a sale's line that would lose it stays and is named: %s", async (_name, held, over) => {
    orderKeeps("0");
    const user = await openRead([line("Lime"), line("Mango"), line("Peach", 13, held)], over);
    await type(user, 0, "12");
    // only the order's own 0 says so
    expect(said().join()).toContain("Peach would lose its discount, so it stays at $13.00.");
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00", "13.00"]);
  });

  it.each([
    ["the order can't be read", false],
    ["staff who never read an order", true],
  ])("without an answer the line stays, and no loss is claimed: %s", async (_name, limited) => {
    mockLimited = limited;
    (apiClient.get as jest.Mock).mockClear();
    orderKeeps();
    const user = await open([line("Lime"), line("Mango"), line("Peach", 13, ten)], sale);
    await type(user, 0, "12");
    expect(said().join()).toContain("Peach has a discount, so it stays at $13.00.");
    const read = (apiClient.get as jest.Mock).mock.calls.some(([url]) => url === "/orders/o1");
    expect(read).toBe(!limited);
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00", "13.00"]);
  });

  it.each([
    ["not delivered", mirrored, ten],
    ["sent", sale, ten],
    ["sent, with a part box", sale, { ...partBox, discount: 10 }],
  ])("a sale's line that keeps it takes the price (W-3670): %s", async (_name, over, held) => {
    orderKeeps("10");
    const user = await openRead([line("Lime"), line("Peach", 13, held)], over);
    await type(user, 0, "12");
    expect(said().join()).not.toContain("discount");
    await tap(user, "Make it $12.00 too");
    expect(values()).toEqual(["12.00", "12.00"]);
  });

  describe("an order that answers late", () => {
    const peachStays = "Peach has a discount, so it stays at $13.00.";
    let answer: () => Promise<void>;
    const openLate = (...more: unknown[]) => {
      let go!: () => void;
      orderKeeps("10", new Promise<void>((r) => (go = r)));
      answer = () => act(async () => (go(), await new Promise((r) => setTimeout(r, 20))));
      return open([line("Lime"), line("Mango"), line("Peach", 13, ten), ...more], sale);
    };

    it("never: the question comes at once", async () => {
      const user = await openLate();
      await type(user, 0, "12");
      expect(said()).toEqual([`One other flavor is still $13.00. ${peachStays}`]);
      await tap(user, "Make it $12.00 too");
      expect(values()).toEqual(["12.00", "12.00", "13.00"]);
    });

    it("while the question is open: nothing in it changes, nor beside the Undo", async () => {
      const user = await openLate();
      await type(user, 0, "12");
      const question = said();
      await answer();
      expect(said()).toEqual(question);
      await tap(user, "Make it $12.00 too");
      expect(values()).toEqual(["12.00", "12.00", "13.00"]);
      expect(said().join()).toContain(peachStays);
    });

    it("after the press: the Undo still names the line, also once another family is asked", async () => {
      const other = { parentProductId: "tea", parent: { id: "tea", name: "Tea" } };
      const tea = (name: string) =>
        line(name, 13, { product: { ...line(name).product, ...other } });
      const user = await openLate(tea("Mint"), tea("Sage"));
      await type(user, 0, "12");
      await tap(user, "Make it $12.00 too");
      await answer();
      expect(said().join()).toContain(peachStays);
      await type(user, 3, "11");
      expect(offer()).toHaveTextContent("Make it $11.00 too");
      expect(said().join()).toContain(peachStays);
    });

    it("before the next price: now the line moves", async () => {
      const user = await openLate();
      await type(user, 0, "12");
      await answer();
      await type(user, 0, "11");
      await tap(user, "Make the other 2 $11.00");
      expect(values()).toEqual(["11.00", "11.00", "11.00"]);
    });
  });

  it("a sent sale saves only the price; each Undo gives it back, the discount goes as it was", async () => {
    orderKeeps("10");
    const body = async () => {
      await sent(user);
      return mockPreview.mock.calls.at(-1)![0].items as Array<Record<string, unknown>>;
    };
    const user = await openRead([line("Lime"), line("Mango"), line("Peach", 13, ten)], sale);
    await type(user, 0, "12");
    const before = await body();
    expect(before[2].discount).toBe(10); // W-3164
    await tap(user, "Make the other 2 $12.00");
    expect(await body()).toEqual(before.map((i) => ({ ...i, unitPrice: 12 })));
    clock += 700;
    await user.click(screen.getByRole("button", { name: "Undo Peach: back to $13.00" }));
    expect((await body()).map((i) => i.unitPrice)).toEqual([12, 12, 13]);
    await tap(user, /^Undo: back to/);
    expect(await body()).toEqual(before);
  });

  it("the invoice's own line sends its discount, so it takes the price", async () => {
    const user = await open([line("Lime"), line("Peach", 13, { subtotal: 16, discount: 10 })]);
    await type(user, 0, "12");
    await tap(user, "Make it $12.00 too");
    expect((await save(user)).items[1]).toMatchObject({ unitPrice: 12, discount: 10 });
  });
});

// W-3965
it("two flavors moved to 12.00 and back to 13.00: both are sent as typed, the third is not", async () => {
  const user = await open([line("Lime"), line("Mango"), line("Peach", 9)]);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  await type(user, 0, "13");
  await tap(user, "Make it $13.00 too");
  const { items } = await save(user);
  expect(items.map((i: { priceTyped?: true }) => i.priceTyped)).toEqual([true, true, undefined]);
});

it("the price of an old box says so; a line in today's box says nothing", async () => {
  await open([
    line("Lime", 13, {
      unitsPerBox: 24,
      qty: 48,
      product: { ...line("Lime").product, unitsPerBox: 12 },
    }),
    line("Mango"),
  ]);
  expect(screen.getAllByText(/^For a box of/).map((el) => el.textContent)).toEqual([
    "For a box of 24. For today's box of 12, set the price on the next order.",
  ]);
});
