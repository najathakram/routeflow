/** W-4040: the "add a variant" line under a product that is sold itself and has variants. */
import * as React from "react";
import * as fs from "fs";
import * as path from "path";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { READ_ONLY_SENTENCE } from "@routeflow/types/read-only-copy";
import { AddVariantLine } from "@/components/family/AddVariantLine";
import ProductDetailPage from "./page";

const KEEPS = "The product keeps its name, price and stock.";
const MAIN = {
  id: "p1",
  name: "Acme Soda",
  variantName: null,
  parentProductId: null,
  unit: "each",
  pricePerUnit: "24.00",
  priceTier2: "22.00",
  priceTier3: "21.00",
  priceTier4: "20.00",
  priceTier5: "19.00",
  unitsPerBox: 12,
  category: "Drinks",
  currentStock: 7,
  isActive: true,
  images: [],
  variants: [] as object[],
};
let current: Record<string, unknown> = MAIN;
let role = "OPERATOR";
let modes = { mixed_packs: "off" };
const post = jest.fn();

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "p1" }),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
}));
jest.mock("next/link", () => ({ __esModule: true, default: (p: any) => <a {...p} /> }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  useAuth: () => ({ user: { role } }),
  useOptionalAuth: () => ({ user: { role } }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProduct: () => ({ data: current, isLoading: false }),
  useProducts: () => ({ data: { data: [] } }),
  useUpdateProduct: () => ({ mutate: jest.fn(), isPending: false }),
  useUploadProductImages: () => ({ mutate: jest.fn(), isPending: false }),
  useDeleteProductImage: () => ({ mutate: jest.fn(), isPending: false }),
}));
// The page's other cards read their own data; none is under test here.
jest.mock("./ProductLabelsCard", () => ({ ProductLabelsCard: () => null }));
jest.mock("./ProductInsightsExport", () => ({ ProductInsightsExport: () => null }));
jest.mock("./CostHistoryCard", () => ({ CostHistoryCard: () => null }));
jest.mock("./CostingMethodCard", () => ({ CostingMethodCard: () => null }));
jest.mock("./ProductMerchandising", () => ({ ProductMerchandising: () => null }));
jest.mock("@/components/audit/AuditHistoryPanel", () => ({ AuditHistoryPanel: () => null }));
jest.mock("./OpenOrdersCard", () => ({ OpenOrdersCard: () => null }));
jest.mock("./ProductStockCostCard", () => ({ ProductStockCostCard: () => null }));
jest.mock("./ProductUnitsCard", () => ({ ProductUnitsCard: () => null }));
jest.mock("./ProductPortalVisibilityCard", () => ({ ProductPortalVisibilityCard: () => null }));
jest.mock("./DemandCard", () => ({ DemandCard: () => null }));
jest.mock("./SalesHistoryCard", () => ({ SalesHistoryCard: () => null }));
jest.mock("@/lib/api/cost-history", () => ({ useCostHistory: () => ({ data: [] }) }));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
  useRegulatedTemplates: () => ({ data: [] }),
}));
jest.mock("@/lib/api/tier-labels", () => ({ useTierLabels: () => ({ data: undefined }) }));
jest.mock("@/lib/api/tobacco", () => ({ TOBACCO_ADDON: "tobacco", useHasAddon: () => false }));
jest.mock("@/lib/api/addons", () => ({ MSRP_ADDON: "msrp" }));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: jest.fn(async (url: string) => ({
      data: url === "/tenants/me/features" ? { modes } : [],
    })),
    patch: jest.fn(),
    post: (...a: unknown[]) => post(...a),
  },
}));
jest.mock("@/lib/api/units-v2", () => ({
  ...jest.requireActual("@/lib/api/units-v2"),
  usePricesV2Pending: () => false,
}));

const qc = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
async function mount(over: Record<string, unknown> = {}) {
  current = { ...MAIN, ...over };
  const client = qc();
  const ui = () => (
    <QueryClientProvider client={client}>
      <ProductDetailPage />
    </QueryClientProvider>
  );
  const page = render(ui());
  await act(async () => undefined);
  return { ...page, again: () => page.rerender(ui()) };
}
const form = () => screen.queryByRole("form", { name: "Add a variant" });
const line = () => within(form()!);
const box = (label: string) =>
  line().getByLabelText(new RegExp(`^New variant ${label}`)) as HTMLInputElement;
const type = (label: string, value: string) => fireEvent.change(box(label), { target: { value } });
const add = () =>
  act(async () => void fireEvent.click(line().getByRole("button", { name: "Add" })));
