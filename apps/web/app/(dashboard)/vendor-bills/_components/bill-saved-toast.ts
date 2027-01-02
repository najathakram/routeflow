import * as React from "react";
import { useRouter } from "next/navigation";
import { useToast } from "@routeflow/ui/web";
import { PREF } from "@routeflow/types";
import { useCostDisplay } from "@/components/cost/CostDisplay";
import { useSavePreferences } from "@/lib/api/users";
import type { VendorBill } from "@/lib/api/vendor-bills";
import { fmt, fmtCalendarDay } from "@/lib/formatting";
import { RAISED_PO_NOTE } from "@/lib/raise-po";

type Items = ReadonlyArray<{ productId?: string }>;
type Saved = Partial<VendorBill> | undefined;

/** W-3048: the stock sentence only when receiving this bill would move stock. */
const billSavedToast = (
  purchaseOrderId: string,
  items: Items,
  bill: Saved,
  go: (href: string) => void,
) => ({
  title:
    !purchaseOrderId && bill?.purchaseOrder?.status === "DRAFT"
      ? `Bill saved. ${RAISED_PO_NOTE}`
      : purchaseOrderId || bill?.purchaseOrderId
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
});

/** After a create: the supplier is remembered for the next bill, and the save is said. */
export function useBillSaved(windowOpen: boolean) {
  const { toast, dismiss } = useToast();
  const router = useRouter();
  const savePrefs = useSavePreferences();
  const { shown } = useCostDisplay();
  // On a phone the note would lie over the next bill's Create, where nothing can close it.
  React.useEffect(() => void (windowOpen && dismiss("bill-like")), [windowOpen, dismiss]);
  return (supplierId: string, poId: string, items: Items, bill: Saved, blocker: string | null) => {
    savePrefs.mutate({ [PREF.billLastSupplierId]: supplierId });
    // W-3053: stays until closed, because only a person can tell the same paper from a new delivery.
    const like = bill?.looksLike;
    const same = like?.costsDiffer ? "quantities" : "quantities, prices and total";
    const now = like?.costsDiffer || Number(bill?.totalOwed) === like?.totalOwed ? "" : " now";
    const day = like?.billDate && fmtCalendarDay(like.billDate);
    const facts = [day, like && shown && fmt(like.totalOwed) + now].filter(Boolean).join(", ");
    const raised = !poId && bill?.purchaseOrderId;
    const order = raised ? ` and cancel its purchase order ${bill.purchaseOrder?.poNumber}` : "";
    const saved = billSavedToast(poId, items, bill, router.push);
    toast({
      ...saved,
      title: saved.title + (blocker && !raised ? ` No purchase order raised (${blocker})` : ""),
      ...(like && {
        description: `${bill.billNumber} has the same ${same} as the paper scanned for ${like.billNumber}${facts && ` (${facts})`}. If it is the same paper, void ${bill.billNumber}${order}. If it is a new delivery, leave it.`,
        id: "bill-like",
        variant: "warning",
        duration: Infinity,
        secondaryAction: {
          label: `View ${like.billNumber}`,
          onClick: () => router.push(`/vendor-bills/${like.id}`),
        },
      }),
    });
  };
}
