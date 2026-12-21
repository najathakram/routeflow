import * as React from "react";
import { render, screen } from "@testing-library/react";
import type { BuyerProduct } from "@routeflow/types";
import type { PromotionRule } from "@routeflow/pricing";
import { ProductTile } from "./ProductTile";

/** W-2484: the struck "was" price on the shop tile uses the house `.strike` class, not ad-hoc navy + line-through. */
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));

const product: BuyerProduct = {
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
  isFeatured: false,
  isNew: false,
  isDeal: false,
  imageUrls: [],
  inStock: true,
  stockStatus: "IN_STOCK",
  stockLeft: null,
};

const tenOff: PromotionRule = { id: "r1", type: "PERCENT", value: 10, scope: "ALL" };

describe("ProductTile struck price (W-2484)", () => {
  it("shows the was-price with the shared strike class and no line-through utility", () => {
    render(
      <ProductTile
        product={product}
        sellerSlug="acme"
        cartItem={undefined}
        promoRules={[tenOff]}
        onAdd={jest.fn()}
        onUpdateQty={jest.fn()}
        onToggleFavorite={jest.fn()}
        onToggleStockAlert={jest.fn()}
        isFavorite={false}
      />,
    );
    const was = screen.getByText("$10.00");
    expect(was).toHaveClass("strike");
    expect(was).not.toHaveClass("line-through");
    expect(was.className).not.toMatch(/text-navy/);
  });
});
