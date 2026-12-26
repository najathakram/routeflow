/**
 * W-3008: a line sold before its product's pack changed (`ownPack`) counts the old size, so the goods scanned or picked now
 * open their own line at today's price. On master they raised the old line: a case came off the shelf as 1 piece.
 */
import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import type { OrderItem } from "@/lib/api/orders";
import {
  buildEditItemFromLine,
  EditableLineItems,
  type EditItemState,
} from "./_components/order-line-edit";

const mockProduct = {
  id: "p-cola",
  name: "Sample Cola",
  kind: "STANDARD",
  unit: "Pack",
  pricePerUnit: "30.00",
  unitsPerBox: 24 as number | null,
  isActive: true,
};
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => false,
  useProductUnits: () => ({ data: [] }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [mockProduct] } }),
}));

const stored = (qty: number, ownPack?: number) =>
  buildEditItemFromLine({
    id: "old",
    productId: "p-cola",
    qty,
    unitPrice: 5,
    subtotal: qty * 5,
    ...(ownPack ? { ownPack } : {}),
    product: { name: "Sample Cola", unit: "Pack", unitsPerBox: mockProduct.unitsPerBox },
  } as unknown as OrderItem);

let items: EditItemState[] = [];
function Harness({ start }: { start: EditItemState[] }) {
  const [state, setState] = React.useState(start);
  items = state;
  return (
    <EditableLineItems
      items={state}
      onChange={setState}
      onAdd={(item) => setState((prev) => [...prev, item])}
      onDelete={() => {}}
      canEditPrice={false}
      tierPriceFor={() => 27}
      isSpecialTierFor={() => true}
      tierForProductId={() => 1}
      pricingReady
    />
  );
}
const add = async () => {
  fireEvent.change(screen.getByPlaceholderText(/scan barcode or type name/i), {
    target: { value: "cola" },
  });
  const hits = await screen.findAllByRole("button", { name: /Sample Cola/ });
  fireEvent.mouseDown(hits[hits.length - 1]);
  await waitFor(() =>
    expect(screen.getByPlaceholderText(/scan barcode or type name/i)).toHaveValue(""),
  );
};
const seen = () => items.map((i) => [i.id === "old" ? "old" : "new", i.qty, i.unitPrice]);

beforeEach(() => {
  Element.prototype.scrollIntoView = jest.fn();
});

describe("order edit: adding a product whose older line was sold in another size (W-3008)", () => {
  it.each([
    ["4 singles, now a pack of 24", 24, 4, 1],
    ["2 packs of 24, now sold singly", null, 2, 24],
  ])(
    "%s: the add opens its own line at the customer's price, a second add raises that line",
    async (_name, pack, qty, own) => {
      mockProduct.unitsPerBox = pack;
      renderWithProviders(<Harness start={[stored(qty, own)]} />);
      await add();
      expect(seen()).toEqual([
        ["old", qty, 5],
        ["new", 1, 27],
      ]);
      await add();
      expect(seen()).toEqual([
        ["old", qty, 5],
        ["new", 2, 27],
      ]);
    },
  );

  it("no pack change since the sale: the add raises the old line, as before", async () => {
    mockProduct.unitsPerBox = 24;
    renderWithProviders(<Harness start={[stored(2)]} />);
    await add();
    expect(seen()).toEqual([["old", 3, 5]]);
  });

  it("an old line swapped to another product holds today's size: the add raises it", async () => {
    mockProduct.unitsPerBox = 24;
    const swapped = { ...stored(4, 1), originalProductId: "p-other" };
    renderWithProviders(<Harness start={[swapped]} />);
    await add();
    expect(seen()).toEqual([["old", 5, 5]]);
  });
});
