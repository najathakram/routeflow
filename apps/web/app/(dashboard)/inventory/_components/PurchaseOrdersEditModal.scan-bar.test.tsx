/**
 * B1526: resuming a DRAFT purchase order must offer the same "scan or type to add items" bar as Create,
 * with the same rules (a new product adds a line, a product already on a line bumps it, the box or
 * piece level comes from the scanned code), and the save keeps the old lines beside the new ones.
 */
import * as React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PurchaseOrdersEditModal } from "./PurchaseOrdersEditModal";
import type { PurchaseOrder } from "./purchase-orders-shared";
import { unitWords } from "@routeflow/pricing";

const UW = unitWords();

jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast: mockToast }) };
});
const mockToast = jest.fn();
const mutate = jest.fn();
let mockDetail: PurchaseOrder | undefined;
jest.mock("@/lib/api/inventory", () => ({
  useUpdatePurchaseOrder: () => ({ mutate, isPending: false }),
  usePurchaseOrder: () => ({ data: mockDetail, isError: false }),
  useStockPositions: () => ({
    data: new Map(),
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: [] }, isFetching: false }),
}));
const mockResolve = jest.fn();
jest.mock("@/lib/barcode-resolve", () => ({
  ...jest.requireActual("@/lib/barcode-resolve"),
  resolveProductByCode: (...a: unknown[]) => mockResolve(...a),
}));

const suppliers = [{ id: "s1", name: "Acme Supply", isActive: true }];
const products = [
  { id: "p1", name: "Widget", sku: "W-1", unitsPerBox: null },
  { id: "p2", name: "Boxed Gadget", sku: "G-1", unitsPerBox: 12 },
];
const hit = (product: object) => ({ product, source: "barcode" as const });
const widget = { id: "p1", name: "Widget", unitsPerBox: null, barcode: "111" };
const gadget = { id: "p2", name: "Boxed Gadget", unitsPerBox: 12, barcode: "222" };

const draft = (): PurchaseOrder => ({
  id: "po1",
  poNumber: "PO-2026-0001",
  supplier: suppliers[0],
  status: "DRAFT",
  totalAmount: "30.00",
  expectedDate: "2026-10-01T00:00:00.000Z",
  createdAt: "2026-09-01",
  items: [
    {
      id: "i1",
      productId: "p1",
      qtyOrdered: "10",
      qtyReceived: "0",
      unitCost: "3",
      sku: null,
      packSize: null,
    },
  ],
});
const open = () => {
  mockDetail = draft();
  render(
    <PurchaseOrdersEditModal
      po={mockDetail}
      suppliers={suppliers}
      products={products}
      onClose={mockClose}
    />,
  );
};
const mockClose = jest.fn();
const bar = () => screen.getByLabelText("Scan or type to add items");
const scan = (code: string) => {
  fireEvent.change(bar(), { target: { value: code } });
  fireEvent.keyDown(bar(), { key: "Enter" });
};

beforeEach(() => {
  jest.clearAllMocks();
  mutate.mockImplementation((_v, opts) => opts?.onSuccess?.());
});

describe("B1526: the Edit modal of a DRAFT purchase order scans like Create", () => {
  it("renders the scan bar", () => {
    open();
    expect(bar()).toBeEnabled();
  });

  it("a new product adds a line and a repeat scan bumps that line", async () => {
    open();
    mockResolve.mockResolvedValue(hit(gadget));
    scan("222");
    await waitFor(() => expect(screen.getByLabelText(UW.pack.other)).toHaveValue(1));
    scan("222");
    await waitFor(() => expect(screen.getByLabelText(UW.pack.other)).toHaveValue(2));
    expect(screen.getAllByLabelText("Product")).toHaveLength(2); // the old line + ONE new line
  });

  it("a product already on a saved line bumps that line, never a second line", async () => {
    open();
    mockResolve.mockResolvedValue(hit(widget));
    scan("111");
    await waitFor(() => expect(screen.getByLabelText("Quantity")).toHaveValue(11));
    expect(screen.getAllByLabelText("Product")).toHaveLength(1);
  });

  it("saves the old lines plus the scanned one, the old line still by its id", async () => {
    open();
    mockResolve.mockResolvedValue(hit(gadget));
    scan("222");
    await waitFor(() => expect(screen.getByLabelText(UW.pack.other)).toHaveValue(1));
    fireEvent.change(screen.getByLabelText(`Cost per ${UW.pack.lower}`), {
      target: { value: "12" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(mutate).toHaveBeenCalledTimes(1);
    const items = mutate.mock.calls[0][0].items;
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      id: "i1",
      productId: "p1",
      qtyOrdered: 10,
      unitCost: 3,
      sku: null,
      packSize: null,
    });
    expect(items[1]).toMatchObject({ productId: "p2", cases: 1, loosePieces: 0, caseCost: 12 });
    expect(items[1]).not.toHaveProperty("id");
  });

  it("refuses a scanned line with no cost, exactly as Create does: no save, the same message", async () => {
    open();
    mockResolve.mockResolvedValue(hit(gadget));
    scan("222");
    await waitFor(() => expect(screen.getByLabelText(UW.pack.other)).toHaveValue(1));
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(mutate).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith({
      title: "Validation",
      description: "Add a cost for line 2.",
      variant: "warning",
    });
  });

  it("Enter in a Quantity field never saves the order", async () => {
    const user = userEvent.setup();
    open();
    // A REAL change first (10 -> 105), so an implicit submit would build a payload and call mutate.
    await user.type(screen.getByLabelText("Quantity"), "5{Enter}");
    expect(screen.getByLabelText("Quantity")).toHaveValue(105);
    expect(mutate).not.toHaveBeenCalled();
    expect(mockClose).not.toHaveBeenCalled();
  });
});
