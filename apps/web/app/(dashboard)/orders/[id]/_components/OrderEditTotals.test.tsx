import * as React from "react";
import { render } from "@testing-library/react";
import { summarizeByFamily } from "@routeflow/pricing";
import { OrderEditTotals } from "./OrderEditTotals";
import type { EditItemState } from "./order-line-edit";

// W-2719: an untouched line counts from its stored row, not from the edit form.
let mockShown: any[] = [];
jest.mock("@/components/ProductTotals", () => ({
  EditedTotals: (p: { lines: any[] }) => {
    mockShown = p.lines;
    return null;
  },
}));
// sold as singles, before the product got its pack of 10
const singles = { id: "b", productId: "p1", qty: 3, product: { unit: "each", unitsPerBox: 10 } };
jest.mock("@/lib/api/orders", () => ({
  useOrder: () => ({ data: { lineItems: [singles] } }),
}));

const line = {
  id: "b",
  productId: "p1",
  originalProductId: "p1",
  qty: 3,
  originalQty: 3,
  unitsPerBox: 10,
  originalUnitsPerBox: 10,
  boxSplit: false,
  originalBoxSplit: false,
  cancelled: false,
} as EditItemState;
const boxes = { ...line, id: "new-1", qty: 20, boxSplit: true } as EditItemState;
const count = () => summarizeByFamily(mockShown, () => ({ key: "fam", name: "Acme Pod" }));

it("singles sold before the pack are not read as boxes (50 pcs)", () => {
  render(<OrderEditTotals orderId="o" items={[boxes, line]} />);
  expect(mockShown[1]).toBe(singles);
  expect(JSON.stringify(count())).not.toContain("50 pcs");
});

it("a changed line counts from the form", () => {
  render(<OrderEditTotals orderId="o" items={[{ ...line, qty: 4 }]} />);
  expect(mockShown[0]).toMatchObject({ qty: 40, boxes: 4 });
});
