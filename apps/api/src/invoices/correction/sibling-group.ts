import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { EMPTIES_INVOICE_MESSAGE, fill, lockedCopy } from "../../orders/delivered-line-copy";

/**
 * IF-1S PR 8 (decision 2026-12-01, "PR 8 — sibling group"): the ONE answer to "may a sale with more than one live
 * invoice be edited as one sale". Only a sibling GROUP may: every live invoice of the sale carries the same non-null
 * `invoiceGroupId` (a regulated split's standard + regulated pair, written together by one create) and none is a
 * delivery batch's invoice. A partial bill, a delivery batch or a remainder bill never shares a group with the invoice
 * it follows, so each stays the typed refusal (`INVOICE_SALE_HAS_SIBLINGS`).
 *
 * Like the rest of this folder it holds no transaction and no lock: the translator calls it on an unlocked read, the
 * order engine calls it again on the Order-locked read, and both must agree.
 */
export interface SaleInvoiceFacts {
  id: string;
  invoiceNumber: string | null;
  invoiceGroupId: string | null;
  status?: string | null;
  deliveryBatchId?: string | null;
  updatedAt?: Date | string | null;
}

/** One live invoice, or several that are exactly one group. Nothing else is a sale this edit may restate. */
export function isEditableSaleGroup(live: ReadonlyArray<SaleInvoiceFacts>): boolean {
  if (live.length <= 1) return true;
  const group = live[0].invoiceGroupId;
  return !!group && live.every((i) => i.invoiceGroupId === group && !i.deliveryBatchId);
}

/**
 * A sale of several invoices is closed to this edit once ANY live sibling is WRITTEN_OFF (plan-w1504, Lens, rule
 * confirmed): the edit would restate the written-off document, or the re-sync would attach a regulated line to it. The
 * whole sale is refused, never skipping that sibling; the copy is the order editor's mode 9, naming its number.
 */
export function assertNoWrittenOffSibling(live: ReadonlyArray<SaleInvoiceFacts>): void {
  if (live.length < 2) return;
  const off = live.find((i) => i.status === InvoiceStatus.WRITTEN_OFF);
  if (!off) return;
  throw new ConflictException({
    code: API_ERROR_CODES.INVOICE_ALREADY_WRITTEN_OFF,
    message: lockedCopy("WRITTEN_OFF", { invoiceNumber: off.invoiceNumber }),
    invoiceNumber: off.invoiceNumber,
  });
}

/** Every sibling of the edited invoice with the token the editor's read of it carried (its `updatedAt`). */
export function siblingTokens(
  live: ReadonlyArray<SaleInvoiceFacts>,
  editedInvoiceId: string,
): Array<{ invoiceId: string; expectedUpdatedAt: string }> {
  return live
    .filter((i) => i.id !== editedInvoiceId && i.updatedAt)
    .map((i) => ({ invoiceId: i.id, expectedUpdatedAt: new Date(i.updatedAt!).toISOString() }));
}

/**
 * Under the Order lock, inside the edit transaction: after the order lines are changed, every sibling must still bill a
 * line. A sibling left with none would be restated as an empty invoice; taking all of one sibling's lines off is the
 * void of that invoice (a separate step), exactly as for a single invoice (`ORDER_EDIT_EMPTIES_INVOICE`).
 */
export async function assertEachSiblingKeepsALine(
  tx: {
    orderItem: { findMany(args: object): Promise<Array<{ id: string }>> };
    invoiceItem: { count(args: object): Promise<number> };
  },
  orderId: string,
  live: ReadonlyArray<Pick<SaleInvoiceFacts, "id" | "invoiceNumber">>,
): Promise<void> {
  if (live.length < 2) return;
  const billing = await tx.orderItem.findMany({
    where: { orderId, status: { not: "CANCELLED" }, qty: { gt: 0 } },
    select: { id: true },
  });
  const lineIds = billing.map((l) => l.id);
  for (const inv of live) {
    // eslint-disable-next-line no-await-in-loop
    const kept = await tx.invoiceItem.count({
      where: { invoiceId: inv.id, orderItemId: { in: lineIds } },
    });
    if (kept > 0) continue;
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_EDIT_EMPTIES_INVOICE,
      message: fill(EMPTIES_INVOICE_MESSAGE, { invoiceNumber: inv.invoiceNumber ?? "" }),
      invoiceNumber: inv.invoiceNumber,
    });
  }
}
