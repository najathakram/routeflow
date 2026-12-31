import type { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { pickList, type PickLine } from "./delivered-line-correction";
import { entryTouchesLine, type DeliveredLockLine } from "./delivered-line-lock";

type Held = PickLine & DeliveredLockLine & { id: string; notes: string | null };
type RevertOpts = { lockRows: true; requireAck?: boolean; preflightOnly?: boolean };

/**
 * W-3887: a sent invoice goes back to a draft only when the order's goods or amounts moved. `before` stands where the
 * revert always ran: a save that asks for no such change only locks the invoices and refuses a paid one there. `settle`
 * reads the lines and the total as written: moved after all is the revert as ever, else the invoices take the line notes.
 */
export function sentInvoiceStays(
  dto: UpdateOrderItemsDto,
  held: Held[],
  requireAck: boolean,
  revert: (opts: RevertOpts) => Promise<unknown>,
) {
  const asToday = { lockRows: true, requireAck } as const;
  const asksMore =
    dto.replaceAll || (dto.appliedCreditNotes ?? dto.invoiceUpdate ?? dto.inlineReturn);
  const asksNothing =
    !asksMore &&
    (dto.items ?? []).every((e) => {
      const line = held.find((l) => l.id === e.id);
      return !!line && !entryTouchesLine(e, line);
    });
  let waits = false;
  return {
    before: () => {
      waits = asksNothing;
      return revert(waits ? { lockRows: true, preflightOnly: true } : asToday);
    },
    settle: async (tx: any, orderId: string, stored: Held[], totalMoved: boolean) => {
      if (!waits) return;
      const moved = totalMoved || pickList(held) !== pickList(stored);
      if (moved || stored.some((l) => !held.some((h) => h.id === l.id)))
        return void (await revert(asToday)); // a list that re-creates its lines leaves the invoice without them
      const noted = stored.filter((l) => l.notes !== held.find((h) => h.id === l.id)?.notes);
      if (!noted.length) return;
      const open = { deliveryBatchId: null, status: { not: "VOID" } }; // `before` refused a paid one
      for (const { id, notes } of noted)
        await tx.invoiceItem.updateMany({
          where: { orderItemId: id, invoice: open },
          data: { notes },
        });
      await tx.invoice.updateMany({ where: { orderId, ...open }, data: { pdfUrl: null } }); // the next print shows it
    },
  };
}
