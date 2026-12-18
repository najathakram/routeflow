/**
 * W-1484 PR2 beta round: rows 3 (discard guard), 4 (bill-lock line) and 5 (Subtotal at 390).
 */
import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { PurchaseOrdersEditModal } from "./PurchaseOrdersEditModal";
import type { PurchaseOrder } from "./purchase-orders-shared";

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
let mockDetail: PurchaseOrder;
jest.mock("@/lib/api/inventory", () => ({
  useUpdatePurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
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

const suppliers = [
  { id: "s1", name: "Acme Supply", isActive: true },
  { id: "s2", name: "Beta Traders", isActive: true },
];
const products = [{ id: "p1", name: "Widget", sku: "W-1", unitsPerBox: null }];
const make = (vendorBill: unknown = null, status = "SENT"): PurchaseOrder =>
  ({
    id: "po1",
    poNumber: "PO-0007",
    supplier: suppliers[0],
    status,
    totalAmount: "30.00",
    expectedDate: null,
    notes: null,
    createdAt: "2026-09-01",
    vendorBill,
    items: [
      { id: "i1", productId: "p1", qtyOrdered: "10", qtyReceived: "0", unitCost: "3", sku: null },
    ],
  }) as unknown as PurchaseOrder;
const open = (p: PurchaseOrder, inline: boolean, onClose = jest.fn()) => {
  mockDetail = p;
  render(
    <PurchaseOrdersEditModal
      po={p}
      suppliers={suppliers as never}
      products={products as never}
      onClose={onClose}
      inline={inline}
    />,
  );
  return onClose;
};
const dirty = () =>
  fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "99" } });

describe.each([
  ["inline", true],
  ["overlay", false],
])("discard guard (%s)", (_n, inline) => {
  it.each([
    ["Escape", () => fireEvent.keyDown(document, { key: "Escape" })],
    ["Cancel", () => fireEvent.click(screen.getByRole("button", { name: "Cancel" }))],
    ["the X", () => fireEvent.click(screen.getByRole("button", { name: "Close" }))],
  ])("%s with unsaved changes asks, Keep editing is focused and stays", (_k, act) => {
    const onClose = open(make(), inline);
    dirty();
    act();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("Discard your changes?")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Keep editing" })).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Quantity")).toHaveValue(99);
  });

  it("Discard closes", () => {
    const onClose = open(make(), inline);
    dirty();
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("a clean form closes at once", () => {
    const onClose = open(make(), inline);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Discard your changes?")).toBeNull();
  });
});

describe.each([
  [
    "supplier",
    () => fireEvent.change(screen.getByLabelText("Supplier"), { target: { value: "s2" } }),
  ],
  [
    "expected date",
    () =>
      fireEvent.change(screen.getByLabelText("Expected date"), { target: { value: "2026-12-31" } }),
  ],
  [
    "notes",
    () => fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Dock 3" } }),
  ],
])("changing only the %s", (_n, edit) => {
  it("makes the X ask to discard", () => {
    const onClose = open(make(), true);
    edit();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByText("Discard your changes?")).toBeInTheDocument();
  });
});

describe("bill-lock line (row 4)", () => {
  const LINE = "This PO has a bill, so its lines, line notes and supplier are locked.";
  it("shows for a billed PO", () => {
    open(make({ id: "b1", billNumber: "BILL-1", status: "OPEN" }), true);
    expect(screen.getByText(LINE)).toBeInTheDocument();
  });
  it("is absent for an unbilled PO", () => {
    open(make(), true);
    expect(screen.queryByText(LINE)).toBeNull();
  });
  it("is absent when the bill is void", () => {
    open(make({ id: "b1", billNumber: "BILL-1", status: "VOID" }), true);
    expect(screen.queryByText(LINE)).toBeNull();
  });
});

describe("fields the bill locks (round 3, row 2)", () => {
  it("a billed PO: supplier and every line control are disabled; date and notes stay editable", () => {
    open(make({ id: "b1", billNumber: "BILL-1", status: "OPEN" }), true);
    expect(screen.getByLabelText("Supplier")).toBeDisabled();
    expect(screen.getByLabelText("Quantity")).toBeDisabled();
    expect(screen.getByLabelText(/^Cost per/)).toBeDisabled();
    expect(screen.getByLabelText("Product")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add Row" })).toBeDisabled();
    expect(screen.getByLabelText("Expected date")).toBeEnabled();
    expect(screen.getByLabelText("Notes")).toBeEnabled();
  });
  it("an unbilled PO: they are all enabled", () => {
    open(make(), true);
    expect(screen.getByLabelText("Supplier")).toBeEnabled();
    expect(screen.getByLabelText("Quantity")).toBeEnabled();
    expect(screen.getByLabelText(/^Cost per/)).toBeEnabled();
    expect(screen.getByRole("button", { name: "Add Row" })).toBeEnabled();
  });
});

describe("locked look and notes (round 4)", () => {
  const BILL = { id: "b1", billNumber: "BILL-1", status: "OPEN" };
  it("billed: line inputs and the supplier share the disabled look, Add Row looks disabled", () => {
    open(make(BILL), true);
    for (const el of [screen.getByLabelText("Quantity"), screen.getByLabelText(/^Cost per/)]) {
      expect(el).toHaveClass("disabled:bg-surface-raised", "disabled:text-navy/70");
    }
    expect(screen.getByLabelText("Supplier")).toHaveClass("disabled:text-navy/70");
    expect(screen.getByRole("button", { name: "Add Row" })).toHaveClass(
      "disabled:cursor-not-allowed",
      "disabled:opacity-60",
    );
  });
  it("the 'extra quantity stays outstanding' note: absent when billed, present when received and unbilled", () => {
    open(make(BILL, "RECEIVED"), true);
    expect(screen.queryByText(/stay outstanding/)).toBeNull();
  });
  it("received and unbilled shows the note", () => {
    open(make(null, "RECEIVED"), true);
    expect(screen.getByText(/stay outstanding/)).toBeInTheDocument();
  });
  it("the scan bar is absent when billed and present when unbilled", () => {
    open(make(BILL), true);
    expect(screen.queryByLabelText("Scan or type to add items")).toBeNull();
  });
  it("the scan bar is present when unbilled", () => {
    open(make(), true);
    expect(screen.getByLabelText("Scan or type to add items")).toBeInTheDocument();
  });
});

describe("Subtotal at 390px (row 5)", () => {
  it("its cell wraps and the row may wrap instead of cutting it off", () => {
    open(make(), true);
    const cell = screen
      .getAllByText("Subtotal")
      .find((el) => el.getAttribute("aria-hidden") === "true")
      ?.closest("[role=cell]");
    expect(cell).toHaveClass("min-w-0", "break-words");
    expect(cell?.parentElement).toHaveClass("flex-wrap");
  });
});
