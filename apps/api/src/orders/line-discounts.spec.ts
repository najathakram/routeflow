import { wholeLine } from "./line-discounts";

/** W-3647: 10 x 20.00 less 10.00. Only a line on no bill, or on one that took its whole discount, keeps that discount. */
describe("wholeLine", () => {
  const money = { boxes: null, pieces: null, unitsPerBox: null, promoFreeUnits: null };
  const bill = (qty: number, subtotal: number, discount: number, more = {}, status = "DRAFT") => ({
    ...money,
    ...{ qty, unitPrice: 20, subtotal, discount, invoice: { status }, ...more },
  });
  const line = (...invoiceItems: Array<ReturnType<typeof bill>>) => ({
    ...money,
    ...{ qty: 10, unitPrice: 20, subtotal: 190, lineDiscount: 10, invoiceItems },
  });
  const cheap = { unitPrice: 0.5 };
  it.each([
    ["no bill", line(), true],
    ["one bill of 10 less 10.00", line(bill(10, 190, 10)), true],
    ["the same bill cut to 7 less 10.00", line(bill(7, 130, 10)), true],
    ["a copied 6 of 10 at 114.00", line(bill(6, 114, 0)), false],
    ["two bills", line(bill(6, 114, 0), bill(4, 76, 0)), false],
    ["one void bill", line(bill(6, 114, 0, {}, "VOID")), true],
    [
      "a bill at 0.00 of a line worth less than its discount",
      { ...line(bill(10, 0, 5, cheap)), ...cheap, subtotal: 0 },
      true,
    ],
    [
      "a bill whose line gave way: 15.00 of goods beside 8.00 off the order takes 7.00 of the 10.00",
      { ...line(bill(10, 8, 7, { unitPrice: 1.5 })), unitPrice: 1.5, subtotal: 8 },
      true,
    ],
  ])("%s", (_name, held, whole) => expect(wholeLine(held)).toBe(whole));
});
