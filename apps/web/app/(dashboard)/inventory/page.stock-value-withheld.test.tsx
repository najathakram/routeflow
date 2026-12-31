/**
 * The Stock Value tile shows only a figure the viewer was given. `/inventory/overview` leaves `totalValue` null for a
 * viewer without cost access, and `/inventory/valuation` refuses that viewer, so the page has no figure to show: the
 * tile reads "—" with no "record purchase receipts" hint, never $0.00. A viewer who has the figures sees them as before.
 */
import * as React from "react";
import { render, within } from "@testing-library/react";
import { setViewportWidth } from "@/test-utils/viewport";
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
jest.mock("@/lib/hooks/useUrlSearch", () => ({ useUrlSearch: () => ["", jest.fn(), ""] }));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));

let mockValuation: { totalValue: number; missingCostCount: number } | undefined;
let mockRows: Record<string, unknown>[] = [];
const row = (id: string, cost: number | null, value: number | null) => ({
  id,
  name: `Acme ${id}`,
  sku: id.toUpperCase(),
  category: "Parts",
  unit: "each",
  currentStock: 4,
  averageCost: cost,
  totalValue: value,
  isActive: true,
  unitsPerBox: null,
  parentProductId: null,
  hasVariants: false,
});

jest.mock("@/lib/api/inventory", () => ({
  useStockOverview: () => ({ data: mockRows, isLoading: false }),
  useSuppliers: () => ({ data: [], isLoading: false }),
  useRecordAdjustment: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateSupplier: () => ({ mutate: jest.fn(), isPending: false }),
  useUpdateSupplier: () => ({ mutate: jest.fn(), isPending: false }),
  useForecasting: () => ({ data: [], isLoading: false }),
  useUpdateReorderSettings: () => ({ mutate: jest.fn(), isPending: false }),
  useInventoryValuation: () => ({ data: mockValuation }),
  useBulkSetCostBasis: () => ({ mutate: jest.fn(), isPending: false }),
  useRecomputeCosts: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/products", () => ({ useProducts: () => ({ data: { data: [] } }) }));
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

function stockValueTile(container: HTMLElement): HTMLElement {
  const cell = [...container.querySelectorAll<HTMLElement>("[data-kpi-cell]")].find((c) =>
    /Stock Value \(cost\)/.test(c.textContent ?? ""),
  );
  expect(cell).toBeDefined();
  return cell!;
}

describe("Stock Value tile when cost figures are withheld", () => {
  beforeEach(() => {
    mockValuation = undefined;
    setViewportWidth(1280);
  });

  it("no valuation and no row value: the tile reads — with no hint, never $0.00", () => {
    mockRows = [row("a", null, null), row("b", null, null)];
    const { container } = render(<InventoryPage />);
    const tile = stockValueTile(container);
    expect(tile.textContent).not.toMatch(/\$0\.00/);
    expect(within(tile).getByText("—")).toBeInTheDocument();
    expect(tile.querySelector("[title*='Record purchase receipts']")).toBeNull();
  });

  it("no valuation but row values: the tile sums them, as before", () => {
    mockRows = [row("a", 2, 8), row("b", null, null)];
    const { container } = render(<InventoryPage />);
    expect(within(stockValueTile(container)).getByText("$8.00")).toBeInTheDocument();
  });

  it("a valuation: its total is shown, and a true zero still carries the hint", () => {
    mockRows = [row("a", null, null)];
    mockValuation = { totalValue: 0, missingCostCount: 1 };
    const { container } = render(<InventoryPage />);
    const tile = stockValueTile(container);
    expect(within(tile).getByText("$0.00")).toBeInTheDocument();
    expect(tile.querySelector("[title*='Record purchase receipts']")).not.toBeNull();
  });
});
