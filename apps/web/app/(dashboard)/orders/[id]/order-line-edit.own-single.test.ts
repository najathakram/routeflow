import type { OrderItem } from "@/lib/api/orders";
import { orderAgainCartLines } from "@/lib/buyer-order-again";
import { buildEditItemFromLine, buildItemUpdates } from "./_components/order-line-edit";
import { isCasesPiecesLine } from "./edit-cases-pieces";

/** W-3985: 24 loose pieces sold before the box size. The read names the line's own 1; the product has boxes of 4 today. */
const line = {
  ...{ id: "l1", productId: "p1", status: "CONFIRMED", qty: 24, boxes: null, pieces: null },
  ...{ unitsPerBox: 1, unitPrice: 3.5, subtotal: 84 },
  product: { name: "Acme Widget", unit: "each", unitsPerBox: 4 },
} as unknown as OrderItem;

it("the order page counts it in pieces, and 20 typed there sends 20, never 20 boxes", () => {
  const item = buildEditItemFromLine(line);
  expect([item.qty, isCasesPiecesLine(item)]).toEqual([24, false]);
  expect(buildItemUpdates([{ ...item, qty: 20 }], [line])).toEqual([
    { id: "l1", action: "UPDATE", qty: 20 },
  ]);
});

it("Order again puts 24 pieces in the cart, in the product's own boxes", () => {
  expect(orderAgainCartLines([line as never])).toEqual([
    expect.objectContaining({ qty: 24, boxes: 6, pieces: 0, unitsPerBox: 4 }),
  ]);
});
