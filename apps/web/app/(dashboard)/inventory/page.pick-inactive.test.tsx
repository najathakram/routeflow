/** OB-11: the search suggestions offer inactive products; picking one must reveal its row. */
import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import InventoryPage from "./page";

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useMaySeeCost: () => true,
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/inventory",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/hooks/useUrlFilters", () => ({
  useUrlFilters: () => [{ section: "" }, jest.fn()],
}));
jest.mock("@/lib/hooks/useUrlSearch", () => ({
  useUrlSearch: () => ["ux-off", jest.fn(), ""],
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));

const stockRows = [
  {
    id: "p-on",
    name: "Acme Alpha",
    sku: "AL-1",
    category: "Snacks",
    unit: "box",
    currentStock: 10,
    averageCost: 10,
    totalValue: 100,
    isActive: true,
    unitsPerBox: null,
    variantName: null,
    parentProductId: null,
    parent: null,
    hasVariants: false,
  },
  {
    id: "p-off",
    name: "UX-off Retired Box",
    sku: "UX-CHIPS",
    category: "Snacks",
    unit: "box",
    currentStock: 4,
    averageCost: 1,
    totalValue: 4,
    isActive: false,
    unitsPerBox: 24,
    variantName: null,
    parentProductId: null,
    parent: null,
    hasVariants: false,
  },
];

jest.mock("@/lib/api/inventory", () => ({
  useStockOverview: () => ({ data: stockRows, isLoading: false }),
  useSuppliers: () => ({ data: [], isLoading: false }),
  useRecordAdjustment: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateSupplier: () => ({ mutate: jest.fn(), isPending: false }),
  useUpdateSupplier: () => ({ mutate: jest.fn(), isPending: false }),
  useForecasting: () => ({ data: [], isLoading: false }),
  useUpdateReorderSettings: () => ({ mutate: jest.fn(), isPending: false }),
  useInventoryValuation: () => ({ data: undefined }),
  useBulkSetCostBasis: () => ({ mutate: jest.fn(), isPending: false }),
  useRecomputeCosts: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: [] } }),
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));
jest.mock("@/components/RegulatedScopeTabs", () => ({ RegulatedScopeTabs: () => null }));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/inventory/StockCountTab", () => ({ StockCountTab: () => null }));
jest.mock("@/components/SetCostModal", () => ({ SetCostModal: () => null }));
jest.mock("@/components/VariantSplitModal", () => ({ VariantSplitModal: () => null }));
jest.mock("./_components/PurchaseOrdersCreateModal", () => ({ CreatePOModal: () => null }));
jest.mock("./_components/QuickRestockModal", () => ({ QuickRestockModal: () => null }));

describe("InventoryPage picking an inactive suggestion (OB-11)", () => {
  it("turns the Inactive chip on so the picked row is in the table", () => {
    Element.prototype.scrollIntoView = jest.fn();
    render(<InventoryPage />);
    const chip = screen.getByRole("button", { name: "Inactive", pressed: false });
    expect(screen.queryByRole("row", { name: /UX-off Retired Box/ })).toBeNull();
    fireEvent.focus(screen.getByRole("combobox"));
    fireEvent.mouseDown(
      within(within(screen.getByRole("listbox")).getByRole("option")).getAllByRole("button")[0],
    );
    expect(chip).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("row", { name: /UX-off Retired Box/ })).toBeInTheDocument();
  });

  it("offers 'Show inactive' when only inactive products match, and it turns the chip on", () => {
    render(<InventoryPage />);
    expect(screen.getByText(/1 inactive product matches\./)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show inactive" }));
    expect(screen.getByRole("button", { name: "Inactive" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("row", { name: /UX-off Retired Box/ })).toBeInTheDocument();
  });

  it("the Stock value KPI feeds on every row: inactive stock is counted with the chip off", () => {
    render(<InventoryPage />);
    const tile = screen.getByText("Stock Value (cost)").closest("[data-kpi-cell]") as HTMLElement;
    expect(screen.getByRole("button", { name: "Inactive", pressed: false })).toBeTruthy();
    // 100 (active) + 4 (inactive, hidden from the table by default)
    expect(tile.textContent).toContain("$104.00");
    fireEvent.click(screen.getByRole("button", { name: "Inactive" }));
    expect(tile.textContent).toContain("$104.00");
  });
});
