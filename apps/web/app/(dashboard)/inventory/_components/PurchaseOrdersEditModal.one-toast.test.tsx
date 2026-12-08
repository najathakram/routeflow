/**
 * W-1484 PR2 beta round, row 2: a billed PO save the server refuses (409) raises ONE message, the editor's own,
 * carrying the page's bill-lock sentence. `useUpdatePurchaseOrder`'s `meta.localErrorToast` keeps the app-wide
 * generic "That conflicts..." toast quiet.
 */
import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import {
  expectOnlyThePageToasted,
  queryClientWithGlobalErrorToast,
  refusal,
} from "@/test-utils/global-error-toast";
import { PurchaseOrdersEditModal } from "./PurchaseOrdersEditModal";
import type { PurchaseOrder } from "./purchase-orders-shared";

const mockToast = jest.fn(); // the editor's own toast (useToast)
const mockGlobalToast = jest.fn(); // the app-wide MutationCache handler
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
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

const LOCKED = "PO-0007 has already been billed (BILL-1), so its lines and supplier are locked.";
const supplier = { id: "s1", name: "Acme Supply", isActive: true };

it("a refused billed save toasts once, from the editor, with the bill-lock sentence", async () => {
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
  mockPatch.mockRejectedValue(refusal(409, { message: LOCKED }));
  renderWithProviders(
    <PurchaseOrdersEditModal
      po={mockDetail}
      suppliers={[supplier] as never}
      products={[{ id: "p1", name: "Widget", sku: "W-1", unitsPerBox: null }] as never}
      onClose={jest.fn()}
      inline
    />,
    { queryClient: queryClientWithGlobalErrorToast(mockGlobalToast) },
  );
  fireEvent.change(screen.getByLabelText("Quantity"), { target: { value: "12" } });
  fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
  await expectOnlyThePageToasted(mockToast, mockGlobalToast, { description: LOCKED });
});
