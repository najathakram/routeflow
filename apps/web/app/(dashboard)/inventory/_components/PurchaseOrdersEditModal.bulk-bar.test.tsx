/**
 * W-1991 PR3a: the bulk bar on the purchase order lines while editing (selection, Set quantity, Remove, Clear).
 * No money here: cost actions are PR3b.
 */
import * as React from "react";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { PurchaseOrdersEditModal } from "./PurchaseOrdersEditModal";
import { PurchaseOrderReadOnlyLines } from "./PurchaseOrderReadOnlyLines";
import type { PurchaseOrder } from "./purchase-orders-shared";

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
const mockMutate = jest.fn();
let mockDetail: PurchaseOrder;
jest.mock("@/lib/api/inventory", () => ({
  useUpdatePurchaseOrder: () => ({ mutate: mockMutate, isPending: false }),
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

const suppliers = [{ id: "s1", name: "Acme Supply", isActive: true }];
const products = [{ id: "p1", name: "Widget", sku: "W-1", unitsPerBox: null }];
const item = (id: string, received = "0") => ({
  id,
  productId: "p1",
  qtyOrdered: "10",
  qtyReceived: received,
  unitCost: "3",
  sku: null,
});
const make = (status = "SENT", received = "0"): PurchaseOrder =>
  ({
    id: "po1",
    poNumber: "PO-0007",
    supplier: suppliers[0],
    status,
    totalAmount: "90.00",
    expectedDate: null,
    notes: null,
    createdAt: "2026-09-01",
    vendorBill: null,
    items: [item("i1"), item("i2"), item("i3", received)],
  }) as unknown as PurchaseOrder;
const open = (p: PurchaseOrder, onClose = jest.fn()) => {
  mockDetail = p;
  render(
    <PurchaseOrdersEditModal
      po={p}
      suppliers={suppliers as never}
      products={products as never}
      onClose={onClose}
      inline
    />,
  );
  return onClose;
};
const pick = (n: number) => fireEvent.click(screen.getByLabelText(`Select line ${n}`));
const quantities = () =>
  screen.getAllByLabelText("Quantity").map((q) => Number((q as HTMLInputElement).value));
const bar = () => screen.getByRole("region", { name: "Bulk actions" });
const setQuantity = (n: string) => {
  fireEvent.click(within(bar()).getByRole("button", { name: "Set quantity" }));
  fireEvent.change(screen.getByLabelText("Quantity for the selected lines"), {
    target: { value: n },
  });
  fireEvent.click(within(bar()).getByRole("button", { name: "Apply" }));
};

beforeEach(() => mockMutate.mockClear());

describe("bulk bar on the purchase order lines", () => {
  it("shows no bar until a line is selected", () => {
    open(make());
    expect(screen.queryByRole("region", { name: "Bulk actions" })).toBeNull();
    pick(1);
    expect(within(bar()).getByText("1 selected")).toBeInTheDocument();
  });

  it("Set quantity changes only the selected lines, and Save sends them", () => {
    open(make());
    pick(1);
    pick(2);
    expect(within(bar()).getByText("2 selected")).toBeInTheDocument();
    setQuantity("5");
    expect(quantities()).toEqual([5, 5, 10]);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(mockMutate).toHaveBeenCalledTimes(1);
    const sent = mockMutate.mock.calls[0][0];
    expect(sent.items.map((i: { qtyOrdered: number }) => i.qtyOrdered)).toEqual([5, 5, 10]);
  });

  it("skips and counts a line the rules refuse, and says why", () => {
    open(make("PARTIAL", "8"));
    pick(1);
    pick(3);
    setQuantity("5");
    expect(quantities()).toEqual([5, 10, 10]);
    expect(
      screen.getByText("1 line skipped: the quantity is below what already arrived."),
    ).toBeInTheDocument();
  });

  it("refuses a quantity that is not above zero and changes nothing", () => {
    open(make());
    pick(1);
    setQuantity("0");
    expect(quantities()).toEqual([10, 10, 10]);
    expect(screen.getByText("Enter a quantity above zero.")).toBeInTheDocument();
  });

  it("Remove takes the selected lines out, and Cancel then Discard saves nothing", () => {
    const onClose = open(make());
    pick(1);
    pick(2);
    fireEvent.click(within(bar()).getByRole("button", { name: "Remove" }));
    expect(quantities()).toEqual([10]);
    expect(screen.queryByRole("region", { name: "Bulk actions" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it("Remove never empties the order: the last line stays and is counted", () => {
    open(make());
    fireEvent.click(screen.getByLabelText("Select all lines"));
    fireEvent.click(within(bar()).getByRole("button", { name: "Remove" }));
    expect(quantities()).toEqual([10]);
    expect(
      screen.getByText("1 line skipped: an order needs at least one line."),
    ).toBeInTheDocument();
  });

  it("select all selects every line; Clear empties the selection and hides the bar", () => {
    open(make());
    fireEvent.click(screen.getByLabelText("Select all lines"));
    expect(within(bar()).getByText("3 selected")).toBeInTheDocument();
    fireEvent.click(within(bar()).getByRole("button", { name: "Clear" }));
    expect(screen.queryByRole("region", { name: "Bulk actions" })).toBeNull();
    expect(screen.getByLabelText("Select line 1")).not.toBeChecked();
  });

  it("removing one line by its own X keeps the other ticks on the right lines", () => {
    open(make());
    pick(3);
    fireEvent.click(screen.getAllByRole("button", { name: "Remove line" })[0]);
    expect(screen.getByLabelText("Select line 2")).toBeChecked();
    expect(screen.getByLabelText("Select line 1")).not.toBeChecked();
  });

  it("a bulk action marks the form unsaved: Escape asks Discard your changes?", () => {
    const onClose = open(make());
    pick(1);
    setQuantity("5");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByText("Discard your changes?")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("selecting alone changes nothing: Escape closes at once", () => {
    const onClose = open(make());
    pick(1);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("not editing (the read-only lines): no checkboxes and no bar", () => {
    render(
      <PurchaseOrderReadOnlyLines
        items={make().items}
        catalogById={new Map()}
        status="SENT"
        costHidden={false}
      />,
    );
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("region", { name: "Bulk actions" })).toBeNull();
  });
});
