/** B1216: a family heading holds no stock. Quick Restock and Adjust Stock offer its products, not the heading. */
import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import InventoryPage from "./page";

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
  useUrlSearch: () => ["", jest.fn(), ""],
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useMaySeeCost: () => true,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));

const row = (id: string, name: string, kind: string) => ({
  id,
  name,
  kind,
  sku: `SKU-${id}`,
  category: "Snacks",
  unit: "each",
  currentStock: 5,
  averageCost: 1,
  totalValue: 5,
  isActive: true,
  unitsPerBox: null,
  variantName: null,
  parentProductId: null,
  parent: null,
  hasVariants: kind === "FAMILY",
});
const stockRows = [
  row("fam", "Acme Bar 15K 5CT", "FAMILY"),
  row("mint", "Acme Bar 15K 5CT - Mint", "STANDARD"),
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
jest.mock("./_components/QuickRestockModal", () => ({
  QuickRestockModal: ({ products }: { products: Array<{ name: string }> }) => (
    <ul aria-label="Restock offers">
      {products.map((p) => (
        <li key={p.name}>{p.name}</li>
      ))}
    </ul>
  ),
}));

const open = (name: RegExp) => fireEvent.click(screen.getAllByRole("button", { name })[0]);
const search = () => screen.getByPlaceholderText(/Type name or SKU, or scan/);

describe("InventoryPage: a family heading is no product to stock (B1216)", () => {
  it("Quick Restock gets the products without the heading", () => {
    render(<InventoryPage />);
    open(/quick restock/i);
    const offers = screen.getByRole("list", { name: "Restock offers" });
    expect(offers.textContent).toBe("Acme Bar 15K 5CT - Mint");
  });

  it("Adjust Stock finds the products by the family's name, not the heading", () => {
    render(<InventoryPage />);
    open(/^adjust stock$/i);
    fireEvent.change(search(), { target: { value: "Acme Bar 15K 5CT" } });
    expect(screen.getByRole("button", { name: /5CT - Mint \(SKU-mint\)/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Acme Bar 15K 5CT (SKU-fam)" })).toBeNull();
  });

  it("Adjust on the heading's own row opens the window with nothing picked", () => {
    render(<InventoryPage />);
    open(/^adjust$/i);
    expect(search()).toHaveValue("");
    expect(screen.getByText("Type to search products")).toBeTruthy();
  });
});
