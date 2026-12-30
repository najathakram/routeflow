import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { fireEvent } from "@testing-library/react";
import { setWideViewport } from "@/test-utils/viewport";
import { CostPage } from "@/test-utils/cost-page";
import ProductsPage from "./page";

/** W-3689: the products list keeps the average cost out of the page until the eye. */

const mockUseProducts = jest.fn();
let mockSettings: Record<string, unknown> = {};
let mockPrefs: Record<string, string> = {};
let mockRole = "TENANT_ADMIN";
const mockPatch = jest.fn();

jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/products",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: mockRole } }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => {
      if (url === "/settings") return Promise.resolve({ data: mockSettings });
      if (url === "/users/me/preferences") return Promise.resolve({ data: mockPrefs });
      return Promise.reject(new Error("no network"));
    },
    patch: (...args: unknown[]) => {
      mockPatch(...args);
      return Promise.resolve({ data: {} });
    },
  },
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: (...args: unknown[]) => mockUseProducts(...args),
  useProductCategories: () => ({ data: [] }),
  useUpdateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useBulkDeleteProducts: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/tier-labels", () => ({ useTierLabels: () => ({ data: undefined }) }));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => false }));
jest.mock("@/components/ProductCreateModal", () => ({ ProductCreateModal: () => null }));
jest.mock("@/components/GroupAsVariantsModal", () => ({ GroupAsVariantsModal: () => null }));
jest.mock("@/components/AssignToSectionModal", () => ({ AssignToSectionModal: () => null }));
jest.mock("@/components/family/NewFamilyButton", () => ({ NewFamilyButton: () => null }));
jest.mock("@/components/restrictions/RestrictMenu", () => ({ RestrictMenu: () => null }));
jest.mock("@/components/restrictions/SelectAllMatching", () => ({ SelectAllMatching: () => null }));
jest.mock("./_components/ProductsExportButton", () => ({ ProductsExportButton: () => null }));

const BASE = {
  id: "p1",
  name: "Acme Cola 12oz",
  sku: "ACME-1",
  unit: "Case",
  category: "Beverages",
  pricePerUnit: "30",
  averageCost: "17.43",
  isActive: true,
  currentStock: 10,
};
let mockRows: any[] = [BASE];
let mockTotal = 8;

beforeEach(() => {
  setWideViewport();
  mockSettings = {};
  mockPrefs = {};
  mockRows = [BASE];
  mockTotal = 8;
  mockRole = "TENANT_ADMIN";
  mockPatch.mockClear();
  mockUseProducts.mockReset();
  mockUseProducts.mockImplementation((params: any) => {
    const limit = params?.limit ?? 50;
    return {
      data: {
        data: mockRows,
        meta: {
          total: mockTotal,
          page: 1,
          limit,
          totalPages: limit === 0 ? 1 : Math.ceil(mockTotal / limit),
        },
      },
      isLoading: false,
      isError: false,
    };
  });
});

it("the average cost is hidden until the eye; the price stays", async () => {
  const { container } = renderWithProviders(
    <CostPage>
      <ProductsPage />
    </CostPage>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Table view" }));
  expect((await screen.findAllByText("Acme Cola 12oz")).length).toBeGreaterThan(0);
  expect(container.innerHTML).toContain("30.00");
  expect(container.innerHTML).not.toContain("17.43");
  fireEvent.click(screen.getByRole("button", { name: "Show cost" }));
  expect(container.innerHTML).toContain("17.43");
});
