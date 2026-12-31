import * as React from "react";
import userEvent from "@testing-library/user-event";
import { screen, within, waitFor, renderWithProviders } from "@/test-utils/render";
import { setWideViewport } from "@/test-utils/viewport";
import { PRODUCT_COLUMNS } from "./_components/product-columns";
import ProductsPage from "./page";

setWideViewport();

/** W-2863: the business's choice of columns on the products list, grid cards and table. */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/products",
  useSearchParams: () => new URLSearchParams(""),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
let mockRole = "TENANT_ADMIN";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: mockRole } }),
  useOptionalAuth: () => ({ user: { id: "u1", role: mockRole } }),
}));
/** The permission groups an operator holds. */
let mockGroups: string[] = [];
const mockGet = jest.fn();
const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
    post: jest.fn(),
  },
}));
const mockResult = {
  data: [
    {
      id: "p1",
      name: "Acme Lime Soda",
      sku: "ACME-1",
      category: "Drinks",
      unit: "Case",
      pricePerUnit: "24",
      priceTier2: "22",
      msrp: "3",
      isActive: true,
      isNew: true,
      currentStock: 40,
      trackedCategoryId: "s1",
    },
  ],
  meta: { total: 1, page: 1, limit: 50, totalPages: 1 },
};
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: mockResult, isLoading: false, isError: false }),
  useProductCategories: () => ({ data: undefined }),
  previewFamilyMove: jest.fn(),
  useUpdateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useBulkDeleteProducts: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
let mockExtras = true;
const mockSections = [{ id: "s1", name: "Tobacco type", active: true }];
jest.mock("@/lib/api/tier-labels", () => ({
  ...jest.requireActual("@/lib/api/tier-labels"),
  useTierLabels: () => ({ data: { "2": "Wholesale" } }),
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: mockExtras ? mockSections : [] }),
}));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => mockExtras }));
jest.mock("@/components/ProductCreateModal", () => ({ ProductCreateModal: () => null }));
jest.mock("@/components/GroupAsVariantsModal", () => ({ GroupAsVariantsModal: () => null }));
jest.mock("@/components/AssignToSectionModal", () => ({ AssignToSectionModal: () => null }));
jest.mock("@/components/family/NewFamilyButton", () => ({ NewFamilyButton: () => null }));
jest.mock("@/components/restrictions/RestrictMenu", () => ({ RestrictMenu: () => null }));
jest.mock("@/components/restrictions/SelectAllMatching", () => ({ SelectAllMatching: () => null }));
jest.mock("./_components/ProductsExportButton", () => ({ ProductsExportButton: () => null }));
jest.mock("./_components/SectionEditCell", () => ({ SectionEditCell: () => null }));

/** The server's stored choice. */
let stored: string[] = [];
beforeEach(() => {
  mockRole = "TENANT_ADMIN";
  mockExtras = true;
  mockGroups = [];
  stored = [];
  mockGet.mockReset();
  mockPatch.mockReset();
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data:
        url === "/settings"
          ? { listColumns: { products: stored } }
          : url === "/users/me/permissions"
            ? { groups: mockGroups }
            : {},
    }),
  );
  mockPatch.mockImplementation((_url: string, body: { hidden: string[] }) => {
    stored = body.hidden;
    return Promise.resolve({ data: body });
  });
});

const headers = () =>
  within(screen.getByRole("table"))
    .getAllByRole("columnheader")
    .map((th) => th.textContent?.trim() ?? "")
    .filter(Boolean);
const bodyRow = () => within(screen.getByRole("table")).getAllByRole("row")[1]!;
const ALL = PRODUCT_COLUMNS.filter((c) => c.hideable).map((c) => c.id);
/** Labels that live inside another column's cell, not under a header of their own. */
const INSIDE = ["badges", "noCost"];
const grid = async () => {
  renderWithProviders(<ProductsPage />);
  return (await screen.findByText("Acme Lime Soda")).closest("div.rounded-lg") as HTMLElement;
};
const table = async () => {
  const user = userEvent.setup();
  renderWithProviders(<ProductsPage />);
  await user.click(screen.getByRole("button", { name: "Table view" }));
  await screen.findByRole("table");
  return user;
};

