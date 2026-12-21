import * as React from "react";
import { render, screen } from "@testing-library/react";
import type { BuyerProductDetail } from "@/lib/api/buyer";
import type { PromotionRule } from "@routeflow/pricing";
import { DetailActions } from "./DetailActions";

/** W-2484: the struck "was" price on the product page uses the house `.strike` class. */
const detail = {
  id: "p1",
  name: "Acme Cola",
  description: null,
  sku: "C-1",
  barcode: null,
  unit: "lb",
  category: "Drinks",
  buyerPrice: 10,
  unitsPerBox: null,
  thumbnailUrl: null,
  imageKeys: [],
  imageUrls: [],
  variants: [],
  isFeatured: false,
  isNew: false,
  isDeal: false,
  inStock: true,
  stockStatus: "IN_STOCK",
  stockLeft: null,
} as unknown as BuyerProductDetail;

const tenOff: PromotionRule = { id: "r1", type: "PERCENT", value: 10, scope: "ALL" };

describe("DetailActions struck price (W-2484)", () => {
  it("shows the was-price with the shared strike class and no line-through utility", () => {
    render(
      <DetailActions
        product={detail}
        cartItem={undefined}
        promoRules={[tenOff]}
        promotions={[]}
        onAdd={jest.fn()}
        onUpdateQty={jest.fn()}
        isAlertSubscribed={false}
        onToggleStockAlert={jest.fn()}
      />,
    );
    const was = screen.getByText("$10.00");
    expect(was).toHaveClass("strike");
    expect(was).not.toHaveClass("line-through");
    expect(was.className).not.toMatch(/text-navy/);
  });
});
