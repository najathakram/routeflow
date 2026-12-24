import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import ProductsPage from "./page";

// IF-9b PR 2 (lead ruling A): Products asks for the person's page size (10, 20, 50, 100 or 200), else the business
// default, else 50. "Show all" stays, is Products' own and is never saved. « and » stay beside the kit pager.

const mockUseProducts = jest.fn();
let lastParams: any = {};
let lastOptions: any = {};
let mockSettings: Record<string, unknown> = {};
let mockPrefs: Record<string, string> = {};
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
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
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

const ROW = {
  id: "p1",
  name: "Acme Cola 12oz",
  sku: "ACME-1",
  unit: "Case",
  category: "Beverages",
  pricePerUnit: "30",
  isActive: true,
  currentStock: 10,
};

beforeEach(() => {
  lastParams = {};
  lastOptions = {};
  mockSettings = {};
  mockPrefs = {};
  mockPatch.mockClear();
  mockUseProducts.mockReset();
  mockUseProducts.mockImplementation((params: any, options: any) => {
    lastParams = params;
    lastOptions = options ?? {};
    const limit = params?.limit ?? 50;
    return {
      data: {
        data: [ROW],
        meta: { total: 125, page: 1, limit, totalPages: limit === 0 ? 1 : Math.ceil(125 / limit) },
      },
      isLoading: false,
      isError: false,
    };
  });
});

async function settledLimit() {
  await waitFor(() => expect(lastOptions.enabled).not.toBe(false));
  return lastParams.limit;
}

describe("products list page size (IF-9b PR 2)", () => {
  it("no choice and no business default: 50, as before", async () => {
    renderWithProviders(<ProductsPage />);
    expect(await settledLimit()).toBe(50);
  });

  it("business default 100 and no personal choice: requests 100", async () => {
    mockSettings = { listDefaultPageSize: 100 };
    renderWithProviders(<ProductsPage />);
    expect(await settledLimit()).toBe(100);
  });

  it("a saved 200 wins (Products alone offers 200)", async () => {
    mockSettings = { listDefaultPageSize: 20 };
    mockPrefs = { "list.products.pageSize": "200" };
    renderWithProviders(<ProductsPage />);
    expect(await settledLimit()).toBe(200);
  });

  it("the kit pager offers 10, 20, 50, 100, 200 and Show all; picking 200 saves it", async () => {
    renderWithProviders(<ProductsPage />);
    await settledLimit();
    const select = await screen.findByRole("combobox", { name: /Rows per page/ });
    expect(Array.from((select as HTMLSelectElement).options).map((o) => o.textContent)).toEqual([
      "10",
      "20",
      "50",
      "100",
      "200",
      "Show all",
    ]);
    await userEvent.selectOptions(select, "200");
    await waitFor(() => expect(lastParams.limit).toBe(200));
    expect(mockPatch).toHaveBeenCalledWith("/users/me/preferences", {
      "list.products.pageSize": "200",
    });
  });

  it("Show all is not persisted", async () => {
    renderWithProviders(<ProductsPage />);
    await settledLimit();
    await userEvent.selectOptions(
      await screen.findByRole("combobox", { name: /Rows per page/ }),
      "0",
    );
    await waitFor(() => expect(lastParams.limit).toBe(0));
    expect(screen.getByText("Showing all 125 products")).toBeInTheDocument();
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("keeps « and » (first and last page) beside the kit pager", async () => {
    renderWithProviders(<ProductsPage />);
    await settledLimit();
    expect(await screen.findByRole("button", { name: "First page" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Last page" })).toBeInTheDocument();
  });
});
