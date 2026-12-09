/**
 * W-1484 PR2 beta round 2: while a save is in flight the editor cannot be closed. Escape, the X and Cancel all do
 * nothing (no question, no onClose), so the save never lands behind a closed editor.
 */
import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { PurchaseOrdersEditModal } from "./PurchaseOrdersEditModal";
import type { PurchaseOrder } from "./purchase-orders-shared";

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { patch: (...a: unknown[]) => mockPatch(...a), get: jest.fn() },
}));
let mockDetail: PurchaseOrder;
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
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

const supplier = { id: "s1", name: "Acme Supply", isActive: true };

function openAndSave() {
  mockDetail = {
    id: "po1",
    poNumber: "PO-0007",
    supplier,
    status: "SENT",
    totalAmount: "30.00",
    expectedDate: null,
    notes: null,
    createdAt: "2026-09-01",
    items: [
      { id: "i1", productId: "p1", qtyOrdered: "10", qtyReceived: "0", unitCost: "3", sku: null },
    ],
  } as unknown as PurchaseOrder;
  mockPatch.mockReturnValue(new Promise(() => {})); // held unresolved: the save stays in flight
  const onClose = jest.fn();
  renderWithProviders(
    <PurchaseOrdersEditModal
      po={mockDetail}
      suppliers={[supplier] as never}
      products={[{ id: "p1", name: "Widget", sku: "W-1", unitsPerBox: null }] as never}
      onClose={onClose}
      inline
    />,
  );
  fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "12" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  return onClose;
}

describe("close while a save is in flight", () => {
  beforeEach(() => jest.clearAllMocks());
  it.each([
    ["the X", () => fireEvent.click(screen.getByRole("button", { name: "Close" }))],
    ["Cancel", () => fireEvent.click(screen.getByRole("button", { name: "Cancel" }))],
    ["Escape", () => fireEvent.keyDown(document, { key: "Escape" })],
  ])("%s does nothing: no question, no close, editor stays", async (_n, act) => {
    const onClose = openAndSave();
    await screen.findByRole("button", { name: "Save changes" }); // still mounted
    expect(mockPatch).toHaveBeenCalledTimes(1);
    act();
    expect(screen.queryByText("Discard your changes?")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByTestId("po-inline-edit")).toBeInTheDocument();
  });
});
