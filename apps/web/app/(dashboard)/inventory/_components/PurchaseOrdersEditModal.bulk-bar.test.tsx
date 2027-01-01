/**
 * W-1991 PR3a: the bulk bar on the purchase order lines while editing (selection, Set quantity, Remove, Clear).
 * PR3b adds the cost actions (Set cost, Change cost by %), at the bottom: money, 4 dp via roundUnitCost.
 */
import * as React from "react";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { PurchaseOrdersEditModal } from "./PurchaseOrdersEditModal";
import { PurchaseOrderReadOnlyLines } from "./PurchaseOrderReadOnlyLines";
import type { PurchaseOrder } from "./purchase-orders-shared";
import {
  bulkChangeCost,
  bulkRemove,
  bulkSetCost,
  bulkSetQuantity,
  MAX_COST,
  type EditLine,
} from "./purchase-orders-edit";
import { roundUnitCost, unitWords } from "@routeflow/pricing";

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

describe("cost actions on the bulk bar (W-1991 PR3b)", () => {
  const costs = () =>
    screen.getAllByLabelText(/^Cost per /).map((c) => (c as HTMLInputElement).value);
  const act = (button: string, label: string, value: string, apply = true) => {
    const opener = within(bar()).getByRole("button", { name: button });
    if (opener.getAttribute("aria-expanded") !== "true") fireEvent.click(opener);
    fireEvent.change(within(bar()).getByLabelText(label), { target: { value } });
    if (apply) fireEvent.click(within(bar()).getByRole("button", { name: "Apply" }));
  };
  const setCostTo = (v: string, apply = true) => act("Set cost", "Cost", v, apply);
  const byPercent = (v: string, apply = true) => act("Change cost by %", "Percent", v, apply);
  // a stored line always reads back a cost (a blank one is 0), so a line with NO cost is one the operator cleared
  const clearCost = (n: number) =>
    fireEvent.change(screen.getAllByLabelText(/^Cost per /)[n - 1], { target: { value: "" } });
  const priced = (id: string, unitCost: string) => ({ ...item(id), unitCost });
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

  it("a piece cost of 0.0833 plus 10% is 0.0916, at 4 dp", () => {
    open(withItems([priced("i1", "0.0833")]));
    pick(1);
    byPercent("10");
    expect(costs()).toEqual(["0.0916"]);
  });

  it("a 4 dp cost keeps its 4 dp through two percent changes (no drift to 2 dp)", () => {
    const up = roundUnitCost(1.2345 * 1.1);
    const down = roundUnitCost(up * 0.9);
    expect([up, down]).toEqual([1.358, 1.2222]);
    open(withItems([priced("i1", "1.2345")]));
    pick(1);
    byPercent("10");
    expect(costs()).toEqual([String(up)]);
    byPercent("-10");
    expect(costs()).toEqual([String(down)]);
  });

  it.each([
    ["a percent alone leaves the pack as stored", false, { caseCost: 13.2 }],
    [
      "a cost typed on the line, then a percent, states the box",
      true,
      { caseCost: 52.8, packStated: true },
    ],
  ])("W-3632: %s", (_name, typed, want) => {
    open(withItems([boxedItem("b1")]));
    if (typed) fireEvent.change(screen.getByLabelText(/^Cost per /), { target: { value: "48" } });
    pick(1);
    byPercent("10");
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const rest = { id: "b1", productId: "p2", packSize: 24, cases: 2, loosePieces: 0, sku: null };
    expect(mockMutate.mock.calls[0][0].items).toEqual([{ ...rest, ...want }]);
  });

  it("a boxed line changes its CASE cost, a per-piece line its piece cost; Save sends both", () => {
    open(withItems([priced("i1", "0.5"), boxedItem("b1", { unitCost: "0.5" })]));
    fireEvent.click(screen.getByLabelText("Select all"));
    byPercent("10");
    expect(costs()).toEqual(["0.55", "13.2"]);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const [piece, boxed] = mockMutate.mock.calls[0][0].items;
    expect(piece.unitCost).toBe(0.55);
    expect(boxed).toMatchObject({ packSize: 24, caseCost: 13.2, cases: 2, loosePieces: 0 });
  });

  it("minus 100 percent makes the cost 0; minus 101 is refused and changes nothing", () => {
    open(withItems([priced("i1", "3")]));
    pick(1);
    byPercent("-101");
    expect(costs()).toEqual(["3"]);
    expect(screen.getByText("Enter a percent of -100 or more.")).toBeInTheDocument();
    byPercent("-100");
    expect(costs()).toEqual(["0"]);
  });

  it("a result over the cost maximum is skipped and counted, at 1 and at 2", () => {
    const why = "the new cost would be outside 0 to 999,999";
    open(withItems([priced("i1", "600000"), priced("i2", "3")]));
    pick(1);
    pick(2);
    byPercent("100");
    expect(costs()).toEqual(["600000", "6"]);
    expect(screen.getByText(`1 line skipped: ${why}.`)).toBeInTheDocument();
    for (const n of [1, 2]) {
      const done = bulkChangeCost(
        Array.from({ length: n }, () => line({ unitCost: "600000" })),
        all(n),
        100,
      );
      expect(done.skipped).toEqual([`${n} line${n > 1 ? "s" : ""} skipped: ${why}.`]);
    }
  });

  it("a line with no cost is skipped and counted, at 1 and at 2", () => {
    const why = "a line with no cost can't be changed by a percent";
    open(withItems([priced("i1", "5"), priced("i2", "3")]));
    clearCost(1);
    pick(1);
    pick(2);
    byPercent("10");
    expect(costs()).toEqual(["", "3.3"]);
    expect(screen.getByText(`1 line skipped: ${why}.`)).toBeInTheDocument();
    for (const [n, cost] of [
      [1, ""],
      [2, "abc"],
    ] as const) {
      const done = bulkChangeCost(
        Array.from({ length: n }, () => line({ unitCost: cost })),
        all(n),
        10,
      );
      expect(done.skipped).toEqual([`${n} line${n > 1 ? "s" : ""} skipped: ${why}.`]);
      expect(done.lines.map((l) => l.unitCost)).toEqual(Array(n).fill(cost));
    }
    expect(bulkChangeCost([line({ unitCost: "  " })], all(1), 10).skipped).toHaveLength(1);
  });

  it("Set cost stores the number as typed on a boxed line (case cost) and a piece line", () => {
    open(withItems([item("i1"), boxedItem("b1")]));
    fireEvent.click(screen.getByLabelText("Select all"));
    setCostTo("4.25");
    expect(costs()).toEqual(["4.25", "4.25"]);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const [piece, boxed] = mockMutate.mock.calls[0][0].items;
    expect(piece.unitCost).toBe(4.25);
    expect(boxed.caseCost).toBe(4.25);
  });

  it("Set cost refuses a blank, a negative and a value over the maximum, and accepts the edges", () => {
    open(withItems([priced("i1", "3")]));
    pick(1);
    for (const bad of ["", "-1", String(MAX_COST + 1)]) {
      setCostTo(bad);
      expect(costs()).toEqual(["3"]);
      expect(screen.getByText("Enter a cost from 0 to 999,999.")).toBeInTheDocument();
    }
    setCostTo("0");
    expect(costs()).toEqual(["0"]);
    setCostTo(String(MAX_COST));
    expect(costs()).toEqual([String(MAX_COST)]);
    expect(MAX_COST).toBe(999_999);
  });

  it("the helpers never store a cost outside the range, even if called with one", () => {
    expect(bulkSetCost([line()], all(1), -0.01).lines[0].unitCost).toBe("3");
    expect(bulkSetCost([line()], all(1), MAX_COST + 1).lines[0].unitCost).toBe("3");
    expect(bulkSetCost([line()], all(1), NaN).lines[0].unitCost).toBe("3");
    expect(bulkChangeCost([line()], all(1), -101).lines[0].unitCost).toBe("3");
    // a below -100 percent would turn a negative cost positive: the helper leaves it alone
    expect(bulkChangeCost([line({ unitCost: "-5" })], all(1), -101).lines[0].unitCost).toBe("-5");
    expect(bulkChangeCost([line(), line()], new Set([1]), 10).lines[0].unitCost).toBe("3");
  });

  it("shows each picked line's cost now and after, before Apply, and changes nothing yet", () => {
    open(withItems([priced("i1", "3"), boxedItem("b1", { unitCost: "0.5" }), priced("i3", "5")]));
    clearCost(3);
    fireEvent.click(screen.getByLabelText("Select all"));
    byPercent("10", false);
    expect(within(bar()).getByText("Line 1: now 3, after 3.3")).toBeInTheDocument();
    expect(within(bar()).getByText("Line 2: now 12, after 13.2")).toBeInTheDocument();
    expect(within(bar()).getByText("Line 3: no cost, skipped")).toBeInTheDocument();
    expect(costs()).toEqual(["3", "12", ""]);
    fireEvent.click(within(bar()).getByRole("button", { name: "Set cost" }));
    fireEvent.change(within(bar()).getByLabelText("Cost"), { target: { value: "4.25" } });
    expect(within(bar()).getByText("Line 3: now no cost, after 4.25")).toBeInTheDocument();
    expect(costs()).toEqual(["3", "12", ""]);
  });

  it("shows no before/after until the typed value is one the action accepts", () => {
    open(withItems([priced("i1", "3")]));
    pick(1);
    byPercent("-101", false);
    expect(within(bar()).queryByText(/^Line 1:/)).toBeNull();
  });

  it("a cost action marks the form unsaved: Escape asks Discard your changes?", () => {
    const onClose = open(make());
    pick(1);
    setCostTo("4.25");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByText("Discard your changes?")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("the bar says a boxed line takes the cost of a whole box, as the Cost box's description", () => {
    open(withItems([item("i1"), boxedItem("b1")]));
    pick(2);
    fireEvent.click(within(bar()).getByRole("button", { name: "Set cost" }));
    expect(within(bar()).getByLabelText("Cost")).toHaveAccessibleDescription(
      "Boxed lines take this as the cost of a whole box.",
    );
  });

  // ---- fix round 1 (R-reads of #5594) ----
  const three = () => withItems([priced("i1", "3"), priced("i2", "3"), priced("i3", "3")]);
  const preview = () =>
    within(bar())
      .queryAllByRole("listitem")
      .map((li) => li.textContent);

  it("Set cost writes only the picked line, at the typed 4 dp, and Save sends it", () => {
    open(three());
    pick(2);
    setCostTo("0.0833");
    expect(costs()).toEqual(["3", "0.0833", "3"]);
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const sent = mockMutate.mock.calls[0][0].items;
    expect(sent.map((i: { unitCost: number }) => i.unitCost)).toEqual([3, 0.0833, 3]);
  });

  it("the preview lists only the picked lines, by their own number, and follows the form", () => {
    open(three());
    pick(3);
    byPercent("10", false);
    expect(preview()).toEqual(["Line 3: now 3, after 3.3"]);
    pick(2);
    fireEvent.change(screen.getAllByLabelText(/^Cost per /)[2], { target: { value: "7" } });
    expect(preview()).toEqual(["Line 2: now 3, after 3.3", "Line 3: now 7, after 7.7"]);
  });

  it("an arrived line is changed by Set cost and by a percent (cost restates, quantity stays)", () => {
    open(make("PARTIAL", "8"));
    pick(3);
    setCostTo("5");
    expect(costs()).toEqual(["3", "3", "5"]);
    byPercent("10");
    expect(costs()).toEqual(["3", "3", "5.5"]);
  });

  it("a percent is applied to the cost whole: 3.333 percent of 99999 is 103331.9667", () => {
    open(withItems([priced("i1", "99999")]));
    pick(1);
    byPercent("3.333"); // a factor cut to 4 dp (1.0333) would give 103328.9667
    expect(costs()).toEqual(["103331.9667"]);
  });

  it("a cost of 0 plus 10% is now 0, after 0: changed, not skipped", () => {
    open(withItems([priced("i1", "0")]));
    pick(1);
    byPercent("10", false);
    expect(preview()).toEqual(["Line 1: now 0, after 0"]);
    fireEvent.click(within(bar()).getByRole("button", { name: "Apply" }));
    expect(costs()).toEqual(["0"]);
    expect(screen.queryByText(/skipped/)).toBeNull();
  });

  it("Enter in the box applies; a refusal is an alert and goes when the value changes", () => {
    open(three());
    pick(1);
    byPercent("-101");
    expect(within(bar()).getByRole("alert")).toHaveTextContent("Enter a percent of -100 or more.");
    const box = within(bar()).getByLabelText("Percent");
    fireEvent.change(box, { target: { value: "10" } });
    expect(within(bar()).queryByRole("alert")).toBeNull();
    expect(preview()).toEqual(["Line 1: now 3, after 3.3"]);
    fireEvent.keyDown(box, { key: "Enter" });
    expect(costs()).toEqual(["3.3", "3", "3"]);
  });

  it("the open action closes when pressed again; switching empties the box and focuses it", () => {
    open(three());
    pick(1);
    const cost = within(bar()).getByRole("button", { name: "Set cost" });
    const pct = within(bar()).getByRole("button", { name: "Change cost by %" });
    fireEvent.click(cost);
    expect(within(bar()).getByLabelText("Cost")).toHaveFocus();
    fireEvent.change(within(bar()).getByLabelText("Cost"), { target: { value: "9" } });
    pct.focus(); // a real click moves focus to the button first
    fireEvent.click(pct);
    expect(within(bar()).getByLabelText("Percent")).toHaveValue(null);
    expect(within(bar()).getByLabelText("Percent")).toHaveFocus();
    fireEvent.click(pct);
    expect(within(bar()).queryByLabelText("Percent")).toBeNull();
    expect(pct).toHaveAttribute("aria-expanded", "false");
  });

  it("a line above the list says how many change and how many are skipped", () => {
    open(withItems([priced("i1", "5"), priced("i2", "5"), priced("i3", "5"), priced("i4", "5")]));
    clearCost(1);
    clearCost(2);
    pick(3);
    byPercent("10", false);
    const say = (t: string) => {
      const line = within(bar()).getByText(t);
      expect(line).toHaveAttribute("role", "status");
      return line;
    };
    const first = say("1 line will change");
    const list = within(bar()).getByRole("list", { name: "Cost before and after" });
    expect(list).toHaveAttribute("tabindex", "0");
    expect(first.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    pick(4);
    say("2 lines will change");
    pick(1);
    say("2 lines will change, 1 skipped");
    pick(3);
    pick(4);
    say("No line will change, 1 skipped");
    pick(2);
    say("No line will change, 2 skipped");
  });

  it("a percent so large the product overflows skips the line as out of range, never writes 0", () => {
    const done = bulkChangeCost([line({ unitCost: "200" })], all(1), 1e308);
    expect(done.lines[0].unitCost).toBe("200");
    expect(done.skipped).toEqual(["1 line skipped: the new cost would be outside 0 to 999,999."]);
  });
});
