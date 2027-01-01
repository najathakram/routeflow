/** @jest-environment jsdom */
// W-3478: a posted row says which tax was read but not added; the amount hides with the page's costs.
import "@testing-library/jest-dom";
import { screen } from "@testing-library/react";
import { renderWithProviders as render } from "@/test-utils/render";
import { CostPage } from "@/test-utils/cost-page";
import BatchImportPage from "./page";

const mockItem = {
  ...{ id: "i1", status: "POSTED", supplierName: "Acme Foods", invoiceNumber: "A-1" },
  ...{ total: "104.00", unreviewedLines: 0, supplierUnresolved: false },
  errorMessage: "Tax 8.00 was read but not added",
};
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/components/BatchItemReviewModal", () => ({ BatchItemReviewModal: () => null }));
jest.mock("@/lib/api/batch-import", () => ({
  useBatches: () => ({ data: [{ id: "b1", status: "READY" }] }),
  useBatch: () => ({ data: { batch: { id: "b1" }, items: [mockItem] } }),
  useCreateBatch: () => ({}),
  useScanFile: () => ({}),
  useResolveItem: () => ({ mutate: jest.fn(), isPending: false }),
  usePostBatch: () => ({ isPending: false }),
}));

it.each([
  ["shown", { start: "shown" as const }, /· Tax 8\.00 was read but not added/],
  ["hidden", {}, /· Tax was read but not added/],
])("costs %s", (_name, page, text) => {
  render(
    <CostPage {...page}>
      <BatchImportPage />
    </CostPage>,
  );
  expect(screen.getByText(text)).toBeInTheDocument();
});
