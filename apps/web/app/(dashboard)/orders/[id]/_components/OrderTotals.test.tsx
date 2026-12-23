import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { orderLines } from "./OrderLines";
import { OrderEditTotals } from "./OrderEditTotals";

// W-2719: "Total by product" on the order page, viewing and editing.

const mockGet = jest.fn((_url: string) => Promise.resolve({ data: {} }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (url: string) => mockGet(url) },
}));
let mockRole = "OPERATOR";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { role: mockRole } }),
}));
jest.mock("./OrderLineItemsTable", () => ({ OrderLineItemsTable: () => <p>table</p> }));
jest.mock("./OrderLineItemCards", () => ({ OrderLineItemCards: () => <p>cards</p> }));
let mockStored: Array<Record<string, unknown>> = [];
jest.mock("@/lib/api/orders", () => ({
  useOrder: () => ({ data: { lineItems: mockStored } }),
}));

const product = (id: string, upb: number | null = null) => ({
  id,
  name: id,
  parentProductId: "fam",
  parent: { name: "Acme Pod" },
  unit: "each",
  unitsPerBox: upb,
});
const row = (id: string, qty: number, over: object = {}) => ({
  id,
  productId: id,
  product: product(id),
  qty,
  status: "PENDING",
  ...over,
});
const block = () => screen.queryByRole("region", { name: "Total by product" });

describe.each([false, true])("order page lines (cards: %s)", (cards) => {
  const View = orderLines(cards) as React.ComponentType<any>;
  const rows = [row("a", 2), row("b", 3), row("c", 4, { status: "CANCELLED" })];

  it("one block, cancelled lines left out", async () => {
    renderWithProviders(<View lineItems={rows} orderStatus="CONFIRMED" total={0} />);
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod5 pcs"));
    expect(screen.getAllByRole("region", { name: "Total by product" })).toHaveLength(1);
  });

  it("a signed-in customer sees no block and asks for no settings", async () => {
    mockRole = "CUSTOMER";
    mockGet.mockClear();
    renderWithProviders(<View lineItems={rows} orderStatus="CONFIRMED" total={0} />);
    await new Promise((r) => setTimeout(r, 20));
    expect(block()).toBeNull();
    expect(mockGet).not.toHaveBeenCalledWith("/settings");
    mockRole = "OPERATOR";
  });

  it("a cancelled order counts every line, like its Total quantity", async () => {
    renderWithProviders(<View lineItems={rows} orderStatus="CANCELLED" total={0} />);
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod9 pcs"));
  });
});

describe("editing an order's lines", () => {
  const item = (id: string, qty: number, over: object = {}) =>
    ({ id, productId: id, qty, unitsPerBox: null, boxSplit: false, ...over }) as any;

  it("splits boxes, drops cancelled lines, and reads a locked line from the order", async () => {
    mockStored = [
      row("a", 25, { product: product("a", 10), boxes: 2, pieces: 5 }),
      row("b", 3),
      row("c", 1),
    ];
    renderWithProviders(
      <OrderEditTotals
        orderId="o1"
        items={[
          // locked: the form's count is not the line's
          item("a", 0, { countLocked: true }),
          item("b", 5),
          item("c", 1, { cancelled: true }),
        ]}
      />,
    );
    await waitFor(() => expect(block()).toHaveTextContent("Acme Pod30 pcs"));
  });
});
