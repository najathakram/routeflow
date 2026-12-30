import { planEditedLines } from "./invoice-edit-figures";

/** W-3647: a Case line follows the box rule of every other line: left alone it is kept, a new figure is a typed one. */
it.each([
  ["10.00 typed on a line that held none", 0, { discount: 10 }, 190, 10, 10],
  ["4.00 typed over 10.00", 10, { discount: 4 }, 196, 4, -6],
  ["left alone, price 19.00", 10, { unitPrice: 19 }, 180, 10, undefined],
  ["left alone, price 0.50: it gives way", 10, { unitPrice: 0.5 }, 0, 5, undefined],
])("10 Cases at 20.00, %s", async (_name, held, change, subtotal, discount, typed) => {
  const units = { qty: 120, boxes: 10, pieces: 0, unitsPerBox: 12, unitLabel: "Case" };
  const own = { id: "r", productId: "P", description: "X", unitPrice: 20, taxRate: 0 };
  const row = { ...own, ...units, orderItemId: "L", discount: held, subtotal: 200 - held };
  const unit = { id: "u", productId: "P", label: "Case", factorToBase: 12, price: 20 };
  const ctx = {
    readDb: { trackedCategory: { findMany: async () => [] } },
    items: [{ ...own, qty: 10, unitLabel: "Case", discount: held, ...change }],
    storedRows: [{ ...row, lineDiscount: held }],
    productMap: new Map([["P", { id: "P", name: "X", unit: "ea", unitsPerBox: 1 }]]),
    categoryMap: new Map(),
    unitsByProduct: new Map([["P", [{ ...unit, name: "Case", active: true }]]]),
    warn: () => undefined,
  };
  const { editLines } = await planEditedLines(ctx as never);
  expect(editLines[0]).toMatchObject({ data: { subtotal, discount } });
  expect(editLines[0].typed).toBe(typed); // what its order line's discount moves by
});
