import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders } from "@/test-utils/render";
import { InlineCreateProductModal } from "./InlineCreateProductModal";
import { ProductCreateModal } from "./ProductCreateModal";

/** W-3980: in the two create forms, price changes follow the price right. */
let mayPrice = false;
let products: unknown[] = [];
const sent = jest.fn();
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceGridEditAllowed: () => mayPrice,
}));
jest.mock("@/lib/api/units-v2", () => ({ usePricesV2Enabled: () => true }));
jest.mock("@/lib/api/product-units", () => ({ useUnitsEnabled: () => true }));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useCreateProduct: () => ({
    mutate: sent,
    mutateAsync: async (body: unknown) => (sent(body), { id: "p1", name: "Cola" }),
    isPending: false,
  }),
  useProducts: () => ({ data: { data: products } }),
  useProductCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
  useRegulatedTemplates: () => ({ data: [] }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: [] }), post: jest.fn() },
}));

const MADE_WITHOUT = "Made without a price. Your admin sets it.";
const NEEDS_RIGHT = "Needs price rights. Ask your admin.";
const FAMILY = {
  id: "fam",
  name: "Acme Cola",
  unit: "case",
  pricePerUnit: "18.5",
  unitsPerBox: 12,
};
const bill = { initialName: "Cola", initialPrice: 13, initialCost: 10 };
const create = () => fireEvent.click(screen.getByRole("button", { name: "Create product" }));
const body = async () => {
  await waitFor(() => expect(sent).toHaveBeenCalledTimes(1));
  return sent.mock.calls[0][0];
};
const full = (props = {}) =>
  renderWithProviders(
    <ProductCreateModal isOpen onClose={jest.fn()} onCreated={jest.fn()} {...props} />,
  );
const inline = (props = {}) =>
  renderWithProviders(
    <InlineCreateProductModal isOpen onClose={jest.fn()} onCreated={jest.fn()} {...props} />,
  );
const pickUnit = (unit = "case") => userEvent.type(screen.getByLabelText(/^Unit \*/), unit);
const inlineUnit = () =>
  userEvent.type(screen.getByText("Unit *").parentElement!.querySelector("input")!, "case");
const fullPrice = () => document.getElementById("product-price") as HTMLInputElement;
const inlinePrice = () => screen.getByPlaceholderText("0.00") as HTMLInputElement;

beforeEach(() => {
  mayPrice = false;
  products = [];
  sent.mockReset();
  localStorage.clear();
});

describe("New product without the price right", () => {
  it("shows the price closed with both sentences and sends 0 and no cost, also from a bill", async () => {
    full(bill);
    await pickUnit();
    expect(fullPrice()).toBeDisabled();
    expect(fullPrice()).toHaveValue(null);
    expect(screen.getByText(MADE_WITHOUT)).toBeInTheDocument();
    expect(screen.getByText(NEEDS_RIGHT)).toBeInTheDocument();
    expect(fullPrice()).toHaveAccessibleDescription(`${MADE_WITHOUT} ${NEEDS_RIGHT}`);
    expect(screen.queryByText(/Suggested from/)).toBeNull();
    expect(screen.queryByLabelText(/^Price per piece/)).toBeNull();
    create();
    expect(await body()).toMatchObject({
      name: "Cola",
      pricePerUnit: "0",
      standardCost: undefined,
    });
  });

  it("standard costing: the cost is closed and the save goes through", async () => {
    full(bill);
    await pickUnit();
    fireEvent.change(screen.getByDisplayValue(/average/i), { target: { value: "STANDARD" } });
    expect(screen.getByPlaceholderText("e.g. 1.2500")).toBeDisabled();
    create();
    expect(await body()).toMatchObject({ costingMethod: "STANDARD", standardCost: undefined });
  });

  it("a flavor shows and sends the family's price", async () => {
    products = [FAMILY];
    full({ ...bill, defaultParentId: "fam" });
    await userEvent.type(screen.getByPlaceholderText(/"Chocolate"/), "Red");
    expect(fullPrice()).toBeDisabled();
    expect(fullPrice()).toHaveValue(18.5);
    expect(screen.queryByText(MADE_WITHOUT)).toBeNull();
    expect(screen.getByText(NEEDS_RIGHT)).toBeInTheDocument();
    create();
    expect(await body()).toMatchObject({ parentProductId: "fam", pricePerUnit: "18.5" });
  });
});

describe("New item in a sale, order, bill or count without the price right", () => {
  it("shows the price closed with both sentences and sends 0 and no cost, also from a bill", async () => {
    inline(bill);
    await inlineUnit();
    expect(inlinePrice()).toBeDisabled();
    expect(inlinePrice()).toHaveValue(null);
    expect(inlinePrice()).toHaveAccessibleDescription(`${MADE_WITHOUT} ${NEEDS_RIGHT}`);
    expect(screen.queryByText(/Suggested from/)).toBeNull();
    create();
    const b = await body();
    expect(b).toMatchObject({ name: "Cola", pricePerUnit: "0" });
    expect(b).not.toHaveProperty("standardCost");
  });

  it("the counter's Save is on", async () => {
    inline({ initialName: "Cola", requirePrice: true });
    await inlineUnit();
    expect(screen.queryByText("Enter a price to sell this item.")).toBeNull();
    create();
    expect(await body()).toMatchObject({ pricePerUnit: "0" });
  });

  it("a flavor shows and sends the family's price", async () => {
    products = [FAMILY];
    inline();
    await inlineUnit();
    await userEvent.click(screen.getByPlaceholderText(/Standalone product/));
    await userEvent.click(await screen.findByRole("option", { name: /Acme Cola/ }));
    await userEvent.type(screen.getByPlaceholderText(/"Chocolate"/), "Red");
    expect(inlinePrice()).toHaveValue(18.5);
    expect(screen.queryByText(MADE_WITHOUT)).toBeNull();
    create();
    expect(await body()).toMatchObject({ parentProductId: "fam", pricePerUnit: "18.5" });
  });
});

describe("with the price right", () => {
  beforeEach(() => {
    mayPrice = true;
  });

  it("New product: the bill's price is open and sent", async () => {
    full(bill);
    await pickUnit();
    expect(fullPrice()).toBeEnabled();
    expect(fullPrice()).toBeRequired();
    expect(screen.queryByText(NEEDS_RIGHT)).toBeNull();
    create();
    expect(await body()).toMatchObject({ pricePerUnit: "13.00" });
  });

  it("New item: the bill's price and cost are open and sent", async () => {
    inline(bill);
    await inlineUnit();
    expect(inlinePrice()).toBeEnabled();
    expect(screen.queryByText(NEEDS_RIGHT)).toBeNull();
    create();
    expect(await body()).toMatchObject({ pricePerUnit: "13.00", standardCost: "10" });
  });
});
