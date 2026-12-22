import { EditedTotals } from "@/components/ProductTotals";
import { useOrder } from "@/lib/api/orders";
import { casesPiecesOf } from "../edit-cases-pieces";
import type { EditItemState } from "./order-line-edit";

/** W-2719: "Total by product" while an order's lines are being edited. */
export function OrderEditTotals({ orderId, items }: { orderId: string; items: EditItemState[] }) {
  const stored = useOrder(orderId).data?.lineItems ?? [];
  const lines = items
    .filter((it) => !it.cancelled)
    .map((it) => {
      const row = stored.find((r) => r.id === it.id);
      // a locked line can't be changed here, and its form count is not to be trusted: read the row
      if ((it.countLocked || it.packLocked) && row) return row;
      const figures = { id: it.id, productId: it.productId, qty: it.qty };
      // a unit line holds the count of its unit, not pieces
      if (it.unitLabel) {
        const same = it.unitLabel === it.originalUnitLabel;
        const factor = Number((same ? it.heldUnitsPerBox : it.unitsPerBox) ?? 1) || 1;
        const qty = it.qty * factor;
        return { ...figures, unitLabel: it.unitLabel, boxes: it.qty, qty, unitsPerBox: factor };
      }
      const upb = Number(it.unitsPerBox ?? 0);
      if (!(upb > 1)) return figures;
      // as the row itself reads it: with no split, the qty of a boxed line is whole boxes
      const { boxes, pieces } = casesPiecesOf(it);
      return { ...figures, qty: boxes * upb + pieces, boxes, pieces };
    });
  return <EditedTotals place="orders" lines={lines} stored={stored} />;
}
