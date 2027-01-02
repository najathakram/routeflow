import * as React from "react";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { CreateOrderModal } from "./CreateOrderModal";

/**
 * B1215 C6/C7: a search term that matches ONLY a variant's flavor used to show "No products found"
 * (the variant row was dropped and its parent was never attached), and a FAMILY could be picked as
 * a line. The picker re-attaches the parent, opens it, and never adds a family itself.
 */

window.HTMLElement.prototype.scrollIntoView = jest.fn();

const VARIANT = {
  id: "v-straw",
  name: "Strawberry",
  variantName: "Strawberry",
  kind: "VARIANT",
  parentProductId: "f-pod",
  parent: { id: "f-pod", name: "Sample Pod" },
  unit: "each",
  pricePerUnit: "4.00",
  isActive: true,
};
const FAMILY = {
  id: "f-pod",
  name: "Sample Pod",
  kind: "FAMILY",
  parentProductId: null,
  unit: "each",
  pricePerUnit: "0",
  isActive: true,
  variants: [
    { ...VARIANT, parent: undefined },
    {
      id: "v-mint",
      name: "Mint",
      variantName: "Mint",
      kind: "VARIANT",
      parentProductId: "f-pod",
      unit: "each",
      pricePerUnit: "4.00",
      isActive: true,
    },
  ],
};
let mockRows: unknown[] = [];
let mockScanV2 = false;
const mockCreateOrder = jest.fn();

jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: { data: [{ id: "c1", businessName: "Acme Foods", pricingTier: 1 }] },
  }),
  useCustomerPrices: () => ({ data: [] }),
  useCustomer: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: mockRows } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/orders", () => ({
  useCreateOrder: () => ({
    mutate: (...a: unknown[]) => mockCreateOrder(...a),
    isPending: false,
    error: null,
    reset: jest.fn(),
  }),
  useActiveOrderForCustomer: () => ({ data: undefined }),
  useCustomerPriceHistory: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/drafts", () => ({
  useCreateDraft: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useUpdateDraft: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
  useDeleteDraft: () => ({ mutate: jest.fn() }),
  useDraft: () => ({ data: undefined, isFetching: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({ useTrackedCategories: () => ({ data: [] }) }));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => false }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useOrderUiV2: () => ({ enabled: true, resolved: true }),
  useScanV2: () => mockScanV2,
}));
// The scan screen draws the lines it is given through `renderLine`; the camera isn't under test.
jest.mock("./scan/ScanOrderScreen", () => ({
  ScanOrderScreen: (p: {
    lines: { tempId: string }[];
    renderLine: (line: unknown, ctx: { highlighted: boolean }) => React.ReactNode;
    resolveCode: (code: string) => Promise<unknown>;
  }) => (
    <section aria-label="Scan screen">
      <button type="button" onClick={() => void p.resolveCode("012345678905")}>
        scan one
      </button>
      <ul>{p.lines.map((l) => p.renderLine(l, { highlighted: false }))}</ul>
    </section>
  ),
}));
jest.mock("@/lib/barcode-resolve", () => ({
  resolveProductByCode: async () => ({ notFound: false, archived: false, product: mockRows[0] }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: { taxRate: 0 } }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: () => <button type="button">scan</button>,
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));

const search = () => screen.getByPlaceholderText(/search by name, sku or scan barcode/i);
const type = (term: string) => fireEvent.change(search(), { target: { value: term } });

beforeEach(() => {
  mockRows = [];
  mockScanV2 = false;
  mockCreateOrder.mockClear();
});

describe("CreateOrderModal product search - variant hits and families (B1215)", () => {
  it("C6: a flavor-only hit shows its parent, opened, with the variant selectable", async () => {
    mockRows = [VARIANT];
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    type("strawberry");
    expect(await screen.findByText("Sample Pod")).toBeInTheDocument();
    expect(screen.queryByText("No products found.")).not.toBeInTheDocument();
    const row = await screen.findByRole("option", { name: /Sample Pod - Strawberry/ });
    fireEvent.click(row);
    // the order line is named "<Parent> - <Variant>"
    await waitFor(() => expect(screen.getAllByTitle("Remove")).toHaveLength(1));
    expect(screen.getAllByText("Sample Pod - Strawberry").length).toBeGreaterThan(0);
  });

  it("C7: clicking a FAMILY header only opens it; it is never added as a line", async () => {
    mockRows = [FAMILY];
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    type("pod");
    const header = await screen.findByRole("option", { name: /Sample Pod/ });
    fireEvent.click(header);
    expect(await screen.findByRole("option", { name: /Sample Pod - Mint/ })).toBeInTheDocument();
    expect(screen.queryAllByTitle("Remove")).toHaveLength(0);
  });

  it("C7: a FAMILY with no variants under it is not offered at all", async () => {
    mockRows = [{ ...FAMILY, variants: [] }];
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    type("pod");
    expect(await screen.findByText("No products found.")).toBeInTheDocument();
  });
});

describe("New order: a flavor under its family's name (W-4049)", () => {
  const FAMILY_NAME = "Acme Bar Ultra 50K 5ct";
  const whole = (id: string, flavor: string) => ({
    ...VARIANT,
    id,
    name: `Acme Bar Ultra 50K -${flavor} - 5ct`,
    variantName: flavor,
    nameIsWhole: true,
    parentProductId: "f-bar",
    parent: { id: "f-bar", name: FAMILY_NAME },
  });
  const BLUE = whole("v-blue", "Blue Razz Ice");
  const MANGO = whole("v-mango", "Mango");
  const drawn = (el: HTMLElement) => el.querySelector('span[title] > [aria-hidden="true"]');
  const rows = () => screen.getAllByTitle("Remove").map((b) => b.closest("li")!);
  async function add(term: string, name: string) {
    type(term);
    fireEvent.click(await screen.findByRole("option", { name: new RegExp(`^${name}`) }));
  }

  it("typing the flavor: heading open, rows by flavor, line in two rows", async () => {
    mockRows = [BLUE];
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    type("blue razz");
    const option = await screen.findByRole("option", { name: new RegExp(`^${BLUE.name}`) });
    expect(screen.getByRole("option", { name: new RegExp(`^${FAMILY_NAME}`) })).toBeVisible();
    expect(drawn(option)).toHaveTextContent(/^Blue Razz Ice$/);
    fireEvent.click(option);
    await waitFor(() => expect(screen.getAllByTitle("Remove")).toHaveLength(1));
    const [family, flavor] = Array.from(drawn(rows()[0])!.children);
    expect(family).toHaveTextContent(FAMILY_NAME);
    expect(flavor).toHaveTextContent(/^Blue Razz Ice$/);
  });

  it("after removing the first flavor the next one shows the family; the request has no name", async () => {
    mockRows = [BLUE, MANGO];
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText("Search by business name…"), {
      target: { value: "Acm" },
    });
    fireEvent.click(await screen.findByText("Acme Foods"));
    await add("blue", BLUE.name);
    await add("mango", MANGO.name);
    await waitFor(() => expect(rows()).toHaveLength(2));
    const familyOf = (li: HTMLElement) => within(li).getByText(FAMILY_NAME);
    expect(familyOf(rows()[0])).not.toHaveClass("sm:hidden");
    expect(familyOf(rows()[1])).toHaveClass("sm:hidden");
    fireEvent.click(screen.getAllByTitle("Remove")[0]);
    await waitFor(() => expect(rows()).toHaveLength(1));
    expect(within(rows()[0]).getByText("Mango")).toBeInTheDocument();
    expect(familyOf(rows()[0])).not.toHaveClass("sm:hidden");

    fireEvent.click(screen.getByRole("button", { name: /save as draft/i }));
    await waitFor(() => expect(mockCreateOrder).toHaveBeenCalled());
    const sent = JSON.stringify(mockCreateOrder.mock.calls[0][0]);
    expect(sent).toContain('"productId":"v-mango"');
    expect(sent).not.toMatch(/Acme Bar|parentProductId|"product":/);
  });

  it("two products that would read the same show their full names on their lines", async () => {
    const wave = (id: string, name: string, variantName: string) => ({
      ...whole(id, variantName),
      name,
      parent: { id: "f-bar", name: "Acme Wave 5ct" },
    });
    mockRows = [
      wave("v-mint", "Acme Wave Mint", "Mint"),
      wave("v-mint5", "Acme Wave Mint 5ct", "Mint"),
      wave("v-mango", "Acme Wave Mango 5ct", "Mango"),
    ];
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    const shown = () => rows().map((li) => drawn(li)?.lastChild?.textContent ?? "full");
    await add("mint", "Acme Wave Mint each");
    await waitFor(() => expect(shown()).toEqual(["Mint"]));
    await add("mint", "Acme Wave Mint 5ct");
    await add("mango", "Acme Wave Mango");
    await waitFor(() => expect(shown()).toEqual(["full", "full", "Mango"]));
    expect(within(rows()[1]).getByText("Acme Wave Mint 5ct")).not.toHaveClass("sr-only");
    // the line below a full name keeps its family
    expect(within(rows()[2]).getByText("Acme Wave 5ct")).not.toHaveClass("sm:hidden");
    fireEvent.click(screen.getAllByTitle("Remove")[1]);
    await waitFor(() => expect(shown()).toEqual(["Mint", "Mango"]));
  });

  it("a scanned flavor shows family and flavor on its line, on the scan screen too", async () => {
    mockRows = [BLUE];
    mockScanV2 = true;
    renderWithProviders(<CreateOrderModal isOpen onClose={jest.fn()} />);
    const scan = within(screen.getByRole("region", { name: "Scan screen", hidden: true }));
    fireEvent.click(scan.getByText("scan one"));
    expect(await scan.findByText(FAMILY_NAME)).not.toHaveClass("sm:hidden");
    expect(scan.getByText("Blue Razz Ice")).toBeInTheDocument();
  });
});
