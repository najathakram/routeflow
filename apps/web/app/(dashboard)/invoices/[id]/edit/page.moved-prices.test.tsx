import * as React from "react";
import userEvent from "@testing-library/user-event";
import type { MovedPrice } from "@routeflow/types";
import { act, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import EditInvoicePage from "./page";

/** W-3621 T8: after a customer change, this customer's prices by one press, each or all, with Undo. */

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "inv-1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
let mockInvoice: Record<string, unknown>;
const mockUpdate = jest.fn();
jest.mock("@/lib/api/invoices", () => ({
  useInvoice: () => ({
    data: mockInvoice,
    isLoading: false,
    isError: false,
    refetch: async () => ({ data: mockInvoice, isError: false }),
  }),
  useUpdateInvoice: () => ({ mutate: mockUpdate, mutateAsync: jest.fn(), isPending: false }),
  useVoidInvoice: () => ({ mutate: jest.fn(), isPending: false }),
  useVoidSale: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
const mockPreview = jest.fn();
jest.mock("@/lib/api/invoice-issued-edit", () => ({
  useInvoiceEditPreview: () => ({ mutate: mockPreview, isPending: false }),
}));
let mockUnits = false;
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => mockUnits,
  useUnitsFlag: () => ({ enabled: mockUnits, isLoading: false, isError: false }),
  useProductUnits: () => ({
    data: mockUnits
      ? [
          { id: "u-case", label: "Case", factorToBase: 12, price: 216, sortOrder: 0 },
          { id: "u-pallet", label: "Pallet", factorToBase: 120, price: 2000, sortOrder: 1 },
        ]
      : undefined,
    isLoading: false,
    isError: false,
  }),
}));
jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({ data: undefined }),
  useCustomer: () => ({ data: { id: "c2", businessName: "acme-b" }, isLoading: false }),
  useCustomerPrices: () => ({ data: [], isLoading: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProductsByIds: (ids: string[]) => ({
    data: mockUnits ? ids.map((id) => ({ id, name: id.slice(2), pricePerUnit: 20 })) : [],
  }),
  useProducts: () => ({ data: undefined }),
}));
let mockRight = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockRight,
}));
let mockLimited = false;
let mockPricesOpen = false;
jest.mock("@/lib/staff-access", () => ({
  ...jest.requireActual("@/lib/staff-access"),
  useStaffAccess: () => ({ limited: mockLimited, pricesOpen: mockPricesOpen }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(async () => ({ data: {} })), post: jest.fn() },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/components/invoices/ChangeCustomerDialog", () => ({
  ChangeCustomerCard: ({ dirty }: { dirty: boolean }) => (
    <button disabled={dirty}>Change customer</button>
  ),
}));

const line = (name: string, unitPrice: number, over: Record<string, unknown>) => ({
  id: `li-${name}`,
  orderItemId: `oi-${name}`,
  productId: `p-${name}`,
  description: name,
  boxes: null,
  pieces: null,
  unitsPerBox: null,
  unitPrice,
  discount: 0,
  taxRate: 0,
  priceType: "STANDARD",
  product: { id: `p-${name}`, name, unit: "Piece", unitsPerBox: 1 },
  ...over,
});
/** 5 x 20.00, 2 boxes and 6 of 12 at 24.00, 3 Cases at 120.00: 520.00; at acme-b's prices 489.00. */
const cola = (p = 20, over = {}) => line("Cola", p, { qty: 5, ...over });
const gum = (p = 24, over = {}) =>
  line("Gum", p, { qty: 30, boxes: 2, pieces: 6, unitsPerBox: 12, ...over });
const water = (p = 120, over = {}) =>
  line("Water", p, { qty: 72, boxes: 3, pieces: 0, unitsPerBox: 24, unitLabel: "Case", ...over });
const own = (over: Record<string, Partial<MovedPrice>> = {}): MovedPrice[] => [
  { id: "li-Cola", was: 20, price: 18, ...over.Cola },
  { id: "li-Gum", was: 24, price: 22.8, ...over.Gum },
  { id: "li-Water", was: 120, price: 114, ...over.Water },
];
/** The draft of an open order: it can be edited with a Case line. */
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
  mockPreview.mockReset();
  mockRight = true;
  mockLimited = false;
  mockPricesOpen = false;
  mockUnits = false;
  jest.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

