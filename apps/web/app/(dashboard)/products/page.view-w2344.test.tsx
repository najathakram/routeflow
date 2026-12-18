import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import ProductsPage from "./page";

// W-2344: Products opens in the view the person last picked (grid or table); Quick Edit shows the table without saving it.

let mockPrefs: Record<string, string> = {};
const mockPatch = jest.fn();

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
      if (url === "/settings") return Promise.resolve({ data: {} });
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
  useProducts: () => ({
    data: {
      data: [
        {
          id: "p1",
          name: "Acme Cola 12oz",
          sku: "ACME-1",
          unit: "Case",
          category: "Beverages",
          pricePerUnit: "30",
          isActive: true,
          currentStock: 10,
        },
      ],
      meta: { total: 1, page: 1, limit: 50, totalPages: 1 },
    },
    isLoading: false,
    isError: false,
  }),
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

beforeEach(() => {
  mockPrefs = {};
  mockPatch.mockClear();
});

const viewPatches = () =>
  mockPatch.mock.calls.filter(([, body]) => body && "list.products.view" in (body as object));

describe("products remembers its view (W-2344)", () => {
  it("no saved view: opens as a grid", async () => {
    renderWithProviders(<ProductsPage />);
    expect(await screen.findByText("Acme Cola 12oz")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByRole("button", { name: "Grid view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("opens in table view when the saved view is table", async () => {
    mockPrefs = { "list.products.view": "table" };
    renderWithProviders(<ProductsPage />);
    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Table view" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("an unknown saved value opens the grid", async () => {
    mockPrefs = { "list.products.view": "tiles" };
    renderWithProviders(<ProductsPage />);
    expect(await screen.findByText("Acme Cola 12oz")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("a toggle pick saves list.products.view", async () => {
    renderWithProviders(<ProductsPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Table view" }));
    expect(await screen.findByRole("table")).toBeInTheDocument();
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/users/me/preferences", {
        "list.products.view": "table",
      }),
    );
  });

  it("Quick Edit switches to table without saving the view", async () => {
    renderWithProviders(<ProductsPage />);
    await userEvent.click(await screen.findByRole("button", { name: /Quick Edit/ }));
    expect(await screen.findByRole("table")).toBeInTheDocument();
    expect(viewPatches()).toHaveLength(0);
  });
});
