import { heldLineDiscount } from "./line-discount";

const PACKS = { qty: 10, unitPrice: 20, product: { unitsPerBox: 2 } };

/** W-3647 T18: the discount a stored line's amount holds. */
it.each([
  ["10 x 20.00 = 190.00", { qty: 10, unitPrice: 20, subtotal: 190 }, 10],
  ["10 x 20.00 = 200.00", { qty: 10, unitPrice: 20, subtotal: 200 }, 0],
  ["a cent is rounding", { qty: 3, unitPrice: 3.33, subtotal: 9.98 }, 0],
  ["a cent that is recorded", { qty: 1, unitPrice: 50, subtotal: 49.99 }, 0.01, 0.01],
  ["a cent recorded, none missing", { qty: 1, unitPrice: 49.99, subtotal: 49.99 }, 0, 0.01],
  ["now worth a cent, 49.99 recorded", { qty: 1, unitPrice: 0.01, subtotal: 0 }, 0.01, 49.99],
  ["more than its own figures", { qty: 10, unitPrice: 20, subtotal: 210 }, 0],
  ["no amount", { qty: 10, unitPrice: 20 }, 0],
  [
    "2 boxes at 60.00 = 110.00",
    { qty: 24, boxes: 2, pieces: 0, unitsPerBox: 12, unitPrice: 60, subtotal: 110 },
    10,
  ],
  [
    "12 boxes, 2 free, at 35.00 = 340.00",
    {
      qty: 144,
      boxes: 12,
      pieces: 0,
      unitsPerBox: 12,
      unitPrice: 35,
      promoFreeUnits: 2,
      subtotal: 340,
    },
    10,
  ],
  [
    "old: 24 pieces beside a box price of 60.00 = 120.00",
    { qty: 24, unitPrice: 60, subtotal: 120, product: { unitsPerBox: 12 } },
    0,
  ],
  // stored without its count of packs the amount reads two ways: the one nearest to what the bills recorded
  ["10 packs of 2 at 20.00 less 110.00", { ...PACKS, subtotal: 90 }, 110, 110],
  ["10 packs of 2, all of it off", { ...PACKS, subtotal: 0 }, 200, 200],
  ["10 pieces beside a box price, all of it off", { ...PACKS, subtotal: 0 }, 100, 100],
])("%s", (_name, line, discount, recorded = 0) => {
  expect(heldLineDiscount(line, recorded)).toBe(discount);
});
