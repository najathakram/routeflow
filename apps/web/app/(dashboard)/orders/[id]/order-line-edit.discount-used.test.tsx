import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import type { OrderItem } from "@/lib/api/orders";
import { EditableLineItems, buildEditItemFromLine } from "./_components/order-line-edit";

jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => false,
  useProductUnits: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
}));

/** W-3647 step 6: 10 x 20.00 less 10.00 on the order page. */
const show = (over: object) => {
  const li = { id: "li-1", productId: "p-1", product: { id: "p-1", name: "Acme cola" }, qty: 10 };
  const stored = { ...li, unitPrice: 20, subtotal: 190, lineDiscount: 10, priceType: "STANDARD" };
  const item = { ...buildEditItemFromLine(stored as unknown as OrderItem), ...over };
  const none = () => {};
  renderWithProviders(
    <EditableLineItems
      items={[item]}
      onChange={none}
      onAdd={none}
      onDelete={none}
      canEditPrice
      tierPriceFor={() => 20}
      isSpecialTierFor={() => false}
      tierForProductId={() => 1}
      pricingReady
    />,
  );
};

it("a line worth less than its discount says how much is used", () => {
  show({ unitPrice: 0.5, priceEdited: true });
  expect(screen.getByText("Discount $10.00, $5.00 used")).toBeInTheDocument();
});

it.each([
  ["at 20.00", {}],
  ["taken off", { unitPrice: 0.5, cancelled: true }],
  ["another product in its place", { unitPrice: 0.5, substituteProductId: "p-2" }],
])("%s: nothing", (_name, over) => {
  show(over);
  expect(screen.queryByText(/ used$/)).not.toBeInTheDocument();
});
