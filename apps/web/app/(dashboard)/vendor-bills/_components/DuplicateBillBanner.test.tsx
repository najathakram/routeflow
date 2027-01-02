import { renderWithProviders, screen } from "@/test-utils/render";
import type { DuplicateVendorBillInfo } from "@/lib/api/vendor-bills";
import { DuplicateBillBanner } from "./DuplicateBillBanner";

const duplicate = {
  billId: "b0",
  billNumber: "BILL-0012",
  totalOwed: 30,
  billDate: "2026-12-03",
  receivedDate: null,
  matchedBy: "quantities",
} as unknown as DuplicateVendorBillInfo;

/** W-3053: found at the cost a last price replaced, so only the quantities are the same. */
it.each([
  [true, /^An invoice with the same quantities is already on draft bill BILL-0012/],
  [false, /^An invoice with the same quantities is already recorded as BILL-0012 on/],
])(
  "costs differ, draft %s: claims the quantities only, and Create anyway is there",
  (resumable, said) => {
    renderWithProviders(
      <DuplicateBillBanner
        duplicate={{ ...duplicate, resumable }}
        invoiceNumber="INV-7"
        onCreateAnyway={() => {}}
      />,
    );
    expect(screen.getByRole("alert").querySelector("p")).toHaveTextContent(said);
    expect(screen.getByRole("button", { name: "Create anyway" })).toBeEnabled();
  },
);
