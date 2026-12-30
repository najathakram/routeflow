import * as React from "react";
import { screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { CreatePOModal } from "./PurchaseOrdersCreateModal";

/** W-3715: the lost first try did save an order: the window says so and links it, instead of making a second one. */
jest.mock("@/lib/api/inventory", () => ({
  useCreatePurchaseOrder: () => ({
    mutate: jest.fn(),
    isPending: false,
    error: {
      response: {
        status: 409,
        data: { code: "IDEMPOTENCY_KEY_CONFLICT", savedPurchaseOrderId: "po-1" },
      },
    },
  }),
  useStockPositions: () => ({ data: new Map(), isLoading: false, isError: false }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(async () => ({ data: { data: [] } })), post: jest.fn() },
}));

it("names the saved order", async () => {
  renderWithProviders(<CreatePOModal suppliers={[]} products={[]} onClose={jest.fn()} />);
  expect(await screen.findByText(/Your first try was saved/)).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open the saved order" })).toHaveAttribute(
    "href",
    "/purchase-orders/po-1",
  );
});
