import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { AdjustPricesPanel } from "./AdjustPricesPanel";

/** W-3138: the same one question on Adjust prices; what Apply sends is exactly the changed lines. */

let mockRight = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => mockRight,
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: {} })),
    post: jest.fn(async () => ({ data: { id: "inv-1" } })),
  },
}));

const line = (name: string, unitPrice = 13, over: Record<string, unknown> = {}) => ({
  id: `li-${name}`,
  productId: `p-${name}`,
  description: name,
  qty: 20,
  boxes: 2,
  pieces: 0,
  unitsPerBox: 10,
  unitPrice,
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

let clock = 1_000_000;
beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
  jest.mocked(apiClient.post).mockClear();
  mockRight = true;
  jest.spyOn(Date, "now").mockImplementation(() => clock);
});
afterEach(() => jest.restoreAllMocks());

function open(items: unknown[], over: Record<string, unknown> = {}) {
  const invoice: any = { id: "inv-1", customerId: "c1", customer: { id: "c1" }, items, ...over };
  const user = userEvent.setup();
  renderWithProviders(<AdjustPricesPanel invoice={invoice} onClose={jest.fn()} />);
  return user;
}
type User = ReturnType<typeof userEvent.setup>;
const boxes = () => screen.getAllByRole("spinbutton") as HTMLInputElement[];
const values = () => boxes().map((b) => b.value);
async function type(user: User, row: number, price: string) {
  await user.clear(boxes()[row]);
  if (price) await user.type(boxes()[row], price);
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
const apply = () => screen.getByRole("button", { name: /Apply price changes/ });

it("one question, one tap: Apply sends exactly the six lines at the new price", async () => {
  const names = ["Lime", "Mango", "Peach", "Grape", "Plum", "Kiwi"];
  const user = open(names.map((n) => line(n)));
  await type(user, 0, "12");
  expect(values().slice(1)).toEqual(Array(5).fill("13.00"));
  await tap(user, "Make the other 5 $12.00");
  await user.click(apply());
  expect(jest.mocked(apiClient.post).mock.calls[0][1]).toEqual({
    items: names.map((n) => ({ itemId: `li-${n}`, newUnitPrice: 12 })),
    scope: "SINGLE",
  });
});

it("the customer's own price and a price typed earlier stay, and are named", async () => {
  const user = open([
    line("Lime"),
    line("Mango"),
    line("Peach", 9),
    line("Grape", 11, { priceType: "MANUAL" }),
  ]);
  await type(user, 0, "12");
  expect(screen.getByText(/2 flavors keep their own prices\./)).toBeInTheDocument();
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12", "12.00", "9.00", "11.00"]);
});

it("a Case of 4 stays when a Case of 2 changes; a piece line stays when a box changes", async () => {
  const user = open([
    cases("Lime", 2),
    cases("Mango", 2),
    cases("Peach", 4),
    line("Grape"),
    line("Plum"),
    piece("Kiwi"),
  ]);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12", "12.00", "13.00", "13.00", "13.00", "13.00"]);
  await type(user, 3, "12");
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12", "12.00", "13.00", "12", "12.00", "13.00"]);
});

it("lines stored as a count of boxes: a price never crosses from a box of 10 to a box of 20", async () => {
  const counted = (name: string, size: number, unitPrice: number) =>
    line(name, unitPrice, {
      qty: 2,
      boxes: null,
      pieces: null,
      unitsPerBox: size,
      product: { ...line(name).product, unitsPerBox: size },
    });
  const user = open([counted("Lime", 10, 13), counted("Mango", 20, 26), line("Peach")]);
  await type(user, 0, "12");
  expect(screen.getByText(/The boxes of 20 stay as they are\./)).toBeInTheDocument();
  await tap(user, "Make it $12.00 too");
  await user.click(apply());
  expect(jest.mocked(apiClient.post).mock.calls[0][1]).toMatchObject({
    items: [
      { itemId: "li-Lime", newUnitPrice: 12 },
      { itemId: "li-Peach", newUnitPrice: 12 },
    ],
  });
});

it("Enter brings the question too, and the cursor stays in the box", async () => {
  const user = open([line("Lime"), line("Mango")]);
  await user.clear(boxes()[0]);
  await user.type(boxes()[0], "12");
  expect(offer()).not.toBeInTheDocument();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(offer()).toHaveTextContent("Make it $12.00 too"));
  expect(boxes()[0]).toHaveFocus();
  expect(values()).toEqual(["12", "13.00"]);
});

it("a returned or credited line is not asked and does not ask", async () => {
  const user = open([line("Lime"), line("Mango"), line("Peach")], {
    creditedLineIds: ["li-Mango"],
  });
  await type(user, 1, "12");
  expect(offer()).not.toBeInTheDocument();
  await type(user, 0, "11");
  expect(
    screen.getByText(/Mango was credited or returned, so it stays at \$12\.00\./),
  ).toBeInTheDocument();
  await tap(user, "Make it $11.00 too");
  expect(values()).toEqual(["11", "12", "11.00"]);
});

it("a price set here earlier keeps no mark, so it stays and is named", async () => {
  const user = open([line("Lime"), line("Mango"), line("Grape", 11)]);
  await type(user, 0, "12");
  expect(screen.getByText(/Grape stays at \$11\.00\./)).toBeInTheDocument();
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12", "12.00", "11.00"]);
});

