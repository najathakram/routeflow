import { useRouter } from "next/navigation";
import { useToast } from "@routeflow/ui/web";
import { PREF } from "@routeflow/types";
import { useSavePreferences } from "@/lib/api/users";
import { fmtCalendarDay } from "@/lib/formatting";
import type { SavedBill } from "@/lib/api/vendor-bills";

type Items = ReadonlyArray<{ productId?: string }>;
type Saved = Partial<SavedBill> | undefined;

/** Saved by itself although an earlier bill has the same lines (W-3053). */
const sameLines = (dup: NonNullable<SavedBill["sameLinesAs"]>) =>
  `${dup.billNumber}${dup.billDate ? ` of ${fmtCalendarDay(dup.billDate)}` : ""} has the same lines. If it is the same paper, delete this one.`;

/** W-3048: the stock sentence only when receiving this bill would move stock. */
const billSavedToast = (
  purchaseOrderId: string,
  items: Items,
  bill: Saved,
  go: (href: string) => void,
) => ({
  title: purchaseOrderId
    ? "Bill saved. Its purchase order moves the stock, not this bill."
    : items.some((i) => !!i.productId) &&
        bill &&
        !bill.receivedDate &&
        bill.status !== "RECEIVED" &&
        bill.status !== "VOID"
      ? "Bill saved. Stock goes up when you mark it received."
      : "Bill saved.",
  description: bill?.sameLinesAs && sameLines(bill.sameLinesAs),
  variant: "success" as const,
  action: bill?.id
    ? { label: "View bill", onClick: () => go(`/vendor-bills/${bill.id}`) }
    : undefined,
});

/** After a create: the supplier is remembered for the next bill, and the save is said. */
export function useBillSaved() {
  const { toast } = useToast();
  const router = useRouter();
  const savePrefs = useSavePreferences();
  return (supplierId: string, purchaseOrderId: string, items: Items, bill: Saved) => {
    savePrefs.mutate({ [PREF.billLastSupplierId]: supplierId });
    toast(billSavedToast(purchaseOrderId, items, bill, router.push));
  };
}
