import {
  keepsDiscount,
  LINE_DISCOUNT_INCLUDE,
  lessDiscount,
  takenDiscount,
} from "../orders/line-discounts";
import type { EditedLine } from "./invoice-edit-plan";
import { customerIsTaxExempt } from "../orders/order-totals";
import { recomputeLineCategoryTaxes } from "../orders/recompute-line-category-taxes";

/** What an invoice save tells the back-sync: a person typed the discount of an order's line. */
export interface LineDiscounts {
  typed: boolean;
  /** W-3453: a person typed the invoice's own discount, so the order's becomes what its invoices carry. */
  off?: boolean;
}

/** Whether a save types the invoice's own discount anew. */
export const offTyped = (dto: { discount?: unknown }, inv: { discount?: unknown }): boolean =>
  dto.discount != null && Number(dto.discount) !== Number(inv.discount);

/**
 * The lines of an order's invoice for a save that sends its discount without them, where a line gave way to it: so each
 * takes its own back, as on the edit page. Else undefined: the lines stay as they are.
 */
export async function gaveWayLines(
  db: any,
  inv: any,
  dto: { items?: unknown; discount?: unknown },
): Promise<any[] | undefined> {
  if (dto.items || !inv.orderId || !offTyped(dto, inv)) return;
  const rows: any[] = await db.invoiceItem.findMany({ where: { invoiceId: inv.id } });
  if (!rows.some((r) => Number(r.lineDiscount ?? 0) > Number(r.discount ?? 0))) return;
  return asSent(rows);
}

/** Stored lines as the edit page sends them: each with its discount in full. */
export const asSent = (rows: ReadonlyArray<any>): any[] =>
  rows.map((r) => ({
    ...{ id: r.id, productId: r.productId, description: r.description, notes: r.notes },
    ...(r.unitLabel
      ? { unitLabel: r.unitLabel, qty: Number(r.boxes ?? r.qty) }
      : { qty: Number(r.qty), ...(r.boxes != null && { boxes: r.boxes, pieces: r.pieces ?? 0 }) }),
    ...(r.promoFreeUnits && { promoFreeUnits: r.promoFreeUnits }),
    unitPrice: Number(r.unitPrice),
    discount: Number(r.lineDiscount ?? r.discount ?? 0),
    taxRate: Number(r.taxRate ?? 0),
  }));

/** A discount typed on the bill of a whole line is its order line's too. Says whether one was typed. */
export async function saveTyped(
  tx: any,
  customerId: string,
  lines: ReadonlyArray<EditedLine>,
): Promise<boolean> {
  let any = false;
  for (const { typed, data: bill } of lines) {
    if (!typed) continue;
    const where = { id: bill.orderItemId };
    const line = await tx.orderItem.findFirst({ where, include: LINE_DISCOUNT_INCLUDE });
    if (line?.lineDiscount == null || !keepsDiscount(line)) continue; // else only its amount follows, as before W-3647
    any = true;
    const data = lessDiscount(Number(line.subtotal) + takenDiscount(line), bill.lineDiscount);
    await tx.orderItem.update({ where, data });
    const exempt = await customerIsTaxExempt(tx, customerId);
    await recomputeLineCategoryTaxes(tx, [{ ...line, ...data }], undefined, exempt);
  }
  return any;
}
