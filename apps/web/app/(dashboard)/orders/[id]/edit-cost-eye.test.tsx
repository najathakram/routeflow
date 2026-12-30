import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import { EditableLineItems, type EditItemState } from "./_components/order-line-edit";

/** W-3689 part 2: order edit has one cost eye for all its lines. */
window.HTMLElement.prototype.scrollIntoView = jest.fn();

jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => false,
  useProductUnits: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => 0.15,
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useOrder: () => ({ data: { lineItems: [] } }),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(async () => ({ data: {} })) } }));

const line = (id: string, unitCost: number | null): EditItemState => ({
  id,
  originalProductId: id,
  originalProductName: id,
  originalQty: 2,
  productId: id,
  productName: id,
  qty: 2,
  unitPrice: 60,
  basePrice: 60,
  originalUnitPrice: 60,
  cancelled: false,
  unit: "each",
  priceType: "STANDARD",
  unitCost,
});

const linesOf = (items: EditItemState[]) => (
  <EditableLineItems
    orderId="o-1"
    items={items}
    onChange={() => {}}
    onAdd={() => {}}
    onDelete={() => {}}
    canEditPrice
    tierPriceFor={() => 60}
    isSpecialTierFor={() => false}
    tierForProductId={() => 1}
    pricingReady
  />
);
const lines = linesOf([line("Lime", 31.27), line("Plum", 47.31), line("Fig", null)]);
const COSTS = /31\.27|47\.31|cost \$/;

it("hidden: no line's cost is in the page; one press shows them all", async () => {
  const { container } = renderWithProviders(<CostPage>{lines}</CostPage>);
  expect(container.innerHTML).not.toMatch(COSTS);
  await userEvent.click(screen.getByRole("button", { name: "Show cost" }));
  expect(screen.getByText(/cost \$31\.27/)).toBeInTheDocument();
  expect(screen.getByText(/cost \$47\.31/)).toBeInTheDocument();
  expect(screen.getAllByText(/cost \$/)).toHaveLength(2); // the line without a cost says nothing
});

it("the business starts shown: the costs are there and the eye hides them", async () => {
  const { container } = renderWithProviders(<CostPage start="shown">{lines}</CostPage>);
  expect(screen.getAllByText(/cost \$/)).toHaveLength(2);
  await userEvent.click(screen.getByRole("button", { name: "Hide cost" }));
  expect(container.innerHTML).not.toMatch(COSTS);
});

it("no right to see cost: no eye, no figure", () => {
  const { container } = renderWithProviders(<CostPage mayShow={false}>{lines}</CostPage>);
  expect(screen.queryByRole("button", { name: /cost/i })).toBeNull();
  expect(container.innerHTML).not.toMatch(COSTS);
});

it("no line has a cost: no eye that does nothing", () => {
  renderWithProviders(<CostPage>{linesOf([line("Fig", null)])}</CostPage>);
  expect(screen.queryByRole("button", { name: /cost/i })).toBeNull();
});
