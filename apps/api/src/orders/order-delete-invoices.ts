import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import type { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import type { InvoicesService } from "../invoices/invoices.service";
import { ConflictException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { assertNoUnspentSourcedCredits } from "../credit-notes/sourced-credit-guard";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { concurrentUpdateConflict, isLockUnavailableError } from "../common/db-locks";
import { formatMoney } from "../messaging/messaging.helpers";
import {
  assertDeleteKeepsOutsideMoney,
  externalMoneyBlockers,
  readInvoicesWithPaymentsInTx,
} from "./order-cancel-impact";
import { deleteOrderInvoice } from "./order-invoice-delete";
import { requestAuditActor } from "../audit/request-actor";
import { releasePaymentRowInTx } from "../invoices/payment-row-writer";
import { isReversedAdvance } from "../customers/advance-balance-write";

/** The ONE sentence for outside money on a deleted order; the pre-check and the in-lock refusal both throw it. */
export function deleteBlockedByPayments(
  blockers: Array<{ invoiceNumber: string; amount: number }>,
) {
  const detail = blockers
    .map((b) => `${formatMoney(b.amount)} on ${b.invoiceNumber || "an invoice"}`)
    .join(", ");
  return `This order has recorded payments (${detail}). Reverse or refund them first, then delete the order.`;
}

/**
 * W-1897: the delete's second lock (after the Order, `lockDeleteLines`). Locks AND lists EVERY invoice of the order,
 * VOID included, in one `FOR UPDATE NOWAIT` statement (a payment insert takes KEY SHARE on the Invoice, which only
 * `FOR UPDATE` excludes), so no payment of any method lands until commit. A miss is the retryable 409 INVOICE_BUSY.
 * Under that lock it re-reads the live invoices with their payments and applies the delete's own money rule, the same
 * answer the pre-check gives on the same rows. Returns every locked row; the teardown walks exactly that list.
 */
export async function lockInvoicesForOrderDelete(
  tx: any,
  order: { id: string; invoices: Array<{ id: string }> },
  tenantId: string | null,
): Promise<Array<{ id: string; status: string }>> {
  const orderId = order.id;
  let locked: Array<{ id: string; status: string }>;
  try {
    locked = tenantId
      ? await tx.$queryRaw`SELECT id, status FROM "Invoice" WHERE "orderId" = ${orderId} AND "tenantId" = ${tenantId} ORDER BY id FOR UPDATE NOWAIT`
      : await tx.$queryRaw`SELECT id, status FROM "Invoice" WHERE "orderId" = ${orderId} ORDER BY id FOR UPDATE NOWAIT`;
  } catch (err) {
    if (!isLockUnavailableError(err)) throw err;
    throw concurrentUpdateConflict("INVOICE_BUSY");
  }
  locked = locked ?? [];
  const live = locked.filter((r) => r.status !== InvoiceStatus.VOID);
  const known = new Set(order.invoices.map((i) => i.id));
  if (live.some((r) => !known.has(r.id)))
    throw new ConflictException({
      code: API_ERROR_CODES.ORDER_CHANGED_DURING_EDIT,
      message: "This order changed while it was being deleted. Refresh and try again.",
    });
  // W-2588: a take-back left a 0.00 row that open customer credit names (any invoice, VOID included); deleting the
  // row would make that credit unspendable, so the order stays (cancelled).
  if (locked.length > 0) {
    const rows: Array<{ id: string }> = await tx.invoicePayment.findMany({
      where: { invoiceId: { in: locked.map((r) => r.id) } },
      select: { id: true },
    });
    const credits: Array<{ reference: string | null }> = rows.length
      ? await tx.advancePayment.findMany({
          where: { sourcePaymentId: { in: rows.map((r) => r.id) } },
          select: { reference: true },
        })
      : [];
    if (credits.some((a) => !isReversedAdvance(a)))
      throw new ConflictException({
        code: API_ERROR_CODES.INVOICE_HAS_UNSPENT_CREDIT,
        message:
          "A payment on this order became customer credit, so the order can't be deleted. Keep it cancelled instead.",
      });
  }
  if (live.length === 0) return locked;
  const rows = await readInvoicesWithPaymentsInTx(
    tx,
    live.map((r) => r.id),
  );
  const off = rows.find((r) => r.status === InvoiceStatus.WRITTEN_OFF);
  if (off) {
    await assertDeleteKeepsOutsideMoney(tx, orderId, {
      writtenOff: { invoiceNumber: off.invoiceNumber ?? "" },
    });
  } else {
    const blockers = externalMoneyBlockers(rows);
    if (blockers.length > 0) throw new ConflictException(deleteBlockedByPayments(blockers));
  }
  return locked;
}

/** The collaborators the order-delete invoice teardown needs, bound by the caller (OrdersService passes its own). */
export interface OrderInvoiceTeardownDeps {
  /** The release still goes through InvoicesService, so the order harnesses keep their mocks. */
  invoicesService: Pick<InvoicesService, "releaseWalletPaymentsInTx">;
  ledger: Pick<RegulatedLedgerService, "settleRegulatedLedger">;
  commissionEngine: Pick<CommissionEngineService, "removeInvoiceCommission">;
  /** Read per invoice, exactly as the inline loop read `this.prisma.getTenantId()`. */
  getTenantId: () => string | null;
}

/**
 * W-1503 K0: moved VERBATIM out of `OrdersService.deleteOrder` (the wallet-release loop, the post-release re-assert and
 * the per-invoice teardown loop). It opens no transaction and takes no lock of its own: it runs inside the caller's
 * `tenantTransaction`, after the Order and Invoice locks and the stock unwind, and walks the invoices that
 * `lockInvoicesForOrderDelete` locked (W-1897), never a list read before the transaction.
 */
export async function teardownOrderInvoicesInTx(
  tx: any,
  invoices: Array<{ id: string }>,
  deps: OrderInvoiceTeardownDeps,
): Promise<void> {
  for (const inv of invoices) {
    await deps.invoicesService.releaseWalletPaymentsInTx(tx, inv.id);
  }
  // B214: re-assert on post-release state — the releases above revive
  // (un-spend/un-expire/un-VOID) notes sourced by these invoices; a throw here rolls the
  // releases back with the tx.
  // The Invoice rows are already held (`lockInvoicesForOrderDelete`, the delete's second lock), so this read takes none.
  await assertNoUnspentSourcedCredits(
    tx,
    invoices.map((inv) => inv.id),
    { afterRelease: true },
  );
  // Delete all invoices associated with this order
  for (const inv of invoices) {
    // B65 (REG-B65): reverse this invoice's regulated-ledger entries
    // before deleting it — the two sibling teardown paths
    // (InvoicesService.voidInvoiceInTx, InvoicesService.deleteInvoice)
    // already do this; this loop hard-deletes invoices directly and was
    // the one path that skipped it. Zeroed in full (mirrors deleteInvoice, SA-839 INVOICE_ZEROED).
    await deps.ledger.settleRegulatedLedger(tx, { kind: "INVOICE_ZEROED", invoiceId: inv.id });
    // W-1503 K3: the teardown stays; each row it erases leaves one `payment.released` row first
    const erased = await tx.invoicePayment.findMany({ where: { invoiceId: inv.id } });
    for (const p of erased)
      await releasePaymentRowInTx(tx, p.tenantId ?? deps.getTenantId(), requestAuditActor(), p);
    await tx.invoiceItem.deleteMany({ where: { invoiceId: inv.id } });
    // Sales agents & commissions: this loop hard-deletes invoices WITHOUT
    // going through InvoicesService.deleteInvoice — without this call an
    // order-cascade delete would strand or silently destroy accruals.
    // Throws when claimedAmount > 0 (same guard deleteInvoice enforces).
    await deps.commissionEngine.removeInvoiceCommission(inv.id, tx);
    await deleteOrderInvoice(tx, inv.id, deps.getTenantId());
  }
}
