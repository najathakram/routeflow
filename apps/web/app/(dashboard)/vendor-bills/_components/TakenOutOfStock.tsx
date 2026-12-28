import { PackageCheck } from "lucide-react";
import type { VendorBill } from "@/lib/api/vendor-bills";

/** W-3320: a bill put back to draft has its goods out until it is received again. */
const NOTE =
  "This bill went back to draft, so its goods are not counted in stock. Stock goes up when you mark it received.";

export const TakenOutOfStockNote = () => (
  <div
    role="status"
    className="flex items-start gap-2.5 rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900"
  >
    <PackageCheck className="mt-0.5 h-4 w-4 shrink-0" />
    <p>{NOTE}</p>
  </div>
);

export const TakenOutOfStockMark = () => (
  <span
    title={NOTE}
    className="inline-flex items-center rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800"
  >
    receive again
  </span>
);

/** What the message after "Revert to draft" says about stock. */
export function revertedText(
  bill: Pick<VendorBill, "billNumber" | "purchaseOrderId"> & {
    items?: ReadonlyArray<{ productId?: string | null }>;
  },
) {
  if (bill.purchaseOrderId) return "Its purchase order moves the stock, not this bill.";
  if (bill.items?.some((i) => !!i.productId))
    return "Its goods are not counted in stock now. Stock goes up when you mark it received.";
  return `Bill ${bill.billNumber} is now a draft.`;
}