async function open(
  items: unknown[],
  movedPrices: MovedPrice[] | undefined,
  over: Record<string, unknown> = mirrored,
) {
  mockInvoice = {
    id: "inv-1",
    invoiceNumber: "INV-0001",
    customerId: "c2",
    customer: { id: "c2", businessName: "acme-b" },
    status: "DRAFT",
    issueDate: "2026-12-20T00:00:00.000Z",
    dueDate: "2027-01-19T00:00:00.000Z",
    updatedAt: "2026-12-21T10:00:00.000Z",
    discount: 0,
    shippingFee: 0,
    items,
    movedPrices,
    payments: [],
    ...over,
  };
  const user = userEvent.setup();
  const page = renderWithProviders(<EditInvoicePage />);
  await screen.findAllByLabelText("Unit price");
  return { user, ...page };
}
type User = ReturnType<typeof userEvent.setup>;
const fields = () => screen.getAllByLabelText("Unit price") as HTMLInputElement[];
const values = () => fields().map((r) => r.value);
const cell = (row: number) => fields()[row].parentElement!;
const button = (name: string | RegExp) => screen.queryByRole("button", { name });
const press = async (user: User, name: string | RegExp) => {
  clock += 700;
  await user.click(screen.getByRole("button", { name }));
  await act(() => new Promise((r) => setTimeout(r, 0)));
};
async function type(user: User, row: number, price: string) {
  await user.click(fields()[row]);
  await user.keyboard(price);
  await user.tab();
  await act(() => new Promise((r) => setTimeout(r, 0)));
}

it("all: the total before the press, the colour, the hover text, and Undo all", async () => {
  const { user } = await open([cola(), gum(), water()], own());
  expect(values()).toEqual(["20.00", "24.00", "120.00"]); // nothing moves by itself
  expect(
    screen.getByText(
      "3 prices are different for acme-b. If you update them, the total goes from $520.00 to $489.00.",
    ),
  ).toBeInTheDocument();
  expect(cell(0)).not.toHaveAttribute("title");

  await press(user, "Update all 3 prices");
  expect(values()).toEqual(["18.00", "22.80", "114.00"]);
  const after = screen.getByText(
    "3 prices updated. The total was $520.00 and is now $489.00. Not saved yet.",
  );
  expect(after).toHaveFocus(); // off the button: a scan that follows presses nothing
  expect(cell(0)).toHaveAttribute("title", "Changed from $20.00 to $18.00 for acme-b.");
  expect(cell(0).className).toContain("border-purple-500");
  expect(screen.getByText("Was $24.00.")).toBeInTheDocument();
  expect(screen.queryByText(/flavor/)).not.toBeInTheDocument(); // no family question

  await press(user, "Undo all");
  expect(values()).toEqual(["20.00", "24.00", "120.00"]);
  expect(cell(0)).not.toHaveAttribute("title");
  expect(button("Update all 3 prices")).toBeInTheDocument();
});

it("a second press right after the first is not an Undo", async () => {
  const { user } = await open([cola(), gum()], own());
  clock += 700;
  await user.click(button("Update all 2 prices")!);
  await user.click(button("Undo all")!);
  expect(values()).toEqual(["18.00", "22.80"]);
});

it("each: one line, its own Undo, and the rest still offered", async () => {
  const { user } = await open([cola(), gum(), water()], own());
  expect(screen.getByText("acme-b's price is $18.00.")).toBeInTheDocument();
  expect(screen.getAllByRole("status")).toHaveLength(1); // the lines' own sentences aren't read out by themselves
  await press(user, "Use $18.00 for Cola");
  expect(values()).toEqual(["18.00", "24.00", "120.00"]);
  expect(screen.getByText("Was $20.00.")).toHaveFocus();
  expect(button("Update all 2 prices")).toBeInTheDocument();
  await press(user, "Undo Cola: back to $20.00");
  expect(values()).toEqual(["20.00", "24.00", "120.00"]);
  expect(screen.getByText("acme-b's price is $18.00.")).toHaveFocus();
});

