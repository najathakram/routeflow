import { useRouter } from "next/navigation";
import { useToast } from "@routeflow/ui/web";
import { PREF } from "@routeflow/types";
import { useSavePreferences } from "@/lib/api/users";
import type { VendorBill } from "@/lib/api/vendor-bills";
import { fmtCalendarDay } from "@/lib/formatting";

type Items = ReadonlyArray<{ productId?: string }>;
type Saved = Partial<VendorBill> | undefined;

/** W-3053: stays until closed, because only a person can tell the same paper from a new delivery. */
const looksLikeNote = (bill: Saved, go: (href: string) => void) => {
  if (!bill?.looksLike) return {};
  const { id, billNumber, billDate } = bill.looksLike;
  const day = billDate ? ` of ${fmtCalendarDay(billDate)}` : "";
  return {
    description: `${bill.billNumber} looks like ${billNumber}${day}. If it is the same paper, delete ${bill.billNumber}. If it is a new delivery, leave it.`,
    variant: "warning" as const,
    duration: Infinity,
    secondaryAction: { label: `View ${billNumber}`, onClick: () => go(`/vendor-bills/${id}`) },
  };
};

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
  variant: "success" as const,
  action: bill?.id
    ? { label: "View bill", onClick: () => go(`/vendor-bills/${bill.id}`) }
    : undefined,
  ...looksLikeNote(bill, go),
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
