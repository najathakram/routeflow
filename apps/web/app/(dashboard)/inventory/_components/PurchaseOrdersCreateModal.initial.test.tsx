/**
 * @jest-environment jsdom
 */
/** W-2473: Create PO opened pre-filled (initialLines, initialNotes) saves through the one create mutation. */
import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CreatePOModal } from "./PurchaseOrdersCreateModal";
import { emptyPOLine } from "./purchase-orders-shared";

jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast: jest.fn() }) };
});
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: { items: [] } }),
    post: jest.fn(),
    patch: jest.fn(),
  },
}));
const mockCreate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useCreatePurchaseOrder: () => ({ mutate: mockCreate, isPending: false }),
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
  { id: "pa", name: "Alpha", sku: "A-1", unitsPerBox: 12 },
  { id: "pb", name: "Bravo", sku: "B-1", unitsPerBox: null },
];
const mount = (extra: object = {}) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <CreatePOModal
        suppliers={suppliers}
        products={products}
        onClose={() => {}}
        defaultSupplierId="s1"
        {...extra}
      />
    </QueryClientProvider>,
  );
};
const cost = (i = 0) => document.querySelector<HTMLInputElement>(`[name="cost-${i}"]`)!;

beforeEach(() => mockCreate.mockReset());

describe("CreatePOModal initialLines and initialNotes (W-2473)", () => {
  it("shows the pre-filled per-piece line and notes, and saves them as the DTO body", () => {
    mount({
      initialLines: [{ ...emptyPOLine(), productId: "pb", qty: "30" }],
      initialNotes: "Reorder: 12 left",
    });
    expect(screen.getByLabelText("Quantity, line 1")).toHaveValue(30);
    expect(screen.getByDisplayValue("Reorder: 12 left")).toBeInTheDocument();
    fireEvent.change(cost(), { target: { value: "2" } });
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate.mock.calls[0][0]).toEqual({
      supplierId: "s1",
      expectedDate: undefined,
      items: [{ productId: "pb", qty: 30, unitCost: 2 }],
      notes: "Reorder: 12 left",
    });
  });

  it("a boxed pre-filled line saves as cases plus loose pieces", () => {
    mount({ initialLines: [{ ...emptyPOLine(), productId: "pa", boxes: "2", pieces: "6" }] });
    fireEvent.change(cost(), { target: { value: "24" } });
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    expect(mockCreate.mock.calls[0][0].items).toEqual([
      { productId: "pa", packSize: 12, caseCost: 24, cases: 2, loosePieces: 6 },
    ]);
  });

  it("without them it opens as before: one blank line, no notes", () => {
    mount();
    expect(screen.getByLabelText("Quantity, line 1")).toHaveValue(null);
    expect(screen.queryByLabelText("Quantity, line 2")).toBeNull();
    expect((document.querySelector("textarea") as HTMLTextAreaElement).value).toBe("");
  });
});
