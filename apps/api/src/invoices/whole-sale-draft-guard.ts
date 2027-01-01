import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { asLeft } from "../orders/kept-counts";
import { QTY_EPSILON } from "../orders/merge-idempotency";
import { deliveredBasisByLine } from "./delivered-basis-by-line";
import { aggregateInvoiceLines, isWholeSaleRestatement } from "./order-backsync-aggregate";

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
  editedLines: ReadonlyArray<{ data: Record<string, any> }>,
): Promise<void> {
  const [stored, invoices] = await Promise.all([
    tx.orderItem.findMany({ where: { orderId } }),
    tx.invoice.findMany({ where: { orderId, status: { not: "VOID" } }, select: { status: true } }),
  ]);
  const basis = await deliveredBasisByLine(tx, orderId);
  if (!basis.hasMutations) return;
  const lines = await asLeft(tx, { id: orderId }, stored, basis); // W-2900: judged as if the order had followed its invoice
  if (!isWholeSaleRestatement(lines, invoices)) return;
  // The edited lines resolve to order lines exactly as the back-sync resolves them (orderItemId, else product, else snapshot).
  const { byTarget } = aggregateInvoiceLines(lines, [{ items: editedLines.map((l) => l.data) }]);
  for (const li of lines as any[]) {
    const delivered = basis.byLineId.get(li.id); // a line with no evidence row of its own is not constrained
    if (li.status === "CANCELLED" || delivered === undefined) continue;
    if (
      (byTarget.get(`line:${li.id}`)?.qty ?? 0) <
      Math.min(Number(li.qty), delivered) - QTY_EPSILON
    ) {
      throw new ConflictException({
        code: API_ERROR_CODES.LINE_ALREADY_DELIVERED,
        message:
          "This line was already delivered, so the invoice cannot be cut below what was delivered. Use a return or a credit memo.",
      });
    }
  }
}
