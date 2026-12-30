/** W-3647 T21: the order page's own figure of a line that keeps a discount (the server saves the same). */
import type { OrderItem } from "@/lib/api/orders";
import { buildEditItemFromLine, editLineSubtotal } from "./_components/order-line-edit";

const line = {
  id: "li-1",
  productId: "p-1",
  product: { id: "p-1", name: "Acme cola", unit: "ea" },
  qty: 10,
  unitPrice: 20,
  subtotal: 190,
  lineDiscount: 10,
} as OrderItem;
const loaded = buildEditItemFromLine(line);

it.each([
  ["as stored", {}, 190],
  ["price 18.00", { unitPrice: 18 }, 170],
  ["quantity 9", { qty: 9 }, 170],
  ["price 0.50", { unitPrice: 0.5 }, 0],
  ["a substitute has none", { substituteProductId: "p-2", unitPrice: 7 }, 70],
])("%s", (_name, change, amount) => {
  expect(editLineSubtotal({ ...loaded, ...change })).toBe(amount);
});

it("a line the server gives no discount for is as before", () => {
  const own = buildEditItemFromLine({ ...line, lineDiscount: undefined });
  expect(editLineSubtotal({ ...own, unitPrice: 18 })).toBe(180);
});

// an answer that isn't converted (an old line, or a decimal as text) must not show a wrong amount
it.each([
  ["10.00", 170],
  [null, 180],
])("the server's %s, price 18.00: %s", (lineDiscount, amount) => {
  const raw = buildEditItemFromLine({ ...line, lineDiscount });
  expect(raw.lineDiscount).toBe(Number(lineDiscount));
  expect(editLineSubtotal({ ...raw, unitPrice: 18 })).toBe(amount);
});
