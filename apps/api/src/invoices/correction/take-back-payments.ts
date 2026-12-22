import { ConflictException } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { returnedPiecesByProduct } from "../../returns/returns-pieces.util";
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

/** The void sale's own refusal code (its web copy opens the order); the message names the reason. */
const refuse = (message: string) =>
  new ConflictException({ code: API_ERROR_CODES.INVOICE_VOID_SALE_NOT_A_SALE, message });

/** Refuses what the take-back cannot turn into credit (nothing written yet), then moves each payment. Returns the credit made. */
export async function takeBackPaymentsInTx(
  tx: any,
  ctx: { user: RecorderUser; tenantId: string | null; timeZone: string | null },
  invoiceId: string,
  cameBackProductIds: string[],
): Promise<number> {
  const inv = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: {
      orderId: true,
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
      "A credit memo on this sale was already used, so its money cannot also come back as credit. Open the credit memo to undo its use first.",
    );
  const returned = await returnedPiecesByProduct(tx, inv.orderId);
  if (cameBackProductIds.some((p) => returned[p] != null))
    throw refuse(
      "Some of these goods are already on a return, so they cannot come back to the shelf again. Open the return to finish it first.",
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