it.each([
  ["19", "Undo Cola: back to $20.00", ["20.00", "24.00"]],
  ["20", "Use $18.00 for Cola", ["18.00", "24.00"]],
  ["20", "Update all 2 prices", ["18.00", "22.80"]],
])(
  "typed %s with the cursor still in the field, then %s: shown is saved",
  async (text, name, after) => {
    const { user } = await open([cola(), gum()], own(), {});
    await user.click(fields()[0]);
    await user.keyboard(text);
    await press(user, name);
    expect(values()).toEqual(after);
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(mockUpdate.mock.calls[0][0].items.map((i: any) => i.unitPrice)).toEqual(
      after.map(Number),
    );
  },
);

it("the box on top keeps its height, so no line moves under a second press", async () => {
  const { user, container } = await open([cola(), gum(), water()], own());
  const rows = () => container.querySelector("[data-moved-prices]")!.children.length;
  expect(rows()).toBe(2); // room for the second sentence from the start
  expect(button(/^Undo/)).not.toBeInTheDocument(); // it can't be seen, pressed or read out
  await press(user, "Use $18.00 for Cola");
  expect(rows()).toBe(2);
  expect(button("Undo")).toBeInTheDocument();
  await press(user, "Update all 2 prices");
  expect(rows()).toBe(2);
  expect(button(/^Update/)).not.toBeInTheDocument();
  expect(screen.getByText(/^3 prices updated\./)).toHaveFocus();
  await press(user, "Undo all");
  expect(rows()).toBe(2);
});

it("one line needs no spare room", async () => {
  const { user, container } = await open([cola()], own());
  const rows = () => container.querySelector("[data-moved-prices]")!.children.length;
  expect(rows()).toBe(1);
  await press(user, "Update the price");
  expect(rows()).toBe(1);
});

it("two lines one right after the other: both presses count", async () => {
  const { user } = await open([cola(), gum(), water()], own());
  clock += 700;
  await user.click(button("Use $18.00 for Cola")!);
  await user.click(button("Use $22.80 for Gum")!);
  expect(values()).toEqual(["18.00", "22.80", "120.00"]);
});

const cases = () =>
  line("Cola", 216, { qty: 36, boxes: 3, pieces: 0, unitsPerBox: 12, unitLabel: "Case" });
it.each([
  ["a single to a Case", cola(), 18, "Case", ""],
  ["boxes and pieces to a Case", line("Cola", 20, gum()), 18, "Case", ""],
  ["a Case to a Pallet", cases(), 200, "Pallet", "Case"],
])(
  "%s: no earlier price for another unit; back at its own, the offer returns",
  async (_, sold, price, unit, was) => {
    mockUnits = true;
    const cola = { ...sold, id: "li-Cola", orderItemId: "oi-Cola", productId: "p-Cola" };
    const { user } = await open(
      [{ ...cola, description: "Cola" }, gum()],
      own({ Cola: { was: Number(sold.unitPrice), price } }),
      { status: "SENT", orderId: "o1", issuedEditOn: true, editAction: "EDIT" },
    );
    const use = `Use $${price}.00 for Cola`;
    const sellBy = (value: string) =>
      user.selectOptions(screen.getByRole("combobox", { name: "Sell Cola by" }), value);
    expect(button(use)).toBeInTheDocument();
    await sellBy(unit);
    const now = unit === "Case" ? "216.00" : "2000.00";
    expect(values()).toEqual([now, "24.00"]);
    expect(button(/^(Use|Undo) .*Cola/)).not.toBeInTheDocument();
    expect(cell(0)).not.toHaveAttribute("title");
    await press(user, "Update the price");
    await press(user, "Undo");
    expect(values()).toEqual([now, "24.00"]);
    await sellBy(was);
    expect(button(use)).toBeInTheDocument();
  },
);

it("the words of an Undo all go with the customer", async () => {
  const { user, rerender } = await open([cola()], own());
  await press(user, "Update the price");
  await press(user, "Undo");
  mockInvoice = {
    ...mockInvoice,
    customerId: "c3",
    customer: { id: "c3", businessName: "acme-c" },
    movedPrices: own({ Cola: { price: 20 } }),
  };
  rerender(<EditInvoicePage />);
  expect(screen.queryByText(/back\.$/)).not.toBeInTheDocument();
});

