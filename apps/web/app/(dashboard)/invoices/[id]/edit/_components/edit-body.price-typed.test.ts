import { editBody, type EditHeader, type LineItemState } from "./edit-body";

/** W-3965: a price typed again on a stored invoice line: the save says it. Undo sends the opened lines, which carry no mark. */
const row = { id: "li-1", productId: "p1", description: "Gum", qty: 1, unitPrice: 12.6 };
const header = new Proxy({}, { get: () => "" }) as EditHeader;
const sent = (edit: object, stored: object = {}) =>
  editBody({
    id: "inv-1",
    expectedUpdatedAt: undefined,
    header,
    lines: [{ key: "li-1", ...row, taxRate: 0, discount: 0, ...edit } as LineItemState],
    current: { items: [{ ...row, ...stored }] } as never,
    saleEdit: false,
    orderLines: false,
  }).items[0];

it("12.60 typed again: the flag beside the same price", () => {
  expect(sent({ priceEdited: true })).toMatchObject({ unitPrice: 12.6, priceTyped: true });
});
it.each([
  ["as opened, as Undo sends it", {}, {}],
  ["another price", { priceEdited: true, unitPrice: 12.7 }, {}],
  ["a line sold by a unit", { priceEdited: true, unitLabel: "Case" }, { unitLabel: "Case" }],
  ["a new line", { priceEdited: true, id: undefined }, {}],
  ["a line with no product", { priceEdited: true, productId: undefined }, {}],
])("%s: no flag", (_n, edit, stored) => {
  expect(sent(edit, stored)).not.toHaveProperty("priceTyped");
});
