import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import type { OrderItem } from "@/lib/api/orders";
import { EditableLineItems, type EditItemState } from "./_components/order-line-edit";

/** W-3158 on the order edit page: goods that already left are named before Save, and are not asked of the shelf again. */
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
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { get: (...a: unknown[]) => mockGet(...a) } }));

const line = (qty: number, over: Partial<EditItemState> = {}): EditItemState => ({
  ...{ id: "a", originalProductId: "p1", originalProductName: "Widget", originalQty: 144 },
  ...{ productId: "p1", productName: "Widget", qty, unitPrice: 10, basePrice: 10 },
  ...{ originalUnitPrice: 10, cancelled: false, unit: "each", unitsPerBox: null, boxSplit: false },
  priceType: "STANDARD",
  ...over,
});
const added = (qty: number) => line(qty, { id: "new-1", isNew: true, originalQty: 0 });
const SAVED = [{ id: "a", productId: "p1", qty: 144, status: "DELIVERED" }] as OrderItem[];

function open(
  items: EditItemState[],
  savedLines: OrderItem[],
  stock = 856,
  orderStatus = "DELIVERED",
  back = 0,
) {
  mockGet.mockImplementation(async (url: string) => {
    if (url === "/orders/stock-availability")
      return {
        data: { allowOversell: false, items: [{ productId: "p1", availablePieces: stock }] },
      };
    if (url === "/orders/o1/goods-out") {
      const asked = savedLines.length ? 144 : 0;
      const out = { booked: 144, out: 144, kept: 144, back, packed: false };
      return { data: [{ productId: "p1", asked, ...out }] };
    }
    return { data: {} };
  });
  const no = () => undefined;
  return renderWithProviders(
    <EditableLineItems
      {...{ items, savedLines, orderStatus, orderId: "o1", canEditPrice: true, pricingReady: true }}
      {...{ onChange: no, onAdd: no, onDelete: no, tierPriceFor: () => 10 }}
      {...{ isSpecialTierFor: () => false, tierForProductId: () => 1 }}
    />,
  );
}
beforeEach(() => jest.clearAllMocks());
const said = /already left your stock for this order/;

describe("order edit: goods already out", () => {
  it.each([
    ["taken off before", [added(48)], [] as OrderItem[]],
    ["with no count on record, taken off in this edit", [added(48)], SAVED],
    [
      "with no count on record, marked not available in this edit",
      [line(144, { cancelled: true }), added(48)],
      SAVED,
    ],
  ])(
    "%s, 48 added: the sentence, and no 'won't save' for goods that are out",
    async (_n, items, was) => {
      open(items, was, 10);
      expect(await screen.findByText(said)).toHaveTextContent(
        "144 already left your stock for this order, and these 48 count as part of them. Stock stays at 10. If these are 48 more, lower the stock count by 48 after you save.",
      );
      await waitFor(() => expect(screen.queryByText(/won't save/)).toBeNull());
    },
  );

  it.each([
    ["48 beside the 144", [line(144), added(48)], "DELIVERED"],
    ["the 144 raised to 200 in place", [line(200)], "DELIVERED"],
    ["a counted 144 corrected off, 48 added: 96 go back", [added(48)], "DELIVERED", 144],
    ["not delivered yet", [added(48)], "CONFIRMED"],
  ] as [string, EditItemState[], string, number?][])(
    "%s: no sentence",
    async (_n, items, status, back = 0) => {
      open(items, SAVED, 856, status, back);
      await screen.findAllByTestId("line-stock");
      if (status === "DELIVERED")
        await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/orders/o1/goods-out"));
      await new Promise((r) => setTimeout(r, 20));
      expect(screen.queryByText(said)).toBeNull();
    },
  );
});