it("Undo all leaves the form as it was: Change customer opens again", async () => {
  const { user } = await open([cola(), gum()], own(), {});
  const change = () => screen.getByRole("button", { name: "Change customer" });
  expect(change()).toBeEnabled();
  await press(user, "Update all 2 prices");
  expect(change()).toBeDisabled();
  await press(user, "Undo all");
  expect(change()).toBeEnabled();
});

it("a price typed by hand keeps its own Undo, and Undo all leaves it alone", async () => {
  const { user } = await open([cola(), gum(), water()], own(), mirrored);
  await type(user, 0, "19");
  expect(cell(0)).toHaveAttribute("title", "Changed from $20.00 to $19.00 for acme-b.");
  await press(user, "Update all 2 prices");
  await press(user, "Undo all");
  expect(values()).toEqual(["19.00", "24.00", "120.00"]);
  await press(user, "Undo Cola: back to $20.00");
  expect(values()).toEqual(["20.00", "24.00", "120.00"]);
});

it("one save sends the new prices; the next day Undo all puts the earlier ones and the reason back", async () => {
  const first = await open([cola(), gum()], own(), {});
  await press(first.user, "Update all 2 prices");
  await first.user.click(screen.getByRole("button", { name: "Save changes" }));
  expect(mockUpdate).toHaveBeenCalledTimes(1);
  expect(mockUpdate.mock.calls[0][0].items.map((i: any) => i.unitPrice)).toEqual([18, 22.8]);
  first.unmount();

  const { user } = await open(
    [cola(18), gum(22.8, { priceType: "MANUAL", overrideReason: "old box" })],
    own({ Gum: { reason: "old box" } }),
    {},
  );
  expect(screen.getByText("2 prices were updated for acme-b.")).toBeInTheDocument();
  expect(cell(0)).toHaveAttribute("title", "Changed from $20.00 to $18.00 for acme-b.");
  await press(user, "Undo all");
  expect(values()).toEqual(["20.00", "24.00"]);
  await user.click(screen.getByRole("button", { name: "Save changes" }));
  const sent = mockUpdate.mock.calls[1][0].items;
  expect(sent.map((i: any) => i.unitPrice)).toEqual([20, 24]);
  expect(sent[0]).not.toHaveProperty("overrideReason");
  expect(sent[1].overrideReason).toBe("old box");
});

it("the next day a price typed by hand and saved is not part of Undo all", async () => {
  const { user } = await open(
    [cola(19, { priceType: "MANUAL" }), gum(22.8)],
    own({ Gum: { price: 21 } }), // today's price moved on; the saved one is still the customer's
    {},
  );
  expect(screen.getByText("1 price was updated for acme-b.")).toBeInTheDocument();
  await press(user, "Undo");
  expect(values()).toEqual(["19.00", "24.00"]);
});

it("back at a former customer: the price it had there", async () => {
  const { user } = await open([cola(18)], [{ id: "li-Cola", was: 18, price: 20, back: true }]);
  expect(
    screen.getByText("It was $20.00 when this invoice was last with acme-b."),
  ).toBeInTheDocument();
  expect(button("Update the price")).toBeInTheDocument();
  await press(user, "Put back $20.00 for Cola");
  expect(values()).toEqual(["20.00"]);
});

it("no record of the move: Undo until Save, and the page says so", async () => {
  const { user } = await open([cola()], [{ id: "li-Cola", price: 18 }]);
  await press(user, "Update the price");
  expect(
    screen.getByText(
      "1 price updated. The total was $100.00 and is now $90.00. Not saved yet. Save keeps the new prices. The earlier ones aren't kept.",
    ),
  ).toBeInTheDocument();
  await press(user, "Undo");
  expect(values()).toEqual(["20.00"]);
});