describe("products list: the business's columns", () => {
  it("every table header has its entry in the column list", async () => {
    await table();
    const labels = PRODUCT_COLUMNS.filter((c) => !INSIDE.includes(c.id)).map((c) =>
      c.id === "priceTier2" ? "Wholesale" : c.label,
    );
    expect(headers()).toEqual(labels);
  });

  it("the grid card follows the choice", async () => {
    stored = ALL;
    const card = await grid();
    expect(card).toHaveTextContent("Acme Lime Soda");
    expect(card).not.toHaveTextContent(/ACME-1|\$24|New|Tobacco type|40|stock/i);
  });

  it("the table hides the stored columns, badges and name line included, never Product", async () => {
    stored = ["name", ...ALL];
    await table();
    expect(headers()).toEqual(["Product"]);
    expect(bodyRow()).toHaveTextContent("Acme Lime Soda");
    expect(bodyRow()).not.toHaveTextContent(/ACME-1|Case|New|No cost set/);
  });

  it('"No cost set" keeps standing beside the name when Avg cost is hidden', async () => {
    stored = ["averageCost"];
    await table();
    expect(headers()).not.toContain("Avg cost");
    const nameCell = within(bodyRow()).getAllByRole("cell")[0]!;
    // A real space: the chip is not glued to the name.
    expect(nameCell.textContent).toContain(" No cost set");
  });

  it('no "No cost set" beside the name for an operator who may not see cost', async () => {
    mockRole = "OPERATOR";
    stored = ["averageCost"];
    await table();
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/users/me/permissions"));
    expect(bodyRow()).not.toHaveTextContent("No cost set");
  });

  it.each([
    ["an admin", "TENANT_ADMIN", [], true],
    ["staff with pricing", "OPERATOR", ["PRICING"], true],
    ["staff without pricing", "OPERATOR", ["CATALOG"], false],
  ])("Avg cost column, no cost in the answer: %s", async (_who, role, groups, maySee) => {
    mockRole = role;
    mockGroups = groups;
    await table();
    await waitFor(() =>
      expect(bodyRow()).toHaveTextContent(maySee ? "No cost set" : "Cost hidden"),
    );
    expect(bodyRow()).not.toHaveTextContent(maySee ? "Cost hidden" : "No cost set");
  });

  it('an operator who holds pricing keeps "No cost set" beside the name', async () => {
    mockRole = "OPERATOR";
    mockGroups = ["PRICING"];
    stored = ["averageCost"];
    await table();
    await waitFor(() => expect(bodyRow()).toHaveTextContent("No cost set"));
  });

  it("the window says why nothing changes while Quick Edit is on", async () => {
    const user = await table();
    await user.click(screen.getByRole("button", { name: "Quick Edit" }));
    await user.click(screen.getByRole("button", { name: "Columns" }));
    expect(
      screen.getAllByText(/Quick Edit shows every column\. Your choice applies when you finish\./),
    ).not.toHaveLength(0);
  });

  it("Quick Edit shows every column, and the choice comes back after it", async () => {
    stored = ["sku", "category", "priceTier2"];
    const user = await table();
    expect(headers()).not.toContain("SKU / Barcode");
    await user.click(screen.getByRole("button", { name: "Quick Edit" }));
    expect(headers()).toEqual(expect.arrayContaining(["SKU / Barcode", "Category", "Wholesale"]));
    expect(within(bodyRow()).getByTitle("Click to edit sku")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Exit Quick Edit" }));
    expect(headers()).not.toContain("SKU / Barcode");
  });

  it("an admin's ticks are saved, in the business's own words", async () => {
    const user = await table();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    const seen = screen.getAllByText(
      "Choose what this list shows. Saved for everyone in your business. Product always shows.",
    );
    expect(seen.filter((el) => !el.closest(".sr-only"))).toHaveLength(1);
    for (const name of ["Type", "MSRP", "Badges", "No cost set"])
      expect(screen.getByRole("checkbox", { name })).toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: "Wholesale" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenLastCalledWith("/settings/list-columns", {
        list: "products",
        hidden: ["priceTier2"],
      }),
    );
  });

  it("no sections and no MSRP add-on: neither is in the picker", async () => {
    mockExtras = false;
    const user = await table();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    expect(screen.queryByRole("checkbox", { name: "Type" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: "MSRP" })).toBeNull();
  });

  it("staff without the admin role get the choice and no button", async () => {
    mockRole = "OPERATOR";
    stored = ["sku"];
    const card = await grid();
    expect(card).not.toHaveTextContent("ACME-1");
    expect(screen.queryByRole("button", { name: "Columns" })).toBeNull();
  });
});
