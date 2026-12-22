import { ConflictException } from "@nestjs/common";
import { ReturnStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { DEAD_RETURN_STATUSES } from "../../returns/return-statuses";
import {
  isCountedByRunOrTill,
  moveInvoiceExcessToCreditInTx,
  outsideRows,
} from "../excess-to-credit";
import { sourcedLiveNotesWhere } from "../invoice-void-tx";
import type { RecorderUser } from "../payment-row-writer";

/**
 * W-2588 M3 (decision 2026-12-22): the take-back void's money step. Inside the void's own Serializable transaction, under
 * the cancel's Order > Invoice locks, before the cancel runs: each confirmed outside payment on the invoice goes to 0.00
 * and becomes a customer credit naming it, through the order cut's existing door (`wholePayment`). Own credit applied to
 * the invoice is NOT touched here: the void's wallet release hands it back, as today. Takes no lock, opens no transaction.
 */

const refuse = (message: string) =>
  new ConflictException({ code: API_ERROR_CODES.INVOICE_VOID_SALE_TAKE_BACK_REFUSED, message });

/** Goods REALLY back: a return still only requested (pending, approved, in transit) gives way and never blocks. */
const BACK_ON_A_RETURN = [ReturnStatus.RECEIVED, ReturnStatus.REFUNDED, ReturnStatus.PROCESSED];

/**
 * A credit memo made with products is an INLINE return whose note names no invoice: found through its items. Voiding the
 * sale under it would count the stock and the credit twice, so BOTH void paths (with or without the take-back) refuse it.
 */
export async function assertNoReturnCreditMemoInTx(tx: any, orderId: string): Promise<void> {
  if (
    await tx.return.findFirst({
      where: {
        kind: "INLINE",
        creditNoteId: { not: null },
        status: { notIn: DEAD_RETURN_STATUSES },
        items: { some: { sourceOrderId: orderId } },
      },
      select: { id: true },
    })
  )
    throw refuse(
      "This sale already has a credit memo for returned items. Open that credit memo and choose Undo, then void the sale.",
    );
}

/**
 * Goods the sale says "came back" that a return already brought back would be shelved twice: refused on BOTH void paths.
 */
export async function assertNotAlreadyReturnedInTx(
  tx: any,
  orderId: string,
  productIds: string[],
): Promise<void> {
  const back: Array<{ qty: unknown; product: { name: string } }> = productIds.length
    ? await tx.returnItem.findMany({
        where: {
          productId: { in: productIds },
          OR: [
            {
              return: { orderId: orderId, kind: "STANDARD", status: { in: BACK_ON_A_RETURN } },
            },
            {
              sourceOrderId: orderId,
              return: { kind: "INLINE", status: { in: BACK_ON_A_RETURN } },
            },
          ],
        },
        select: { qty: true, product: { select: { name: true } } },
      })
    : [];
  if (back.length > 0) {
    const name = back[0].product.name;
    const qty = back.filter((b) => b.product.name === name).reduce((n, b) => n + Number(b.qty), 0);
    throw refuse(
      `${qty} of ${name} already came back on a return. Cancel or undo that return first, then void the sale.`,
    );
  }
}

/** Refuses what the take-back cannot turn into credit (nothing written yet), then moves each payment. Returns the credit made. */
export async function takeBackPaymentsInTx(
  tx: any,
  ctx: { user: RecorderUser; tenantId: string | null; timeZone: string | null },
  invoiceId: string,
): Promise<number> {
  const inv = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      customer: { select: { isWalkIn: true } },
      order: { select: { id: true, routeRunId: true, counterSale: true } },
    },
  });
  if (
    await tx.creditNote.findFirst({
      where: { ...sourcedLiveNotesWhere(invoiceId), amountUsed: { gt: 0 } },
    })
  )
    throw refuse(
      "A credit memo on this sale was already used. Remove the credit from the invoice it was used on, then void the sale.",
    );
  const rows = (await outsideRows(tx, invoiceId)).filter((r) => roundMoney(Number(r.amount)) > 0);
  if (rows.length === 0) return 0;
  if (inv.customer?.isWalkIn === true)
    throw refuse("Walk-in customers cannot hold credit. Record a refund instead.");
  if (rows.some((r) => isCountedByRunOrTill(inv.order, r)))
    throw refuse(
      "This sale was paid in cash or by check on a delivery run or at the till. Record a return instead.",
    );
  if (rows.some((r) => r.status !== "PAID"))
    throw refuse("A payment on this sale has not cleared. Mark it cleared, then void the sale.");
  let credit = 0;
  for (const r of rows) {
    const excess = roundMoney(Number(r.amount));
    const moved = await moveInvoiceExcessToCreditInTx(
      tx,
      ctx,
      { invoiceId, rowId: r.id, excess, body: {} },
      { wholePayment: true },
    );
    credit = roundMoney(credit + moved.credit);
  }
  return credit;
}
