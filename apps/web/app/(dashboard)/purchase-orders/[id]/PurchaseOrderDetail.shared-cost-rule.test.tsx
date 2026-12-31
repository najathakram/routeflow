// Purchase order screens follow the shared cost rule: hidden amounts read a dash, the editor sends no items.
import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { PurchaseOrderDetail } from "./PurchaseOrderDetail";
import { PO_ITEMS_NEED_COST_WORDS } from "@routeflow/types";

const toast = jest.fn();
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("./LandedCharges", () => ({ LandedCharges: () => null }));
jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast }) };
});

const updateMutate = jest.fn();
let poData: unknown;
jest.mock("@/lib/api/plan-flags", () => ({
  usePlanFlag: () => ({ enabled: true, resolved: true, failed: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  usePurchaseOrder: () => ({ data: poData, isLoading: false, isError: false, refetch: jest.fn() }),
  useSendPurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useClosePurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useCancelPurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useReopenPurchaseOrder: () => ({ mutate: jest.fn(), isPending: false }),
  usePurchaseOrderPdf: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useUpdatePurchaseOrder: () => ({ mutate: updateMutate, isPending: false }),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply", isActive: true }] }),
  useStockPositions: () => ({
    data: new Map(),
    isLoading: false,
    isError: false,
    refetch: jest.fn(),
  }),
}));
jest.mock("./PoReconciliation", () => ({ PoReconciliation: () => null }));
const catalog = [{ id: "p1", name: "Widget", sku: "W-1" }];
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: catalog }, isFetching: false }),
  useProductsByIds: () => ({ data: catalog, isLoading: false, isError: false }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
}));

const item = {
  id: "i1",
  productId: "p1",
  product: { id: "p1", name: "Widget", unit: "ea" },
  qtyOrdered: "20",
  qtyReceived: "0",
  unitCost: "4",
  totalCost: "80",
};
const visible = (status: string, extra: object = {}) => ({
  id: "po1",
  poNumber: "PO-0007",
  status,
  supplier: { id: "s1", name: "Acme Supply", isActive: true },
  expectedDate: "2026-10-15T00:00:00.000Z",
  notes: null,
  totalAmount: "80.00",
  createdAt: "2026-10-01T00:00:00.000Z",
  items: [item],
  receipts: [],
  vendorBill: null,
  ...extra,
});
/** The same order as the server sends it to a caller without cost rights. */
const hiddenPo = (status: string) =>
  visible(status, {
    costVisible: false,
    totalAmount: null,
    items: [{ ...item, unitCost: null, totalCost: null }],
    receipts: [
      {
        id: "m1",
        kind: "RECEIPT",
        productId: "p1",
        productName: "Widget",
        quantity: 5,
        unitCost: null,
        at: "2026-10-02T00:00:00.000Z",
      },
    ],
  });
const show = (data: unknown) => {
  poData = data;
  render(<PurchaseOrderDetail id="po1" />);
};
const startEdit = () => fireEvent.click(screen.getByRole("button", { name: "Edit" }));

beforeEach(() => {
  jest.clearAllMocks();
  updateMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
});

describe("purchase order screens follow the shared cost rule", () => {
  it("hidden amounts read a dash with a spoken label in the total, lines and receipts, never $0.00", () => {
    show(hiddenPo("PARTIAL"));
    expect(screen.getByTestId("po-total")).toHaveTextContent("—");
    expect(screen.getByTestId("po-total")).toHaveTextContent("Cost hidden");
    expect(document.body.textContent).not.toMatch(/\$0\.00|\$NaN|\$0\.0000/);
    // total + line cost + line subtotal + receipt unit cost
    expect(screen.getAllByText("Cost hidden")).toHaveLength(4);
    expect(screen.getAllByText("Widget", { selector: "td" }).length).toBeGreaterThan(0);
  });

  it("hides the PDF and email actions, keeps Mark as sent and Receive", () => {
    show(hiddenPo("DRAFT"));
    expect(screen.queryByRole("button", { name: "Download PDF" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send to supplier" })).toBeNull();
    expect(screen.getByRole("button", { name: "Mark as sent" })).toBeInTheDocument();
  });

  it("the editor shows the items read-only with one line saying who can change them", () => {
    show(hiddenPo("DRAFT"));
    startEdit();
    expect(screen.queryByLabelText("Quantity")).toBeNull();
    expect(screen.getByText(PO_ITEMS_NEED_COST_WORDS)).toBeInTheDocument();
    expect(screen.getAllByText("Widget", { selector: "td" }).length).toBeGreaterThan(0);
  });

  it("a header change saves without an items key; saving twice and cancelling never send items", () => {
    show(hiddenPo("DRAFT"));
    startEdit();
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Dock 4" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(updateMutate.mock.calls[0][0]).toEqual({ id: "po1", notes: "Dock 4" });
    expect(updateMutate.mock.calls[0][0]).not.toHaveProperty("items");
    startEdit();
    fireEvent.click(screen.getByRole("button", { name: "Save changes" })); // nothing changed
    expect(updateMutate).toHaveBeenCalledTimes(1);
    startEdit();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(updateMutate).toHaveBeenCalledTimes(1);
  });

  it("a boxed line with a part quantity: a header change still saves without items", () => {
    show(
      visible("DRAFT", {
        costVisible: false,
        totalAmount: null,
        items: [{ ...item, qtyOrdered: "24.5", packSize: 12, unitCost: null, totalCost: null }],
      }),
    );
    startEdit();
    fireEvent.change(screen.getByLabelText("Notes"), { target: { value: "Dock 4" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toEqual({ id: "po1", notes: "Dock 4" });
  });

  it("a received order's supplier cannot be changed without cost rights (it would re-post stock)", () => {
    show(hiddenPo("RECEIVED"));
    startEdit();
    expect(screen.getByLabelText("Supplier")).toBeDisabled();
    expect(
      screen.getByText(/supplier can't be changed without cost permission/),
    ).toBeInTheDocument();
  });

  it.each([
    ["costVisible absent", {}],
    ["costVisible true", { costVisible: true }],
  ])("%s: screens and the save payload are unchanged", (_n, extra) => {
    show(visible("DRAFT", extra));
    expect(screen.getByTestId("po-total")).toHaveTextContent("$80.00");
    expect(screen.queryByText("Cost hidden")).toBeNull();
    expect(screen.getByRole("button", { name: "Download PDF" })).toBeInTheDocument();
    startEdit();
    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(updateMutate.mock.calls[0][0]).toEqual({
      id: "po1",
      items: [
        {
          id: "i1",
          productId: "p1",
          qtyOrdered: 25,
          unitCost: 4,
          sku: null,
          packSize: null,
        },
      ],
    });
  });

  it("a real zero cost that is visible stays $0.00", () => {
    show(
      visible("DRAFT", {
        totalAmount: "0.00",
        items: [{ ...item, unitCost: "0", totalCost: "0.00" }],
      }),
    );
    expect(screen.getByTestId("po-total")).toHaveTextContent("$0.00");
  });
});
