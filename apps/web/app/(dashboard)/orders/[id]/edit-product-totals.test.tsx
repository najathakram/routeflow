import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { EditableLineItems, type EditItemState } from "./_components/order-line-edit";

// W-2719: editing an order shows "Total by product" below the add rows, with the real components.

window.HTMLElement.prototype.scrollIntoView = jest.fn();

const pod = (id: string) => ({
  id,
  name: id,
  unit: "each",
  unitsPerBox: 10,
  pricePerUnit: 10,
  parentProductId: "fam",
  parent: { name: "Acme Pod" },
});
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
  useProducts: () => ({ data: { data: [pod("plum")] } }),
}));
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useOrder: () => ({
    data: { lineItems: [{ id: "li-1", productId: "lime", product: pod("lime") }] },
  }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (url: string) => ({ data: url === "/products/plum" ? pod("plum") : {} })),
  },
}));

const lime: EditItemState = {
  id: "li-1",
  originalProductId: "lime",
  originalProductName: "Lime",
  originalQty: 20,
  productId: "lime",
  productName: "Lime",
  qty: 20,
  unitPrice: 10,
  basePrice: 10,
  originalUnitPrice: 10,
  cancelled: false,
  unit: "each",
  unitsPerBox: 10,
  boxSplit: true,
  priceType: "STANDARD",
};

function Harness() {
  const [items, setItems] = React.useState([lime]);
  return (
    <EditableLineItems
      orderId="o-1"
      items={items}
      onChange={setItems}
      onAdd={(item) => setItems((prev) => [...prev, item])}
      onDelete={() => {}}
      canEditPrice
      tierPriceFor={() => 10}
      isSpecialTierFor={() => false}
      tierForProductId={() => 1}
      pricingReady
    />
  );
}

it("a box added by search counts as a whole box: 3 boxes, 30 pieces", async () => {
  renderWithProviders(<Harness />);
  fireEvent.change(screen.getByPlaceholderText("Scan barcode or type name…"), {
    target: { value: "plu" },
  });
  fireEvent.mouseDown(await screen.findByRole("button", { name: /plum/i }));
  const block = () => screen.getByRole("region", { name: "Total by product" });
  await waitFor(() => expect(block()).toHaveTextContent(/Acme Pod30\spcs3\sboxes/));
  const addRow = screen.getByRole("button", { name: /add custom item/i });
  expect(addRow.compareDocumentPosition(block())).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
});
