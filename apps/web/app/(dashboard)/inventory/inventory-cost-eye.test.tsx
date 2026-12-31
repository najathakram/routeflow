import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import { setViewportWidth } from "@/test-utils/viewport";
import InventoryPage from "./page";

/** W-3786: one eye covers the average cost, the total value and the Stock Value tile, in the table and on phone cards. */
let mockMaySee = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useMaySeeCost: () => mockMaySee,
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

let mockRow: Record<string, unknown>;
let mockValuation: { totalValue: number; missingCostCount: number } | undefined;
const idle = () => ({ mutate: jest.fn(), isPending: false });
jest.mock("@/lib/api/inventory", () => ({
  useStockOverview: () => ({ data: [mockRow], isLoading: false }),
  useSuppliers: () => ({ data: [], isLoading: false }),
  useRecordAdjustment: () => idle(),
  useCreateSupplier: () => idle(),
  useUpdateSupplier: () => idle(),
  useForecasting: () => ({ data: [], isLoading: false }),
  useUpdateReorderSettings: () => idle(),
  useInventoryValuation: () => ({ data: mockValuation }),
  useBulkSetCostBasis: () => idle(),
  useRecomputeCosts: () => idle(),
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

// cost, value of the row, value of the tile, and every text that gives one away
const COSTS = {
  known: [17.43, 871.5, 4321.09, ["$174.30", "$17.43", "$871.50", "$4,321.09"]],
  none: [null, null, 0, ["$0.00", "Record purchase receipts", "record purchases to update"]],
  zero: [0, 0, 0, ["$0.00", "Record purchase receipts", "record purchases to update"]],
} as const;
type Cost = keyof typeof COSTS;

function open(cost: Cost, width: number, page: { start?: "hidden" | "shown"; mayShow?: boolean }) {
  const [averageCost, totalValue, tile] = COSTS[cost];
  setViewportWidth(width);
  mockMaySee = page.mayShow !== false;
  mockValuation = { totalValue: tile, missingCostCount: 0 };
  mockRow = {
    id: "a",
    name: "Acme Cola",
    sku: "COLA",
    category: "Drinks",
    unit: "case",
    currentStock: 50,
    averageCost,
    totalValue,
    isActive: true,
    unitsPerBox: 10,
    parentProductId: null,
    hasVariants: false,
  };
  return render(
    <CostPage {...page}>
      <InventoryPage />
    </CostPage>,
  ).container;
}

const rows = (Object.keys(COSTS) as Cost[]).flatMap((c) => [[c, 1440] as const, [c, 390] as const]);

describe.each(rows)("inventory cost eye: cost %s at %i px", (cost, width) => {
  const figures = COSTS[cost][3];

  it("starts hidden: no figure in the page; the eye brings them, and takes them away again", () => {
    const html = open(cost, width, { start: "hidden" });
    for (const f of figures) expect(html.innerHTML).not.toContain(f);
    expect(html.innerHTML).toContain("Acme Cola");
    fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
    for (const f of figures) expect(html.innerHTML).toContain(f);
    fireEvent.click(screen.getByRole("button", { name: "Hide cost" }));
    for (const f of figures) expect(html.innerHTML).not.toContain(f);
  });

  it("starts shown: every figure as before", () => {
    const html = open(cost, width, { start: "shown" });
    for (const f of figures) expect(html.innerHTML).toContain(f);
  });

  it("no right to see costs: no eye and no figure", () => {
    const html = open(cost, width, { mayShow: false });
    expect(screen.queryByRole("button", { name: /(show|hide) cost/i })).toBeNull();
    for (const f of figures) expect(html.innerHTML).not.toContain(f);
  });
});
