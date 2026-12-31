/**
 * @jest-environment jsdom
 */
/** W-2473: a Reorder-now row's Create PO opens the Create PO window pre-filled from that row. */
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import InventoryPage from "./page";

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useMaySeeCost: () => true,
}));

jest.mock("@routeflow/ui/web", () => {
  const actual = jest.requireActual("@routeflow/ui/web");
  return { ...actual, useToast: () => ({ toast: jest.fn() }) };
});
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams("tab=forecasting"),
  usePathname: () => "/inventory",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/hooks/useUrlFilters", () => ({
  useUrlFilters: () => [{ section: "" }, jest.fn()],
}));
jest.mock("@/lib/hooks/useUrlSearch", () => ({
  useUrlSearch: () => ["", jest.fn(), ""],
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));

const forecast = [
  {
    productId: "p-box",
    name: "Acme Soda",
    currentStock: 12,
    avgDailySales: 4,
    totalUsed30Days: 120,
    daysRemaining: 3,
    reorderPoint: 20,
    reorderQty: 30,
    needsReorder: true,
  },
  {
    productId: "p-ok",
    name: "Acme Water",
    currentStock: 90,
    avgDailySales: 1,
    totalUsed30Days: 30,
    daysRemaining: 90,
    reorderPoint: 10,
    reorderQty: 20,
    needsReorder: false,
  },
];
let mockStockLoading = false;
let mockStockMode: "ok" | "family" | "failed" = "ok";
jest.mock("@/lib/api/inventory", () => ({
  useStockOverview: () => ({
    data:
      mockStockLoading || mockStockMode === "failed"
        ? undefined
        : [
            {
              id: "p-box",
              name: "Acme Soda",
              sku: "S-1",
              category: "Drinks",
              unit: "box",
              currentStock: 12,
              averageCost: 1,
              totalValue: 12,
              isActive: true,
              unitsPerBox: 12,
              variantName: null,
              parentProductId: null,
              parent: null,
              hasVariants: false,
              kind: mockStockMode === "family" ? "FAMILY" : "STANDALONE",
            },
          ],
    isLoading: mockStockLoading,
  }),
  useSuppliers: () => ({ data: [], isLoading: false }),
  useRecordAdjustment: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateSupplier: () => ({ mutate: jest.fn(), isPending: false }),
  useUpdateSupplier: () => ({ mutate: jest.fn(), isPending: false }),
  useForecasting: () => ({ data: forecast, isLoading: false }),
  useUpdateReorderSettings: () => ({ mutate: jest.fn(), isPending: false }),
  useInventoryValuation: () => ({ data: undefined }),
  useBulkSetCostBasis: () => ({ mutate: jest.fn(), isPending: false }),
  useRecomputeCosts: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({
    data: {
      data: [{ id: "p-box", name: "Acme Soda", sku: "S-1", unitsPerBox: 12, kind: "STANDALONE" }],
    },
  }),
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/RegulatedScopeTabs", () => ({ RegulatedScopeTabs: () => null }));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/inventory/StockCountTab", () => ({ StockCountTab: () => null }));
jest.mock("@/components/SetCostModal", () => ({ SetCostModal: () => null }));
jest.mock("@/components/VariantSplitModal", () => ({ VariantSplitModal: () => null }));
jest.mock("./_components/QuickRestockModal", () => ({ QuickRestockModal: () => null }));
jest.mock("./_components/PurchaseOrdersCreateModal", () => ({
  CreatePOModal: (p: { initialLines?: unknown }) => (
    <div data-testid="po-modal">{JSON.stringify({ l: p.initialLines })}</div>
  ),
}));

describe("Forecasting Create PO (W-2473)", () => {
  beforeEach(() => {
    mockStockMode = "ok";
    mockStockLoading = false;
  });

  it("a family row opens an empty form: the picker never lists a family", () => {
    mockStockMode = "family";
    render(<InventoryPage />);
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    expect(JSON.parse(screen.getByTestId("po-modal").textContent!).l).toBeUndefined();
  });

  it("a failed stock list opens an empty form, not a line the picker cannot show", () => {
    mockStockMode = "failed";
    render(<InventoryPage />);
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    expect(JSON.parse(screen.getByTestId("po-modal").textContent!).l).toBeUndefined();
  });

  it("opens the window pre-filled from the row, cases plus loose pieces for a boxed product", () => {
    render(<InventoryPage />);
    expect(screen.getAllByRole("button", { name: "Create PO" })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Create PO" }));
    const got = JSON.parse(screen.getByTestId("po-modal").textContent!);
    expect(got.l).toHaveLength(1);
    expect(got.l[0]).toMatchObject({ productId: "p-box", boxes: "2", pieces: "6", qty: "" });
  });

  it("Create PO is disabled while the stock list loads, enabled once it has", () => {
    mockStockLoading = true;
    const { unmount } = render(<InventoryPage />);
    expect(screen.getByRole("button", { name: "Create PO" })).toBeDisabled();
    unmount();
    mockStockLoading = false;
    render(<InventoryPage />);
    expect(screen.getByRole("button", { name: "Create PO" })).toBeEnabled();
  });
});
