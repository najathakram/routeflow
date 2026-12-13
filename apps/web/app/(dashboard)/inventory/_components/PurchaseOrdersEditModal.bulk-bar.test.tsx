/**
 * W-1991 PR3a: the bulk bar on the purchase order lines while editing (selection, Set quantity, Remove, Clear).
 * No money here: cost actions are PR3b.
 */
import * as React from "react";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { PurchaseOrdersEditModal } from "./PurchaseOrdersEditModal";
import { PurchaseOrderReadOnlyLines } from "./PurchaseOrderReadOnlyLines";
import type { PurchaseOrder } from "./purchase-orders-shared";
import { bulkRemove, bulkSetQuantity, type EditLine } from "./purchase-orders-edit";
import { unitWords } from "@routeflow/pricing";

const UW = unitWords();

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
const products = [
  { id: "p1", name: "Widget", sku: "W-1", unitsPerBox: null },
  { id: "p2", name: "Cola 24", sku: "C-24", unitsPerBox: 24 },
];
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
const boxedItem = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  productId: "p2",
  qtyOrdered: "48",
  qtyReceived: "0",
  unitCost: "0.5",
  sku: null,
  ...extra,
});
const withItems = (items: unknown[], status = "SENT") =>
  ({ ...make(status), items }) as unknown as PurchaseOrder;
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
  screen
    .getAllByLabelText("Quantity")
    .filter((q) => !q.closest('[role="region"]')) // the bar's own box is not a line
    .map((q) => Number((q as HTMLInputElement).value));