it("no button: the lines not changed, each with its price or why there is none; one that already has it is not named", async () => {
  const { user } = await open(
    [cola(), gum(), water(), line("Tea", 20, { qty: 1 }), line("Milk", 20, { qty: 1 })],
    [
      ...own({
        Cola: { left: true },
        Gum: { left: true, price: undefined },
        Water: { left: true, price: 120 },
      }),
      { id: "li-Tea", was: 20, left: true, price: 21, back: true },
      { id: "li-Milk", was: 20, left: true, unread: true },
    ],
  );
  expect(
    screen.getByText(
      "Not changed: Cola (acme-b's price is $18.00), Gum (no price found for acme-b), Tea (it was $21.00 when this invoice was last with acme-b), Milk (acme-b's price couldn't be read just now).",
    ),
  ).toBeInTheDocument();
  expect(button(/^(Use|Update|Undo)/)).not.toBeInTheDocument();
  await type(user, 0, "18");
  expect(cell(0)).toHaveAttribute("title", "Changed from $20.00 to $18.00 for acme-b.");
  expect(button(/^Undo/)).not.toBeInTheDocument();
});

it.each([
  ["every line: one sentence", [true, true], "acme-b's prices couldn't be read just now."],
  [
    "one of them: named, also where it would get a button",
    [true, undefined],
    "Not changed: Cola (acme-b's price couldn't be read just now).",
  ],
])("prices that couldn't be read, %s", async (_name, unread, text) => {
  const rows = own().slice(0, 2);
  await open(
    [cola(), gum()],
    rows.map((m, i) => (unread[i] ? { id: m.id, was: m.was, unread: true as const } : m)),
  );
  expect(screen.getByText(text)).toBeInTheDocument();
  expect(screen.queryByText(/no price/i)).not.toBeInTheDocument();
});

it("a flavor moved by the family button says what it was once", async () => {
  const bar = (flavor: string) => line(`Acme Bar 15K 5CT - ${flavor}`, 20, { qty: 1 });
  const items = [bar("Lime"), bar("Mango")];
  const { user } = await open(
    items,
    items.map((l) => ({ id: l.id, was: 20, price: 18 })),
  );
  await type(user, 0, "17");
  await press(user, "Make it $17.00 too");
  expect(values()).toEqual(["17.00", "17.00"]);
  expect(screen.getAllByText("Was $20.00.")).toHaveLength(2); // one for each line
  expect(screen.getAllByRole("button", { name: /^Undo .*Mango/ })).toHaveLength(1);
});

it("Undo with nothing to offer after it keeps the cursor on a sentence", async () => {
  const { user } = await open([cola()], [{ id: "li-Cola", was: 20, price: 20 }]);
  await type(user, 0, "19");
  await press(user, "Undo Cola: back to $20.00");
  expect(screen.getByText("The earlier price is back.")).toHaveFocus();
});

it("200 lines: one press updates them all", async () => {
  const many = Array.from({ length: 200 }, (_, i) => cola(20, { id: `li-${i}` }));
  const { user } = await open(
    many,
    many.map((l) => ({ id: l.id, was: 20, price: 18 })),
  );
  await press(user, "Update all 200 prices");
  expect(new Set(values())).toEqual(new Set(["18.00"]));
}, 60_000);

it.each([
  ["an invoice that never moved", undefined, (): void => undefined],
  ["no price right", own(), (): void => void (mockRight = false)],
  ["a limited person without the price switch", own(), (): void => void (mockLimited = true)],
])("%s: nothing new on the page", async (_name, movedPrices, given) => {
  given();
  await open([cola(18), gum()], movedPrices, {});
  expect(screen.queryByText(/acme-b/)).not.toBeInTheDocument();
  expect(button(/^(Use|Update|Undo)/)).not.toBeInTheDocument();
  expect(cell(0)).not.toHaveAttribute("title");
  expect(cell(0).className).not.toContain("purple");
});

it("a limited person with the price switch gets the buttons (W-3599)", async () => {
  mockLimited = mockPricesOpen = true;
  const { user } = await open([cola(), gum()], own());
  await press(user, "Update all 2 prices");
  expect(values()).toEqual(["18.00", "22.80"]);
  await press(user, "Undo all");
  expect(values()).toEqual(["20.00", "24.00"]);
});

it("keyboard: Enter on the button updates, and the next Enter presses nothing", async () => {
  const { user } = await open([cola(), gum()], own());
  clock += 700;
  button("Update all 2 prices")!.focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(values()).toEqual(["18.00", "22.80"]));
  clock += 700;
  await user.keyboard("{Enter}");
  expect(values()).toEqual(["18.00", "22.80"]);
  expect(within(document.body).getByText(/^2 prices updated\./)).toHaveFocus();
});
