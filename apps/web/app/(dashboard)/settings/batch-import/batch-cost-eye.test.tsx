import * as React from "react";
import { fireEvent, screen, within } from "@testing-library/react";
import { renderWithProviders as render } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import BatchImportPage from "./page";

/** W-3786: the batch list's totals and the review window's prices follow the page's one eye. */
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
const line = (extractedName: string, unitCost: number | null, confidence: string) => ({
  ...{ extractedName, qty: 2, unitCost, confidence },
  ...{ matchedProductId: "p1", matchedProductName: "Acme Cola" },
});
const mockItem = {
  ...{ id: "i1", status: "NEEDS_REVIEW", supplierName: "Acme Foods", invoiceNumber: "A-1" },
  ...{ total: "73.58", unreviewedLines: 1, supplierUnresolved: false, supplierMatchId: "s1" },
  extractedPayload: { items: [line("Cola", 17.38, "high"), line("Lime", 19.41, "low")] },
};
jest.mock("@/lib/api/batch-import", () => ({
  useBatches: () => ({ data: [{ id: "b1", status: "READY" }] }),
  useBatch: () => ({ data: { batch: { id: "b1" }, items: [mockItem] } }),
  useCreateBatch: () => ({}),
  useScanFile: () => ({}),
  useResolveItem: () => ({ mutate: jest.fn(), isPending: false }),
  useUpdateBatchItem: () => ({ mutate: jest.fn(), isPending: false }),
  usePostBatch: () => ({ isPending: false }),
}));
jest.mock("@/lib/api/inventory", () => ({ useSuppliers: () => ({ data: [] }) }));
jest.mock("@/components/SupplierSelect", () => ({ SupplierSelect: () => null }));
jest.mock("@/components/SearchableProductPicker", () => ({ SearchableProductPicker: () => null }));
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutateAsync: jest.fn(), isPending: false }),
  uploadProductImages: jest.fn(),
}));
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(async () => ({ data: {} })) } }));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
  useRegulatedTemplates: () => ({ data: [] }),
}));
jest.mock("@/components/CategoryCombobox", () => ({ CategoryCombobox: () => null }));
jest.mock("@/components/SubcategoryCombobox", () => ({ SubcategoryCombobox: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const COSTS = ["$73.58", "$17.38", "$19.41"];
const seen = () => COSTS.filter((c) => document.body.innerHTML.includes(c));
const eyes = () => screen.queryAllByRole("button", { name: /^(show|hide) cost$/i });

it.each([
  ["hidden", {}, [], 2],
  ["shown", { start: "shown" as const }, COSTS, 2],
  ["no eye on the page", { mayShow: false }, [], 0],
])("list and review window, %s", (_, page, expected, eyeCount) => {
  render(
    <CostPage {...page}>
      <BatchImportPage />
    </CostPage>,
  );
  fireEvent.click(screen.getByRole("button", { name: /Review$/ }));
  expect(seen()).toEqual(expected);
  // The window covers the page, so it has the eye too; both press the same one
  expect(eyes()).toHaveLength(eyeCount);
  if (!eyeCount || expected.length) return;
  fireEvent.click(eyes()[1]!);
  expect(seen()).toEqual(COSTS);
  expect(screen.getByText("1 need review")).toBeInTheDocument();
});

const review = (items: ReturnType<typeof line>[]) => {
  mockItem.extractedPayload = { items };
  render(
    <CostPage>
      <BatchImportPage />
    </CostPage>,
  );
  fireEvent.click(screen.getByRole("button", { name: /Review$/ }));
};

it("review window: a price the scan did not read is not covered", () => {
  review([line("Cola", null, "high"), line("Lime", 0, "low")]);
  expect(screen.getByText("Acme Cola").parentElement).toHaveTextContent(/2 × —$/);
  expect(screen.getByTestId("review-line-1")).toHaveTextContent("2 × $0.00");
  expect(within(screen.getByTestId("review-line-1")).queryByText("Cost hidden")).toBeNull();
});

it("review window, Add as new product: the cost it carries is hidden until the eye", () => {
  review([line("Cola", 17.38, "low")]);
  fireEvent.click(screen.getByTitle("Add as new product"));
  const form = screen.getByRole("dialog");
  fireEvent.change(within(form).getByDisplayValue(/average/i), { target: { value: "STANDARD" } });
  expect(form.innerHTML).not.toContain("17.38");
  expect(within(form).getByText(/Suggested from the invoice/)).toBeInTheDocument();
  fireEvent.click(within(form).getByRole("button", { name: /^Standard cost: hidden/ }));
  expect(form.innerHTML).toContain("$17.38");
});
