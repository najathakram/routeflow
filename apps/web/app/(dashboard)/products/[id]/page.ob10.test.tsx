import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import ProductDetailPage from "./page";

/** OB-10 (F119, F059): no second back link on the page, the legacy stock badge is the shared one, the title yields to the h1. */
const setTitle = jest.fn();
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
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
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
  ProductStatusBadge: ({ status }: { status: string }) => (
    <span data-testid="shared-stock-badge">{status}</span>
  ),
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

describe("OB-10 product detail page", () => {
  beforeEach(() => setTitle.mockClear());

  it("F119: the page has no back link of its own (the header Back is the one)", () => {
    renderWithProviders(<ProductDetailPage />);
    expect(screen.queryByRole("link", { name: "Products" })).toBeNull();
  });

  it("F059: an empty legacy product shows the shared stock badge", () => {
    renderWithProviders(<ProductDetailPage />);
    expect(screen.getByTestId("shared-stock-badge")).toHaveTextContent("OUT_OF_STOCK");
  });

  it("the title yields to the page's own h1", () => {
    renderWithProviders(<ProductDetailPage />);
    expect(setTitle).toHaveBeenCalledWith("Acme Widget", { pageHasH1: true });
  });
});
