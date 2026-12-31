import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import BatchImportPage from "./page";

/** W-3786: the batch list's totals and the review window's prices follow the page's one eye. */
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: jest.fn() }),
}));
const line = (extractedName: string, unitCost: number, confidence: string) => ({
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
jest.mock("@/components/ProductCreateModal", () => ({ ProductCreateModal: () => null }));

const COSTS = ["$73.58", "$17.38", "$19.41"];
const seen = () => COSTS.filter((c) => document.body.innerHTML.includes(c));
const eyes = () => screen.queryAllByRole("button", { name: /^(show|hide) cost$/i });

it.each([
  ["hidden", {}, [], 2],
  ["shown", { start: "shown" as const }, COSTS, 2],
  ["no right to see costs", { mayShow: false }, [], 0],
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
