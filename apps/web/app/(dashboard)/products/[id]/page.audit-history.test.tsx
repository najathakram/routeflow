import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import ProductDetailPage from "./page";

/** W-1504 PR-8b: the product page mounts History for THIS product, for staff only; a 403 renders nothing. */
const useAuditHistory = jest.fn();
jest.mock("@/lib/api/audit", () => ({
  useAuditHistory: (...a: unknown[]) => useAuditHistory(...a),
}));
let role = "OPERATOR";
const PRODUCT = {
  id: "p1",
  name: "Acme Widget",
  sku: "SKU-1",
  unit: "CASE",
  pricePerUnit: "1800",
  category: "Misc",
  isActive: true,
  kind: "STANDALONE",
  currentStock: 0,
  images: [],
  imageKeys: [],
  unitsPerBox: 24,
  parentProductId: null,
};
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "p1" }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role } }),
}));
jest.mock("@/lib/api/products", () => ({
  useProduct: () => ({ data: PRODUCT, isLoading: false }),
  useProducts: () => ({ data: { data: [] } }),
  useUpdateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUploadProductImages: () => ({ mutate: jest.fn(), isPending: false }),
  useDeleteProductImage: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateProduct: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/units-v2", () => ({
  ...jest.requireActual("@/lib/api/units-v2"),
  usePricesV2Enabled: () => false,
  usePricesV2Pending: () => false,
}));
jest.mock("@/lib/api/cost-history", () => ({ useCostHistory: () => ({ data: [] }) }));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
  useRegulatedTemplates: () => ({ data: [] }),
}));
jest.mock("@/lib/api/tier-labels", () => ({ useTierLabels: () => ({ data: undefined }) }));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => false, TOBACCO_ADDON: "tobacco" }));
jest.mock("../_components/product-status", () => ({
  ...jest.requireActual("../_components/product-status"),
  ProductStatusBadge: () => null,
}));
jest.mock("./useReactivateFlow", () => ({ useReactivateFlow: () => ({}) }));
jest.mock("./useDeleteProductFlow", () => ({ useDeleteProductFlow: () => ({}) }));
for (const m of [
  "./ProductStockCostCard",
  "./ProductLabelsCard",
  "./ProductPortalVisibilityCard",
  "./ProductUnitsCard",
  "./ProductPricingV2",
  "./DemandCard",
  "./SalesHistoryCard",
  "./DeleteProductConfirm",
  "./ProductInsightsExport",
  "./ProductHeaderControls",
  "./LegacyVariantsActions",
  "./ImageLightbox",
  "./CropModal",
]) {
  jest.mock(m, () => new Proxy({}, { get: () => () => null }));
}
jest.mock("@/components/family/FamilyVariantsEditor", () => ({ FamilyVariantsEditor: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));
jest.mock("@/components/CategoryCombobox", () => ({ CategoryCombobox: () => null }));
jest.mock("@/components/SubcategoryCombobox", () => ({ SubcategoryCombobox: () => null }));
jest.mock("@/components/SetCostModal", () => ({ SetCostModal: () => null }));
jest.mock("@/components/VariantSplitModal", () => ({ VariantSplitModal: () => null }));
jest.mock("@/components/PackSizePrompt", () => ({ PackSizePrompt: () => null }));

const row = (over = {}) => ({
  id: "e1",
  at: "2026-12-02T15:04:00.000Z",
  action: "product.cost-changed",
  label: "Cost changed",
  area: "COST",
  actor: { id: "u", name: "Pat" },
  bySupport: false,
  via: null,
  before: null,
  after: null,
  reason: null,
  refs: [],
  source: "AUDIT",
  legacy: false,
  ...over,
});
const state = (over: object) => ({
  isPending: false,
  isError: false,
  error: null,
  hasNextPage: false,
  ...over,
});

describe("Product page History (W-1504 PR-8b)", () => {
  beforeEach(() => {
    role = "OPERATOR";
    useAuditHistory.mockReset();
  });

  it("mounts the panel for this product; shows the label, never the action code, and legacy rows", () => {
    useAuditHistory.mockReturnValue(
      state({
        data: {
          pages: [{ entries: [row(), row({ id: "e2", label: "Stock moved", legacy: true })] }],
        },
      }),
    );
    renderWithProviders(<ProductDetailPage />);
    expect(useAuditHistory).toHaveBeenCalledWith("Product", "p1", 5);
    expect(screen.getByText("Cost changed")).toBeInTheDocument();
    expect(screen.getByText("Stock moved")).toBeInTheDocument();
    expect(screen.queryByText(/product\.cost-changed|user\./)).toBeNull();
  });

  it("sits below Variants and asks for a short first page of 5", () => {
    useAuditHistory.mockReturnValue(state({ data: { pages: [{ entries: [row()] }] } }));
    renderWithProviders(<ProductDetailPage />);
    expect(useAuditHistory).toHaveBeenCalledWith("Product", "p1", 5);
    const variants = screen.getByText("Variants");
    const history = screen.getByTestId("audit-history");
    expect(
      variants.compareDocumentPosition(history) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("states: loading, empty, error with retry", () => {
    useAuditHistory.mockReturnValue(state({ isPending: true }));
    const { unmount } = renderWithProviders(<ProductDetailPage />);
    expect(screen.getByText("Loading history")).toBeInTheDocument();
    unmount();
    useAuditHistory.mockReturnValue(state({ data: { pages: [{ entries: [] }] } }));
    const second = renderWithProviders(<ProductDetailPage />);
    expect(screen.getByText(/No changes recorded since/)).toBeInTheDocument();
    second.unmount();
    useAuditHistory.mockReturnValue(
      state({ isError: true, error: { response: { status: 500 } }, refetch: jest.fn() }),
    );
    renderWithProviders(<ProductDetailPage />);
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("a 403 renders no History card", () => {
    useAuditHistory.mockReturnValue(state({ isError: true, error: { response: { status: 403 } } }));
    renderWithProviders(<ProductDetailPage />);
    expect(screen.queryByTestId("audit-history")).not.toBeInTheDocument();
  });

  it("a buyer never mounts it", () => {
    role = "CUSTOMER";
    useAuditHistory.mockReturnValue(state({ data: { pages: [{ entries: [row()] }] } }));
    renderWithProviders(<ProductDetailPage />);
    expect(useAuditHistory).not.toHaveBeenCalled();
  });
});
