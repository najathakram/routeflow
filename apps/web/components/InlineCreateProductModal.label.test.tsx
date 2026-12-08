import * as React from "react";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { InlineCreateProductModal, SELL_PRICE_LABEL } from "./InlineCreateProductModal";

/**
 * W-1481 BETA row 2: the New product window's price field writes the product's `pricePerUnit`, its SELL price. On a
 * purchase order the bare "Price ($)" read as the cost, so the label says what it is.
 */
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useCreateProduct: () => ({ mutate: jest.fn(), isPending: false }),
  useProducts: () => ({ data: { data: [] } }),
  useProductCategories: () => ({ data: [] }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: [] }), post: jest.fn() },
}));

it("labels the price field as the sell price, not a bare Price", () => {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <InlineCreateProductModal isOpen onClose={jest.fn()} onCreated={jest.fn()} />
    </QueryClientProvider>,
  );
  expect(SELL_PRICE_LABEL).toBe("Sell price ($)");
  expect(screen.getByText("Sell price ($)")).toBeTruthy();
  expect(screen.queryByText("Price ($)")).toBeNull();
});
