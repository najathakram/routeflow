import * as React from "react";
import { screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { StockCountReviewModal } from "./StockCountReviewModal";
import type { StockCountLocalRow } from "@/lib/api/stock-count";

/** W-3468: an amended count names the pieces booked off since the first one, also on a line that matches. */
const ROW: StockCountLocalRow = {
  productId: "p-1",
  name: "Cola",
  unit: "each",
  currentStock: 50,
  expectedQty: 100,
  countedQty: 100,
  mode: "REPLACE",
  countedById: "u-1",
  updatedAt: "2026-12-28T00:00:00Z",
};
const show = (row: StockCountLocalRow) =>
  renderWithProviders(
    <StockCountReviewModal
      isOpen
      rows={[row]}
      notes=""
      onChangeNotes={jest.fn()}
      onClose={jest.fn()}
      onConfirm={jest.fn()}
      isSubmitting={false}
      unsavedCount={0}
      syncError={false}
      onRetrySync={jest.fn()}
      onChangeQty={jest.fn()}
      onChangeUnitCost={jest.fn()}
      onRemoveRow={jest.fn()}
      uncountedCount={0}
    />,
  );

it("says how many were booked off since that count, and how to count them in again", () => {
  show({
    ...ROW,
    bookedOff: { DAMAGED: "50", THEFT: "2" },
  });
  expect(
    screen.getByText(
      "Cola: booked off since that count: 50 as damaged, 2 as theft or loss. They stay off. To count them in again, remove the line and add the product.",
    ),
  ).toBeInTheDocument();
});

it("says nothing when nothing was booked off", () => {
  show(ROW);
  expect(screen.queryByText(/booked off/)).toBeNull();
});
