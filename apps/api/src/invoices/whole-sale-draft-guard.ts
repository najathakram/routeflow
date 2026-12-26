import { ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { markBilledPackToday } from "../orders/live-pack-map";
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
  const [lines, invoices] = await Promise.all([
    tx.orderItem.findMany({ where: { orderId } }),
    tx.invoice.findMany({ where: { orderId, status: { not: "VOID" } }, select: { status: true } }),
  ]);
  if (!isWholeSaleRestatement(lines, invoices)) return;
  const basis = await deliveredBasisByLine(tx, orderId);
  if (!basis.hasMutations) return;
  // The edited lines resolve to order lines exactly as the back-sync resolves them (orderItemId, else product, else snapshot).
  const { byTarget } = aggregateInvoiceLines(lines, [{ items: editedLines.map((l) => l.data) }]);
  const live = (lines as any[]).filter((li) => li.status !== "CANCELLED");
  const delivered = (li: any) => basis.byLineId.get(li.id); // a line with no evidence row of its own is not constrained
  const billed = (li: any) => byTarget.get(`line:${li.id}`)?.qty ?? 0;
  const cut = live.filter(
    (li) => billed(li) < Math.min(Number(li.qty), delivered(li) ?? 0) - QTY_EPSILON,
  );
  if (!cut.length) return;
  // W-3008: units added after the pack changed have their own line, where they used to be counted on the delivered one. So a
  // line sold in another size than today's is judged with the undelivered units of its product.
  await markBilledPackToday(tx, cut);
  const covered = (productId: string) => {
    let [sold, out, kept] = [0, 0, 0];
    for (const li of live.filter((l) => l.productId === productId)) {
      sold += Number(li.qty);
      out += delivered(li) ?? 0;
      kept += Math.min(billed(li), delivered(li) ?? 0);
    }
    for (const t of byTarget.values())
      if (t.productId === productId && (!t.line || delivered(t.line) === undefined)) kept += t.qty;
    return kept >= Math.min(sold, out) - QTY_EPSILON;
  };
  if (cut.some((li) => li.ownPack == null || !covered(li.productId)))
    throw new ConflictException({
      code: API_ERROR_CODES.LINE_ALREADY_DELIVERED,
      message:
        "This line was already delivered, so the invoice cannot be cut below what was delivered. Use a return or a credit memo.",
    });
}