const body = (i = 0) => JSON.stringify(post.mock.calls[i][1]);

/** What the "Add variant" window sends for "Mint" on MAIN: the line must send the same, byte for byte. */
const sentFor = (price = "24", tiers = ["22", "21", "20", "19"], codes: object = {}) =>
  JSON.stringify({
    name: "Mint",
    parentProductId: "p1",
    variantName: "Mint",
    ...codes,
    unit: "each",
    pricePerUnit: price,
    priceTier2: tiers[0],
    priceTier3: tiers[1],
    priceTier4: tiers[2],
    priceTier5: tiers[3],
    category: "Drinks",
  });
const all = (price: string) => [price, price, price, price];
/** The barcode is the one field the window has no box for; it goes last. */
const withBarcode = (json: string, barcode: string) =>
  JSON.stringify({ ...JSON.parse(json), barcode });

beforeEach(() => {
  role = "OPERATOR";
  modes = { mixed_packs: "off" };
  post.mockReset();
  post.mockResolvedValue({ data: { id: "v1" } });
});

it("the window sends the same body as before", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button", { name: /add variant/i }));
  fireEvent.change(screen.getByPlaceholderText(/Chocolate/), { target: { value: "Mint" } });
  await act(
    async () => void fireEvent.click(screen.getByRole("button", { name: /create variant/i })),
  );
  expect(post.mock.calls[0][0]).toBe("/products");
  expect(body()).toBe(sentFor());
});

describe("what the line sends", () => {
  it.each([
    ["price untouched", {}, "off", {}, sentFor()],
    ["a typed price", {}, "off", { Price: "5.00" }, sentFor("5.00", all("5.00"))],
    ["a typed price, family pricing on", {}, "on", { Price: "5.00" }, sentFor("5.00", all("5.00"))],
    ["a price with spaces around it", {}, "off", { Price: " 5.00 " }, sentFor("5.00", all("5.00"))],
    [
      "a higher price, levels at the list price follow",
      { priceTier2: "24.00", priceTier3: "24.00", priceTier4: "24.00", priceTier5: "24.00" },
      "off",
      { Price: "30.00" },
      sentFor("30.00", all("30.00")),
    ],
    ["a higher price, lower levels stay", {}, "off", { Price: "30.00" }, sentFor("30.00")],
    ["price untouched, family pricing on", {}, "on", {}, sentFor()],
    [
      "the main's levels are 0",
      { priceTier2: "0", priceTier3: "0", priceTier4: "0", priceTier5: "0" },
      "off",
      {},
      sentFor("24", ["0", "0", "0", "0"]),
    ],
    ["no box size", { unitsPerBox: null }, "off", {}, sentFor()],
    ["a SKU", {}, "off", { SKU: "1042" }, sentFor("24", undefined, { sku: "1042" })],
    ["a barcode", {}, "off", { Barcode: "0400" }, withBarcode(sentFor(), "0400")],
    [
      "SKU equals barcode",
      {},
      "off",
      { SKU: "0400", Barcode: "0400" },
      withBarcode(sentFor("24", undefined, { sku: "0400" }), "0400"),
    ],
  ])("%s", async (_row, main, mixed, typed, expected) => {
    modes = { mixed_packs: mixed };
    await mount(main);
    type("Name", "Mint");
    for (const [label, value] of Object.entries(typed)) type(label, value as string);
    await add();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(post.mock.calls[0][0]).toBe("/products");
    expect(body()).toBe(expected);
  });

  it("a name, a scan, a scan: one variant with both codes", async () => {
    const user = userEvent.setup();
    await mount();
    await user.click(box("Name"));
    await user.keyboard("Mint{Tab}1042{Enter}0400{Enter}");
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    expect(body()).toBe(withBarcode(sentFor("24", undefined, { sku: "1042" }), "0400"));
  });

  it("a main without a price: blank box, asked for, nothing sent", async () => {
    await mount({ pricePerUnit: "0" });
    expect(box("Price").value).toBe("");
    type("Name", "Mint");
    await add();
    expect(line().getByText("Enter a price.")).toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
  });

  it("two entered while the first saves: in order, one at a time", async () => {
    const done: Array<() => void> = [];
    post.mockImplementation(
      () => new Promise((resolve) => done.push(() => resolve({ data: { id: "v" } }))),
    );
    await mount();
    type("Name", "Mint");
    await add();
    type("Name", "Lime");
    await add();
    expect(post).toHaveBeenCalledTimes(1);
    await act(async () => done[0]());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(post.mock.calls.map(([, b]) => b.name)).toEqual(["Mint", "Lime"]);
  });
});

