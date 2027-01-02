import type { JwtPayload } from "../auth/jwt-payload.interface";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { lockRowsNoWait } from "../common/db-locks";
import { isOutOfStepRefusal } from "../invoices/invoice-order-match";
import type { PrismaService } from "../prisma/prisma.service";
import { entryTouchesLine, type DeliveredLockLine } from "./delivered-line-lock";
import type { UpdateOrderItemsDto } from "./dto/update-order-items.dto";
import { isMoneyRefusal } from "./edit-overpay-judge";
import { assertRevisionCurrent } from "./locked-edit-guards";
import { readEditedOrder } from "./order-edit-cancelled";
import { heldLinesOf } from "./order-edit-restrictions";
import { appendStoredRevisionInTx } from "./order-revisions";
import { lockEditedOrder } from "./replace-after-delivery";

/** The edit as sent when it asks for notes and nothing else, else null. Taken before the save, which rewrites its entries. */
export const notesOnly = (dto: UpdateOrderItemsDto) => {
  const items = (dto.items ?? []).map((i) => ({ ...i }));
  const money = dto.shippingFee ?? dto.discountAmount ?? dto.appliedCreditNotes;
  const other = money ?? dto.invoiceUpdate ?? dto.inlineReturn;
  const none = items.length === 0 && dto.orderNotes === undefined;
  return other == null && !dto.replaceAll && !none && items.every(isNote)
    ? { ...dto, items }
    : null;
};
const isNote = (i: UpdateOrderItemsDto["items"][number]) =>
  !!i.id && i.notes !== undefined && (i.name ?? i.overrideReason) === undefined;

/** W-3683: notes and nothing else, not even a count or a price sent back as it was. */
export const notesAlone = (dto: UpdateOrderItemsDto): boolean =>
  !!notesOnly(dto)?.items.every((i) =>
    Object.entries(i).every(
      ([k, v]) => v === undefined || ["id", "notes"].includes(k) || v === "UPDATE",
    ),
  );

/**
 * W-3887: the save changes no line as it is held, only notes. From the order page (`keepSent`), confirmed or not, it never
 * turns a sent invoice back into a draft: the edit stops at that question and `saveNotesAlone` takes over. Read it before
 * the save rewrites its entries.
 */
export const changesOnlyNotes = (dto: UpdateOrderItemsDto, held: DeliveredLockLine[]): boolean =>
  !!notesOnly(dto)?.items.every((i) => {
    const line = held.find((l) => l.id === i.id);
    return !!line && !entryTouchesLine(i, line);
  });

export interface NotesEdit {
  orderId: string;
  sent: NonNullable<ReturnType<typeof notesOnly>>;
  user: JwtPayload;
  refusal: any;
  /** W-3683: ONLY `askEditTotal`: called with the written order in the transaction, throws the answer. */
  stop?: (tx: any) => Promise<never>;
}

/**
 * W-2783: money on the order's invoices refused a save that only writes notes, or (W-3683) invoices that can't follow
 * the order, as when two bill one line. All of it was rolled back, so the notes are saved on their own: no bill, stock
 * or balance is read or moved. Any other refusal, or any changed line, stands. W-3887: so it is when the edit would turn a
 * sent invoice back into a draft. That invoice stays sent and takes its line's note, unless two invoices bill the line.
 */
export async function saveNotesAlone(
  prisma: PrismaService,
  { orderId, sent, user, refusal, stop }: NotesEdit,
) {
  const { code, choices } = refusal?.response ?? {};
  const paid = code === API_ERROR_CODES.ORDER_EDIT_INVOICE_HAS_PAYMENTS;
  const sentStays = code === API_ERROR_CODES.ORDER_EDIT_REVERTS_SENT_INVOICE;
  const notesCan = sentStays || paid || isMoneyRefusal(refusal) || isOutOfStepRefusal(refusal);
  if (choices || !notesCan) throw refusal; // W-3353: with `choices` the person is asked again
  const tenantId = prisma.getTenantId();
  await prisma.tenantTransaction(async (tx) => {
    await lockEditedOrder(tx, orderId, tenantId);
    await assertRevisionCurrent(tx, orderId, sent.expectedRevisionNumber);
    const held = await tx.orderItem.findMany(heldLinesOf(orderId));
    for (const e of sent.items) {
      const line = held.find((l: { id: string }) => l.id === e.id);
      if (!line || entryTouchesLine(e, line)) throw refusal;
      await tx.orderItem.update({ where: { id: e.id }, data: { notes: e.notes } });
      if (!sentStays) continue;
      const billed = { orderItemId: e.id, invoice: { status: { not: "VOID" } } };
      const [on, ...more] = await tx.invoiceItem.findMany({
        where: billed,
        select: { invoiceId: true },
        distinct: ["invoiceId"],
      });
      if (!on || more.length) continue;
      await lockRowsNoWait(tx, "Invoice", [on.invoiceId], "INVOICE_BUSY");
      await tx.invoiceItem.updateMany({ where: billed, data: { notes: e.notes } });
      await tx.invoice.update({ where: { id: on.invoiceId }, data: { pdfUrl: null } });
    }
    if (sent.orderNotes !== undefined) {
      const { notes } = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
      await tx.order.update({
        where: { id: orderId },
        data: { notes: `${notes ?? ""}\n${sent.orderNotes}` },
      });
    }
    await stop?.(tx);
    await appendStoredRevisionInTx(tx, tenantId, orderId, "EDIT", user, sent.orderNotes);
  });
  return readEditedOrder(prisma, orderId);
}
