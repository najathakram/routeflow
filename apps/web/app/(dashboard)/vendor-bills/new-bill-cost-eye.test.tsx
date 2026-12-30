import * as React from "react";
import { screen, within, fireEvent, renderWithProviders } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import { CostDisplayProvider } from "@/components/cost/CostDisplay";
import ExpensesPage from "./page";

/** W-3689: the New supplier bill form keeps a filled-in cost and the totals out of the page until the eye. */

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/vendor-bills",
  useSearchParams: () => new URLSearchParams("tab=inventory"),
}));
let mockMode = "standard";
jest.mock("@/lib/tenant-features", () => ({
  ...jest.requireActual("@/lib/tenant-features"),
  useTenantFeatures: () => ({ data: { modes: { "pricing.costDisplay": mockMode } } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroupsState: () => ({ denied: ["PRICING"], pending: false }),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a), post: jest.fn() },
}));
const mockInlineCreated = {
  id: "p12",
  name: "Acme Juice",
  unit: "piece",
  pricePerUnit: "0",
  unitsPerBox: 12,
};
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: ({ onCreated }: { onCreated: (p: unknown) => void }) => (
    <button onClick={() => onCreated(mockInlineCreated)}>finish inline create</button>
  ),
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const PRODUCTS = [
  { id: "p5", name: "Acme Cola", unit: "piece", averageCost: "8.25", unitsPerBox: 5 },
  { id: "p6", name: "Acme Crate", unit: "piece", unitsPerBox: 5 },
  { id: "p1", name: "Acme Bag", unit: "piece", averageCost: "2.5", unitsPerBox: 1 },
];
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: PRODUCTS } }),
}));

const mockCreateBill = jest.fn();
jest.mock("@/lib/api/vendor-bills", () => ({
  ...jest.requireActual("@/lib/api/vendor-bills"),
  useVendorBills: () => ({
    data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1, needsMappingCount: 0 } },
    isLoading: false,
    isError: false,
  }),
  useCreateVendorBill: () => ({ mutate: mockCreateBill, isPending: false }),
  useBulkDeleteVendorBills: () => ({ mutateAsync: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({
  ...jest.requireActual("@/lib/api/inventory"),
  useSuppliers: () => ({ data: [{ id: "s1", name: "Acme Supply" }] }),
  usePurchaseOrders: () => ({ data: { data: [] } }),
  usePurchaseOrder: () => ({ data: undefined }),
}));

async function openDialog(
  page = (
    <CostPage>
      <ExpensesPage />
    </CostPage>
  ),
) {
  renderWithProviders(page);
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  const [supplier] = within(dialog).getAllByRole("combobox");
  fireEvent.change(supplier, { target: { value: "s1" } });
  const [, due] = Array.from(dialog.querySelectorAll('input[type="date"]'));
  fireEvent.change(due, { target: { value: "2026-12-30" } });
  return dialog;
}

async function pick(dialog: HTMLElement, name: string) {
  const product = within(dialog).getByPlaceholderText(/Search product/);
  fireEvent.focus(product);
  fireEvent.mouseDown(await screen.findByRole("option", { name: new RegExp(name) }));
}

async function openAndPick(name: string) {
  const dialog = await openDialog();
  await pick(dialog, name);
  return dialog;
}

beforeEach(() => mockGet.mockResolvedValue({ data: {} }));

it("a product's cost and the totals are hidden until the eye", async () => {
  const dialog = await openAndPick("Acme Cola"); // 5 x 8.25 a case
  expect(dialog.innerHTML).not.toMatch(/41\.25|8\.25/);
  fireEvent.click(within(dialog).getByRole("button", { name: "Show cost" }));
  expect(within(dialog).getByLabelText("Case Cost ($)")).toHaveValue(41.25);
  expect(dialog.innerHTML).toContain("$41.25");
});

it("a cost the person types stays in front of them", async () => {
  const dialog = await openAndPick("Acme Crate"); // no cost known
  const field = within(dialog).getByLabelText("Case Cost ($)");
  fireEvent.change(field, { target: { value: "15" } });
  expect(within(dialog).getByLabelText("Case Cost ($)")).toHaveValue(15);
});

it("staff with Invoices & payments and without Pricing: the filled-in cost and the totals show, as before", async () => {
  // The real provider, not the stand-in page
  const dialog = await openDialog(
    <CostDisplayProvider>
      <ExpensesPage />
    </CostDisplayProvider>,
  );
  await pick(dialog, "Acme Cola");
  expect(within(dialog).getByLabelText("Case Cost ($)")).toHaveValue(41.25);
  expect(dialog.innerHTML).toContain("$41.25");
});