describe("what stands at the line", () => {
  it("the price box stays with family pricing on, and names the box", async () => {
    modes = { mixed_packs: "on" };
    await mount();
    expect(box("Price").value).toBe("24");
    expect(box("Price")).toHaveAccessibleName("New variant Price, 12 per box");
  });

  it("says before the press what happens to the product, and the new name while one is typed", async () => {
    await mount();
    expect(screen.getByText(KEEPS)).toBeInTheDocument();
    expect(screen.queryByTestId("name-after-save")).toBeNull();
    type("Name", "Mint");
    expect(screen.getByTestId("name-after-save")).toHaveTextContent(
      "Name will be: Acme Soda - Mint",
    );
  });

  it("the Name box reads out the new name and what the product keeps", async () => {
    await mount();
    type("Name", "Mint");
    expect(box("Name")).toHaveAccessibleDescription(
      /Name will be: Acme Soda - Mint.*The product keeps its name, price and stock\./,
    );
    type("Name", "");
    expect(box("Name")).toHaveAccessibleDescription(KEEPS);
  });

  it("a family page's line has no description on its boxes", () => {
    const { container } = render(
      <QueryClientProvider client={qc()}>
        <AddVariantLine familyId="f1" />
      </QueryClientProvider>,
    );
    expect(container.querySelector("[aria-describedby]")).toBeNull();
  });

  it('the "Make variant of" window uses the same constant', () => {
    const page = fs.readFileSync(path.join(__dirname, "page.tsx"), "utf8");
    expect(page).toContain("{KEEPS_COPY}");
    expect(page).not.toContain("keeps its name, price and stock");
  });

  it.each([
    ["no variants yet", {}, "OPERATOR", true],
    ["an admin", {}, "TENANT_ADMIN", true],
    ["an inactive product", { isActive: false }, "OPERATOR", false],
    ["a variant's page", { parentProductId: "f1" }, "OPERATOR", false],
    ["a person who can't edit", {}, "DRIVER", false],
  ])("%s", async (_row, over, who, shown) => {
    role = who;
    await mount(over);
    expect(!!form()).toBe(shown);
  });

  it("an inactive product keeps its card and its button", async () => {
    await mount({ isActive: false });
    expect(screen.getByRole("button", { name: "Add variant" })).toBeInTheDocument();
  });

  it("a typed draft on the page survives an add", async () => {
    const user = userEvent.setup();
    const page = await mount();
    await user.click(screen.getByTitle("Edit product"));
    fireEvent.change(screen.getByDisplayValue("Acme Soda"), { target: { value: "Acme Cola" } });
    type("Name", "Mint");
    await add();
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    // The read after the save: the product now lists the variant.
    current = {
      ...current,
      variants: [{ id: "v1", name: "Acme Soda - Mint", variantName: "Mint", isActive: true }],
    };
    page.again();
    expect(screen.getByRole("link", { name: /Mint/ })).toBeInTheDocument();
    expect(screen.getByDisplayValue("Acme Cola")).toBeInTheDocument();
  });

  const refused = (status: number, data: object) => ({ response: { status, data } });
  it.each([
    [
      "SKU in use",
      refused(400, { code: "PRODUCT_CODE_IN_USE", field: "sku", message: "SKU already exists" }),
      "that SKU is already used by another product. Use a different SKU.",
    ],
    [
      "barcode in use",
      refused(400, {
        code: "PRODUCT_CODE_IN_USE",
        field: "barcode",
        message: "Barcode already exists",
      }),
      "that barcode is already used by another product. Use a different barcode.",
    ],
    [
      "name in use",
      refused(409, { message: 'A variant named "Mint" already exists for this product' }),
      'a variant named "Mint" already exists for this product',
    ],
    [
      "SKU taken meanwhile",
      refused(409, { code: "CODE_TAKEN", field: "sku", message: 'SKU "1" is already used by x.' }),
      "something went wrong. Please try again.",
    ],
    [
      "read-only",
      refused(403, { code: "READ_ONLY" }),
      READ_ONLY_SENTENCE.charAt(0).toLowerCase() + READ_ONLY_SENTENCE.slice(1),
    ],
  ])("refused, %s: named in the list", async (_row, err, said) => {
    post.mockRejectedValue(err);
    await mount();
    type("Name", "Mint");
    await add();
    await waitFor(() =>
      expect(line().getByRole("alert")).toHaveTextContent(`Mint wasn't added: ${said}`),
    );
  });
});
