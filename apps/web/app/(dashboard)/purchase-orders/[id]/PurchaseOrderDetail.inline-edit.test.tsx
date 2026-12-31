/**
 * W-1484 PR 2: Edit on the purchase order page edits the lines in place (the same editor body the list
 * row's overlay shows), not in a pop-up. Only the shell changes; the save is the same mutation.
 */
import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { PurchaseOrderDetail } from "./PurchaseOrderDetail";
import { PurchaseOrdersEditModal } from "../../inventory/_components/PurchaseOrdersEditModal";
import { buildUpdateItems, toEditLine } from "../../inventory/_components/purchase-orders-edit";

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
const po = (status: string) => ({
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
});
const show = (status = "DRAFT") => {
  poData = po(status);
  render(<PurchaseOrderDetail id="po1" />);
};
const startEdit = () => fireEvent.click(screen.getByRole("button", { name: "Edit" }));

beforeEach(() => {
  jest.clearAllMocks();
  updateMutate.mockImplementation((_vars, opts) => opts?.onSuccess?.());
});

describe("W-1484 PR2: inline edit on the PO page", () => {
  it("Edit shows the editor in the page and no dialog", () => {
    show();
    startEdit();
    expect(screen.getByTestId("po-inline-edit")).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByLabelText("Quantity")).toHaveValue(20);
  });

  it("Save sends the modal's payload once and returns to the read-only lines", () => {
    show();
    startEdit();
    expect(screen.getByTestId("po-inline-edit")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    const expected = buildUpdateItems([{ ...toEditLine(item as never, 0), qty: "25" }], () => 0);
    expect(updateMutate).toHaveBeenCalledTimes(1);
    expect(updateMutate.mock.calls[0][0]).toEqual({ id: "po1", items: expected });
    expect(screen.queryByTestId("po-inline-edit")).toBeNull();
    expect(screen.getByRole("heading", { name: "Lines" })).toBeInTheDocument();
  });

  it("Cancel returns to read-only without saving", () => {
    show();
    startEdit();
    expect(screen.getByTestId("po-inline-edit")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(updateMutate).not.toHaveBeenCalled();
    expect(screen.queryByTestId("po-inline-edit")).toBeNull();
  });

  it("while editing, Send, Mark as sent, Receive, Close and Cancel PO are not offered", () => {
    show("SENT");
    expect(screen.getByRole("button", { name: "Receive" })).toBeInTheDocument();
    startEdit();
    for (const name of ["Receive", "Cancel PO", "Send to supplier", "Mark as sent"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    // The only "Close" left is the editor's own X; the header's Close PO action is gone.
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(1);
  });

  it("while editing a DRAFT, Send to supplier and Mark as sent are not offered", () => {
    show("DRAFT");
    expect(screen.getByRole("button", { name: "Send to supplier" })).toBeInTheDocument();
    startEdit();
    for (const name of ["Send to supplier", "Mark as sent", "Cancel PO"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });
});

describe("PurchaseOrdersEditModal without inline", () => {
  it("still renders as the overlay, never the inline section", () => {
    poData = po("DRAFT");
    const { container } = render(
      <PurchaseOrdersEditModal
        po={poData as never}
        suppliers={[{ id: "s1", name: "Acme Supply", isActive: true }] as never}
        products={[{ id: "p1", name: "Widget", sku: "W-1", unitsPerBox: null }] as never}
        onClose={jest.fn()}
      />,
    );
    expect(screen.queryByTestId("po-inline-edit")).toBeNull();
    expect(container.querySelector(".fixed.inset-0")).not.toBeNull();
  });
});
