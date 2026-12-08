/**
 * W-1484 PR2 beta rounds: a refused save raises ONE message, the editor's inline error, and no toast at all:
 * `useUpdatePurchaseOrder`'s `meta.localErrorToast` keeps the app-wide generic toast quiet and the editor does not
 * toast its own error. A 409 shows the page's bill-lock sentence; any other failure shows one inline error.
 */
import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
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

beforeEach(() => jest.clearAllMocks());

const setup = (rejection: Error) => {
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
  mockPatch.mockRejectedValue(rejection);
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
};

it("a refused billed save (409) shows the bill-lock sentence once, inline, and no toast", async () => {
  setup(refusal(409, { message: LOCKED }));
  expect(await screen.findByRole("alert")).toHaveTextContent(LOCKED);
  expect(screen.getAllByText(LOCKED)).toHaveLength(1);
  expect(mockToast).not.toHaveBeenCalled();
  expect(mockGlobalToast).not.toHaveBeenCalled();
});

it("a failed save scrolls the inline error into view (nearest)", async () => {
  const original = Element.prototype.scrollIntoView;
  const scroll = jest.fn();
  Element.prototype.scrollIntoView = scroll;
  try {
    setup(refusal(500, { message: "Boom" }));
    await screen.findByRole("alert");
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
  } finally {
    Element.prototype.scrollIntoView = original;
  }
});

it("a server failure (500) shows exactly one error, inline, and no toast", async () => {
  setup(refusal(500, { message: "Boom" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Boom");
  expect(screen.getAllByRole("alert")).toHaveLength(1);
  expect(mockToast).not.toHaveBeenCalled();
  expect(mockGlobalToast).not.toHaveBeenCalled();
});