const bar = () => screen.getByRole("region", { name: "Bulk actions" });
const setQuantity = (n: string) => {
  fireEvent.click(within(bar()).getByRole("button", { name: "Set quantity" }));
  fireEvent.change(within(bar()).getByLabelText("Quantity"), {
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

  it("refuses a quantity under the editor minimum and changes nothing", () => {
    open(make());
    pick(1);
    setQuantity("0.0001");
    expect(quantities()).toEqual([10, 10, 10]);
    expect(screen.getByText("Enter a quantity of at least 0.001.")).toBeInTheDocument();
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
    fireEvent.click(screen.getByLabelText("Select all"));
    fireEvent.click(within(bar()).getByRole("button", { name: "Remove" }));
    expect(quantities()).toEqual([10]);
    expect(
      screen.getByText("1 line skipped: an order needs at least one line."),
    ).toBeInTheDocument();
  });

  it("select all selects every line; Clear empties the selection and hides the bar", () => {
    open(make());
    fireEvent.click(screen.getByLabelText("Select all"));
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

  it("boxed Set quantity: boxes set, pieces cleared, Save sends boxes with the cost per box unchanged", () => {
    open(withItems([item("i1"), boxedItem("b1", { qtyOrdered: "51" })]));
    pick(2);
    setQuantity("5");
    expect(screen.getByLabelText(UW.pack.other)).toHaveValue(5);
    expect(screen.getByLabelText(`Extra ${UW.base.lowerOther}`)).toHaveValue(0);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const boxed = mockMutate.mock.calls[0][0].items[1];
    expect(boxed).toMatchObject({ packSize: 24, caseCost: 12, cases: 5, loosePieces: 0 });
    expect(boxed.cases * boxed.packSize).toBe(120);
  });

  it("2.5 is skipped and counted on a boxed line and applied on a per-piece line", () => {
    open(withItems([item("i1"), boxedItem("b1")]));
    pick(1);
    pick(2);
    setQuantity("2.5");
    expect(screen.getByLabelText("Quantity")).toHaveValue(2.5);
    expect(screen.getByLabelText(UW.pack.other)).toHaveValue(2);
    expect(
      screen.getByText("1 line skipped: a boxed line takes a whole number of boxes."),
    ).toBeInTheDocument();
  });

  it("Remove keeps arrived lines and counts them, one and many", () => {
    open(withItems([item("i1"), item("i2", "8"), item("i3", "8")], "PARTIAL"));
    pick(1);
    pick(2);
    fireEvent.click(within(bar()).getByRole("button", { name: "Remove" }));
    expect(quantities()).toEqual([10, 10]);
    expect(
      screen.getByText("1 line skipped: a line that has arrived can't be removed."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("Select all"));
    fireEvent.click(within(bar()).getByRole("button", { name: "Remove" }));
    expect(quantities()).toEqual([10, 10]);
    expect(
      screen.getByText("2 lines skipped: a line that has arrived can't be removed."),
    ).toBeInTheDocument();
  });

  it("the stored pack wins over the product's current pack", () => {
    open(
      withItems(
        [boxedItem("b1", { packSize: 12, qtyOrdered: "48", qtyReceived: "30" })],
        "PARTIAL",
      ),
    );
    pick(1);
    setQuantity("2"); // 2 x 12 = 24 pieces is under the 30 that arrived (2 x 24 would not be)
    expect(screen.getByLabelText(UW.pack.other)).toHaveValue(4);
    expect(
      screen.getByText("1 line skipped: the quantity is below what already arrived."),
    ).toBeInTheDocument();
    setQuantity("3"); // 36 pieces
    expect(screen.getByLabelText(UW.pack.other)).toHaveValue(3);
  });

  it("a result over the editor maximum is skipped on a per-piece line", () => {
    open(withItems([item("i1"), boxedItem("b1")]));
    pick(1);
    setQuantity("10000000");
    expect(quantities()).toEqual([10]);
    expect(
      screen.getByText("1 line skipped: the quantity is more than a line can hold."),
    ).toBeInTheDocument();
  });

  it("the editor maximum counts a boxed line in pieces (boxes x pack), not boxes", () => {
    open(withItems([item("i1"), boxedItem("b1")]));
    pick(2);
    setQuantity("416667"); // x 24 = 10,000,008 pieces, over 9,999,999
    expect(screen.getByLabelText(UW.pack.other)).toHaveValue(2);
    expect(
      screen.getByText("1 line skipped: the quantity is more than a line can hold."),
    ).toBeInTheDocument();
    setQuantity("416666"); // x 24 = 9,999,984 pieces
    expect(screen.getByLabelText(UW.pack.other)).toHaveValue(416666);
  });

  it("the bar's Quantity box is labelled, and says boxed lines take whole boxes", () => {
    open(withItems([item("i1"), boxedItem("b1")]));
    pick(1);
    fireEvent.click(within(bar()).getByRole("button", { name: "Set quantity" }));
    expect(within(bar()).getByText("Quantity")).toBeInTheDocument();
    expect(screen.queryByText("Boxed lines take this as whole boxes.")).toBeNull();
    pick(2);
    expect(screen.getByText("Boxed lines take this as whole boxes.")).toBeInTheDocument();
  });

  it("the boxed hint is the Quantity box's description, for screen readers", () => {
    open(withItems([item("i1"), boxedItem("b1")]));
    pick(2);
    fireEvent.click(within(bar()).getByRole("button", { name: "Set quantity" }));
    expect(within(bar()).getByLabelText("Quantity")).toHaveAccessibleDescription(
      "Boxed lines take this as whole boxes.",
    );
  });

  it("select all has its own visible text, and the Line Items title is not a tick box", () => {
    open(make());
    expect(screen.getByText("Select all")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Line Items"));
    expect(screen.queryByRole("region", { name: "Bulk actions" })).toBeNull();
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

describe("the four skip sentences read right at 1 and at 2", () => {
  const line = (over: Partial<EditLine> = {}): EditLine => ({
    id: "x",
    productId: "p1",
    qty: "10",
    unitCost: "3",
    boxes: "",
    pieces: "",
    received: 0,
    ...over,
  });
  const all = (n: number) => new Set(Array.from({ length: n }, (_, i) => i));
  const pack = (id: string) => (id === "p2" ? 24 : 0);
  const cases: [string, (n: number) => { skipped: string[] }, string][] = [
    [
      "whole boxes",
      (n) =>
        bulkSetQuantity(
          Array.from({ length: n }, () => line({ productId: "p2" })),
          all(n),
          2.5,
          pack,
        ),
      "a boxed line takes a whole number of boxes",
    ],
    [
      "below arrived",
      (n) =>
        bulkSetQuantity(
          Array.from({ length: n }, () => line({ received: 8 })),
          all(n),
          5,
          pack,
        ),
      "the quantity is below what already arrived",
    ],
    [
      "too big",
      (n) =>
        bulkSetQuantity(
          Array.from({ length: n }, () => line()),
          all(n),
          10_000_000,
          pack,
        ),
      "the quantity is more than a line can hold",
    ],
    [
      "arrived on remove",
      (n) =>
        bulkRemove(
          Array.from({ length: n }, () => line({ received: 8 })),
          all(n),
        ),
      "a line that has arrived can't be removed",
    ],
  ];
  it("an infinite quantity is skipped as too big, never stored", () => {
    const done = bulkSetQuantity([line()], all(1), Infinity, pack);
    expect(done.lines[0].qty).toBe("10");
    expect(done.skipped).toEqual(["1 line skipped: the quantity is more than a line can hold."]);
  });

  it.each(cases)("%s", (_n, run, why) => {
    expect(run(1).skipped).toEqual([`1 line skipped: ${why}.`]);
    expect(run(2).skipped).toEqual([`2 lines skipped: ${why}.`]);
  });
});
