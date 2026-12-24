import * as React from "react";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import ProductsPage from "./page";

// OB-9 (W-1882): the products list screen: Import link, Active chip (inactive behind a chip), Clear filters,
// plain card labels, neutral image area, pager hidden when everything fits.

const mockUseProducts = jest.fn();
let lastParams: any = {};
let lastOptions: any = {};
let mockSettings: Record<string, unknown> = {};
let mockPrefs: Record<string, string> = {};
let mockRole = "OPERATOR";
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
  isActive: true,
  currentStock: 10,
};
let mockRows: any[] = [BASE];
let mockTotal = 8;

beforeEach(() => {
  lastParams = {};
  lastOptions = {};
  mockSettings = {};
  mockPrefs = {};
  mockRows = [BASE];
  mockTotal = 8;
  mockRole = "OPERATOR";
  mockPatch.mockClear();
  mockUseProducts.mockReset();
  mockUseProducts.mockImplementation((params: any, options: any) => {
    lastParams = params;
    lastOptions = options ?? {};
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

describe("OB-9 products list", () => {
  it("F028/F053: an admin sees an Import link that opens the product import", async () => {
    mockRole = "TENANT_ADMIN";
    renderWithProviders(<ProductsPage />);
    const link = await screen.findByRole("link", { name: /^import$/i });
    expect(link).toHaveAttribute("href", "/settings/import");
  });

  it("F028/F053: an operator does not see Import (the import API is admin-only)", async () => {
    renderWithProviders(<ProductsPage />);
    await screen.findByRole("radio", { name: "Active" });
    expect(screen.queryByRole("link", { name: /^import$/i })).toBeNull();
  });

  it("F047 (lead ruling 2026-12-09: search box first, seat B): the search box comes before the first chip", async () => {
    renderWithProviders(<ProductsPage />);
    const chip = await screen.findByRole("radio", { name: "Active" });
    const search = screen.getByRole("searchbox");
    expect(search.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // never narrower than master's w-64 (256px) at 390px; its own full-width row below sm
    expect(search.className).toMatch(/(^| )w-full( |$)/);
    expect(search.className).toMatch(/sm:min-w-\[16rem\]|sm:w-64|sm:min-w-64/);
    // flex-1 is `1 1 0%`: its 0% basis beats w-full, so below sm the box needs its own full-row basis
    expect(search.className).toMatch(/(^| )basis-full( |$)/);
    expect(search.className).toMatch(/sm:basis-auto/);
  });

  it("F045: the helper line sits under the toolbar row, not in it, and still describes the checkbox", async () => {
    renderWithProviders(<ProductsPage />);
    const box = await screen.findByLabelText("Hidden from customers");
    const toolbar = screen.getByTestId("products-toolbar");
    const helper = screen.getByText(/cannot see or order in their portal/i);
    expect(toolbar.contains(box)).toBe(true);
    expect(toolbar.contains(helper)).toBe(false);
    expect(box).toHaveAttribute("aria-describedby", helper.id);
  });

  it("OB-9 round 2: the five stock chips are one Tab stop and ArrowRight moves between them", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ProductsPage />);
    const group = await screen.findByRole("radiogroup");
    const chips = within(group).getAllByRole("radio");
    expect(chips.map((c) => c.textContent)).toEqual([
      "Active",
      "In stock",
      "Low stock",
      "Out of stock",
      "Inactive",
    ]);
    // Radix roving focus: the group is the one tab stop (it hands focus to the chosen chip); no chip is its own stop
    expect([group, ...chips].filter((el) => el.tabIndex === 0)).toHaveLength(1);
    await user.click(screen.getByRole("searchbox"));
    await user.tab();
    expect(document.activeElement).toBe(chips[0]);
    await user.keyboard("{ArrowRight}");
    expect(document.activeElement).toBe(chips[1]);
    // the next Tab leaves the group
    await user.tab();
    expect(group.contains(document.activeElement)).toBe(false);
  });

  it("OB-9 round 2: clicking the active chip keeps it selected", async () => {
    const user = userEvent.setup();
    renderWithProviders(<ProductsPage />);
    const active = await screen.findByRole("radio", { name: "Active" });
    await user.click(active);
    expect(active).toHaveAttribute("aria-checked", "true");
  });

  it("F035/F037: the No SKU and Add photo hints use the readable muted text, not navy/40", async () => {
    mockRows = [{ ...BASE, sku: null }];
    renderWithProviders(<ProductsPage />);
    for (const t of ["No SKU", "Add photo"]) {
      const el = await screen.findByText(t);
      expect(el.className).toMatch(/text-navy\/70/);
      expect(el.className).not.toMatch(/text-navy\/(40|30|20)/);
    }
  });

  it("F045: the hidden filter says Hidden from customers and explains itself in visible text", async () => {
    renderWithProviders(<ProductsPage />);
    expect(await screen.findByLabelText("Hidden from customers")).toBeInTheDocument();
    expect(screen.getByText(/cannot see or order in their portal/i)).toBeVisible();
    expect(screen.queryByText(/Hidden from portal/)).toBeNull();
  });

  it("F030: the default list asks for active products and the first chip reads Active", async () => {
    renderWithProviders(<ProductsPage />);
    const chip = await screen.findByRole("radio", { name: "Active" });
    expect(chip).toHaveAttribute("aria-checked", "true");
    await waitFor(() => expect(lastParams.isActive).toBe(true));
    expect(screen.queryByRole("radio", { name: "All" })).toBeNull();
  });

  it("F030: the Inactive chip asks for inactive products", async () => {
    renderWithProviders(<ProductsPage />);
    await userEvent.click(await screen.findByRole("radio", { name: "Inactive" }));
    await waitFor(() => expect(lastParams.isActive).toBe(false));
  });

  it("F046: Clear filters appears only with a filter on, and resets it", async () => {
    renderWithProviders(<ProductsPage />);
    await screen.findByRole("radio", { name: "Active" });
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    await userEvent.click(screen.getByRole("radio", { name: "Low stock" }));
    await userEvent.click(await screen.findByRole("button", { name: "Clear filters" }));
    expect(screen.getByRole("radio", { name: "Active" })).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("F035: a card without a SKU says No SKU", async () => {
    mockRows = [{ ...BASE, sku: null }];
    renderWithProviders(<ProductsPage />);
    expect(await screen.findByText("No SKU")).toBeInTheDocument();
  });

  it("F037: a card without a photo prompts Add photo", async () => {
    renderWithProviders(<ProductsPage />);
    expect(await screen.findByText("Add photo")).toBeInTheDocument();
  });

  it("F032: an out-of-stock card keeps a neutral image area; the badge carries the status", async () => {
    mockRows = [{ ...BASE, currentStock: 0 }];
    const { container } = renderWithProviders(<ProductsPage />);
    expect(await screen.findByTitle("Out of stock")).toBeInTheDocument();
    expect(container.querySelector(".bg-warning-bg")).toBeNull();
  });

  it("F047: the search box is wide and not pushed to the far end", async () => {
    renderWithProviders(<ProductsPage />);
    const search = await screen.findByPlaceholderText(/Name, SKU/);
    expect(search.className).not.toContain("ml-auto");
    expect(search.className).not.toContain("w-64");
    expect(search.className).toContain("flex-1");
  });

  it("F044: the category select matches the chip height", async () => {
    renderWithProviders(<ProductsPage />);
    const select = await screen.findByRole("combobox", { name: "" });
    expect(select.className).toContain("h-7");
    expect(select.className).toContain("rounded-full");
  });

  it("F051: no rows-per-page or page controls when everything fits on one page", async () => {
    renderWithProviders(<ProductsPage />);
    await screen.findByText("Acme Cola 12oz");
    expect(screen.queryByRole("combobox", { name: /Rows per page/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Last page" })).toBeNull();
  });

  it("F051: the pager stays when there are more rows than the smallest page", async () => {
    mockTotal = 125;
    renderWithProviders(<ProductsPage />);
    expect(await screen.findByRole("combobox", { name: /Rows per page/ })).toBeInTheDocument();
  });
});
