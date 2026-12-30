import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import ProductDetailPage from "./page";

/**
 * W-3743: the page shows and keeps a product's complete name. Mounts the real page (children and network mocked).
 */
const mutate = jest.fn();
const toast = jest.fn();
const base = { unit: "each", pricePerUnit: "1.00", isActive: true, images: [], variants: [] };
const FAMILY = { ...base, id: "p1", name: "Acme Bar 20K", parentProductId: null };
const inFamily = { ...base, parentProductId: "p1", parent: { id: "p1", name: "Acme Bar 20K" } };
const MARKED = {
  ...inFamily,
  id: "v1",
  name: "Acme Bar 15K - Mint",
  variantName: "Mint",
  nameIsWhole: true,
};
const SHORT = { ...inFamily, id: "v2", name: "Lime", variantName: "Lime", nameIsWhole: false };
const ALONE = { ...base, id: "s1", name: "Acme Bar 15K 5CT - Berry", parentProductId: null };
let current: Record<string, unknown> = MARKED;

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: (current as { id: string }).id }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("next/link", () => ({ __esModule: true, default: (p: any) => <a {...p} /> }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: (...a: unknown[]) => toast(...a) }),
}));
jest.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { role: "OPERATOR" } }),
  useOptionalAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProduct: () => ({ data: current, isLoading: false }),
  useProducts: () => ({ data: { data: [FAMILY, MARKED, SHORT, ALONE] } }),
  useUpdateProduct: () => ({ mutate, isPending: false }),
  useUploadProductImages: () => ({ mutate: jest.fn(), isPending: false }),
  useDeleteProductImage: () => ({ mutate: jest.fn(), isPending: false }),
  useCreateProduct: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/cost-history", () => ({ useCostHistory: () => ({ data: [] }) }));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
  useRegulatedTemplates: () => ({ data: [] }),
}));
jest.mock("@/lib/api/tier-labels", () => ({ useTierLabels: () => ({ data: undefined }) }));
jest.mock("@/lib/api/tobacco", () => ({
  TOBACCO_ADDON: "tobacco",
  useHasAddon: () => false,
}));
jest.mock("@/lib/api/addons", () => ({ MSRP_ADDON: "msrp" }));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: [] }), patch: jest.fn() },
}));

function mount() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ProductDetailPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mutate.mockReset();
  toast.mockReset();
});
// The sticky edit bar renders its own Save; target the header one.
const headerSave = () =>
  screen
    .getAllByRole("button", { name: /^save/i })
    .find((b) => !b.closest('[data-testid="sticky-edit-bar"]'))!;

const edit = (product: Record<string, unknown>) => {
  current = product;
  mount();
  fireEvent.click(screen.getAllByTitle("Edit product")[0]);
};
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const saved = () => {
  fireEvent.click(headerSave());
  return mutate.mock.calls[0][0] as Record<string, unknown>;
};
/** The line under the flavor field, as one text. */
const line = () => screen.queryByTestId("name-after-save")?.textContent ?? null;

describe("W-3743: a marked product in edit mode", () => {
  it("has its complete name in a normal field, says nothing new and sends no name when nothing changed", () => {
    edit(MARKED);
    expect(screen.getByLabelText("Product name")).toHaveValue("Acme Bar 15K - Mint");
    expect(line()).toBeNull();
    expect(saved().name).toBeUndefined();
  });

  it("shows the new complete name before Save when the name ends with the flavor", () => {
    edit(MARKED);
    type("Flavor / variety", "Berry");
    expect(line()).toBe("Name will be: Acme Bar 15K - Berry");
    expect(saved()).toMatchObject({ name: undefined, variantName: "Berry" });
  });

  it("says the name stays when it does not end with the flavor", () => {
    edit({ ...MARKED, name: "Acme Mint Bar 15K" });
    type("Flavor / variety", "Berry");
    expect(line()).toBe("The name stays as it is. You can change it above.");
  });

  it("sends a typed name as typed", () => {
    edit(MARKED);
    type("Product name", "Acme Bar 15K 5CT - Mint");
    expect(saved().name).toBe("Acme Bar 15K 5CT - Mint");
  });
});

describe("W-3743: an old short product in edit mode", () => {
  it("keeps the grey family and flavor name, and saves a flavor edit alone", () => {
    edit(SHORT);
    expect(screen.queryByLabelText("Product name")).toBeNull();
    type("Flavor / variety", "Berry");
    expect(line()).toBe("Name will be: Acme Bar 20K - Berry");
    expect(saved()).toMatchObject({ name: undefined, variantName: "Berry" });
  });

  it("keeps the flavor edit when the family is not in the page's product list", () => {
    edit({ ...SHORT, parentProductId: "p9", parent: { id: "p9", name: "Acme Pod" } });
    type("Flavor / variety", "Berry");
    expect(line()).toBe("Name will be: Acme Pod - Berry");
    expect(saved()).toMatchObject({ name: undefined, variantName: "Berry" });
  });
});

it("a product joining a family keeps its name, and the window says so before the link", () => {
  current = ALONE;
  mount();
  fireEvent.click(screen.getByRole("button", { name: /make variant of/i }));
  fireEvent.change(document.querySelector("select:not(#costing-method-select)")!, {
    target: { value: "p1" },
  });
  fireEvent.change(screen.getByPlaceholderText(/Chocolate/), { target: { value: "Berry" } });
  expect(line()).toBe("Name will be: Acme Bar 15K 5CT - Berry");
});

it("the variants list tells two flavors of one label apart", () => {
  const china = { ...MARKED, id: "v3", name: "Acme Bar - China - Mint" };
  current = { ...FAMILY, variantName: "Original", variants: [china, MARKED, SHORT] };
  mount();
  for (const name of ["Acme Bar - China - Mint", "Acme Bar 15K - Mint", "Lime"])
    expect(screen.getByRole("link", { name })).toBeInTheDocument();
});

it("says in one sentence when an unlinked product had to keep its short name", () => {
  jest.spyOn(window, "confirm").mockReturnValue(true);
  mutate.mockImplementation((_p: unknown, opts: { onSuccess: (d: unknown) => void }) =>
    opts.onSuccess({ name: "Lime", keptShortName: true }),
  );
  current = SHORT;
  mount();
  fireEvent.click(screen.getAllByRole("button", { name: /unlink/i })[0]);
  expect(toast.mock.calls[0][0].description).toBe(
    'Another product already has the full name, so this one is now called "Lime".',
  );
});

// K14 FE1: the page waits for the units v2 flag; these tests are flag-off, so it is known.
jest.mock("@/lib/api/units-v2", () => ({
  ...jest.requireActual("@/lib/api/units-v2"),
  usePricesV2Pending: () => false,
}));