it("a promo price stays and is named", async () => {
  const user = open([line("Lime"), line("Mango"), line("Peach", 9, { priceType: "PROMO" })]);
  await type(user, 0, "12");
  expect(screen.getByText(/Peach stays at \$9\.00\./)).toBeInTheDocument();
  await tap(user, "Make it $12.00 too");
  expect(values()).toEqual(["12", "12.00", "9.00"]);
});

it("Undo puts the exact text back", async () => {
  const user = open([line("Lime"), line("Mango")]);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  await tap(user, /^Undo:/);
  expect(values()).toEqual(["12", "13.00"]);
});

it("Apply is off again when Undo leaves nothing changed", async () => {
  const user = open([line("Lime"), line("Mango")]);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  await type(user, 0, "13");
  expect(apply()).toBeEnabled();
  await tap(user, /^Undo:/);
  expect(values()).toEqual(["13", "13.00"]);
  expect(apply()).toBeDisabled();
});

it("no question without the right to change prices", async () => {
  mockRight = false;
  const user = open([line("Lime"), line("Mango")]);
  await type(user, 0, "12");
  expect(offer()).not.toBeInTheDocument();
});

it("a credited line and one with no box size are named, also beside the Undo", async () => {
  const user = open([line("Lime"), line("Mango"), line("Peach"), piece("Kiwi")], {
    creditedLineIds: ["li-Mango"],
  });
  await type(user, 0, "11");
  const why =
    " Mango was credited or returned, so it stays at $13.00." +
    " Kiwi has no box size here, so it stays at $13.00.";
  const said = () => screen.getAllByRole("status").map((el) => el.textContent);
  expect(said()).toContain(`One other flavor is still $13.00.${why}`);
  await tap(user, "Make it $11.00 too");
  expect(said()).toContain(`You set 1 Cola flavor to $11.00.${why}`);
});

it.each([[""], ["12.355"]])("no question for a box holding '%s'", async (price) => {
  const user = open([line("Lime"), line("Mango")]);
  await type(user, 0, price);
  expect(offer()).not.toBeInTheDocument();
});

it("Escape on the offer's sentence still closes the panel", async () => {
  const onClose = jest.fn();
  const invoice: any = { id: "inv-1", customerId: "c1", items: [line("Lime"), line("Mango")] };
  const user = userEvent.setup();
  renderWithProviders(<AdjustPricesPanel invoice={invoice} onClose={onClose} />);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  await user.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalled();
});

it("Undo with nothing left to ask keeps the cursor on a sentence, so Escape still closes", async () => {
  const onClose = jest.fn();
  const invoice: any = { id: "inv-1", customerId: "c1", items: [line("Lime"), line("Mango")] };
  const user = userEvent.setup();
  renderWithProviders(<AdjustPricesPanel invoice={invoice} onClose={onClose} />);
  await type(user, 0, "12");
  await tap(user, "Make it $12.00 too");
  await type(user, 0, "13");
  await tap(user, /^Undo:/);
  expect(values()).toEqual(["13", "13.00"]);
  expect(screen.getByText("The earlier prices are back.")).toHaveFocus();
  await user.keyboard("{Escape}");
  expect(onClose).toHaveBeenCalledTimes(1);
});

const loose = (flavor: string) => {
  const own = { name: `Acme Bar 15K 5CT - ${flavor}`, parentProductId: null, parent: null };
  return { ...line(flavor), product: { ...line(flavor).product, ...own } };
};

it("asks for flavors that are single products, with an Undo on each line", async () => {
  const user = open([loose("Mint"), loose("Lime"), loose("Kiwi")]);
  await type(user, 0, "12");
  expect(screen.getByText("Kiwi · Lime")).toBeInTheDocument();
  await tap(user, "Make the other 2 $12.00");
  clock += 700;
  await user.click(screen.getByRole("button", { name: "Undo Lime: back to $13.00" }));
  expect(values()).toEqual(["12", "13.00", "12.00"]);
  expect(screen.getByText("The earlier price is back.")).toHaveFocus();
});

it("a recorded discount is kept, so it moves (W-3670); one the row doesn't record stays and is named", async () => {
  const user = open([
    line("Lime"),
    line("Mango", 13, { subtotal: 16, discount: 10 }),
    line("Kiwi", 13, { subtotal: 0, discount: 26, lineDiscount: 30 }),
    line("Plum", 13, { subtotal: 3, discount: 10, promoFreeUnits: 1 }),
    // its boxes contradict its count, and it has no discount
    line("Fig", 13, { qty: 27, subtotal: 26, discount: 0 }),
    line("Peach", 13, { subtotal: 16, discount: 0, lineDiscount: null }),
    // 1.5 boxes, billed in parts
    line("Date", 13, { qty: 1.5, boxes: null, pieces: null, subtotal: 9.5, discount: 0 }),
  ]);
  await type(user, 0, "12");
  expect(
    screen.getByText(/Peach and Date would lose their discounts, so they stay at \$13\.00\./),
  ).toBeInTheDocument();
  await tap(user, "Make the other 4 $12.00");
  expect(values().map(Number)).toEqual([12, 12, 12, 12, 12, 13, 13]);
});

// W-3965
it("the price of an old box says so; a line in today's box, or sold by a unit, says nothing", () => {
  const today = { ...line("Lime").product, unitsPerBox: 12 };
  open([
    line("Lime", 13, { unitsPerBox: 24, qty: 48, product: today }),
    line("Mango"),
    cases("Kiwi", 4),
  ]);
  expect(screen.getAllByText(/^For a box of/).map((el) => el.textContent)).toEqual([
    "For a box of 24. For today's box of 12, set the price on the next order.",
  ]);
});
