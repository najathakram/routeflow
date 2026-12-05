import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { QTY_EPSILON } from "../orders/merge-idempotency";
import { deliveredBasisByLine } from "./delivered-basis-by-line";
import { isWholeSaleRestatement } from "./order-backsync-aggregate";

/**
 * B1659 (lens 10:30Z, R2): a whole-sale DRAFT is not cut below what was delivered. When the edited invoice is the sale's one
 * live invoice, billed whole (`isWholeSaleRestatement`), the back-sync follows the edit onto the order, which would shrink the
 * order below goods that already left and hide that they did. Refused here, inside the invoice transaction and before any
 * write, with the code the order edit already uses (409 LINE_ALREADY_DELIVERED); delivered goods go through a return or a
 * credit note. The back-sync runs after the invoice commit and cannot refuse, so this is the only place that can.
 * `editedLines` are the lines the edit writes (`data.orderItemId`, `data.qty`); a delivered line the edit drops bills 0.
 */
export async function assertWholeSaleDraftNotBelowDelivered(
  tx: any,
  orderId: string,
  editedLines: ReadonlyArray<{ data: { orderItemId?: string | null; qty?: unknown } }>,
): Promise<void> {
  const [lines, invoices] = await Promise.all([
    tx.orderItem.findMany({
      where: { orderId },
      select: { id: true, status: true, qty: true, invoicedQty: true },
    }),
    tx.invoice.findMany({ where: { orderId, status: { not: "VOID" } }, select: { status: true } }),
  ]);
  if (!isWholeSaleRestatement(lines, invoices)) return;
  const basis = await deliveredBasisByLine(tx, orderId);
  if (!basis.hasMutations) return;
  const billed = new Map<string, number>();
  for (const l of editedLines) {
    const id = l.data.orderItemId;
    if (id) billed.set(id, (billed.get(id) ?? 0) + Number(l.data.qty ?? 0));
  }
  for (const li of lines as any[]) {
    const delivered = basis.byLineId.get(li.id); // a line with no evidence row of its own is not constrained
    if (li.status === "CANCELLED" || delivered === undefined) continue;
    if ((billed.get(li.id) ?? 0) < Math.min(Number(li.qty), delivered) - QTY_EPSILON) {
      throw new ConflictException({
        code: API_ERROR_CODES.LINE_ALREADY_DELIVERED,
        message:
          "This line was already delivered, so the invoice cannot be cut below what was delivered. Use a return or a credit note.",
      });
    }
  }
}
