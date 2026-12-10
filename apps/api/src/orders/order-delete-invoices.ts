import type { CommissionEngineService } from "../sales-agents/commission-engine.service";
import type { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import type { InvoicesService } from "../invoices/invoices.service";
import { assertNoUnspentSourcedCredits } from "../credit-notes/sourced-credit-guard";
import { deleteOrderInvoice } from "./order-invoice-delete";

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
 * the per-invoice teardown loop). Statement order and lock order are unchanged; it opens no transaction and takes no
 * lock of its own — it runs inside the caller's `tenantTransaction`, after the Order lock and the stock unwind.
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
  // `lockRows` only HERE: the releases above already hold the InvoicePayment/CreditNote rows,
  // so taking Invoice now puts it LAST — the order voidInvoice uses. Taking it on the
  // pre-release call would make Invoice first and re-open the 40P01 cycle.
  await assertNoUnspentSourcedCredits(
    tx,
    invoices.map((inv) => inv.id),
    { afterRelease: true, lockRows: true },
  );
  // Delete all invoices associated with this order
  for (const inv of invoices) {
    // B65 (REG-B65): reverse this invoice's regulated-ledger entries
    // before deleting it — the two sibling teardown paths
    // (InvoicesService.voidInvoiceInTx, InvoicesService.deleteInvoice)
    // already do this; this loop hard-deletes invoices directly and was
    // the one path that skipped it. Zeroed in full (mirrors deleteInvoice, SA-839 INVOICE_ZEROED).
    await deps.ledger.settleRegulatedLedger(tx, { kind: "INVOICE_ZEROED", invoiceId: inv.id });
    await tx.invoicePayment.deleteMany({ where: { invoiceId: inv.id } });
    await tx.invoiceItem.deleteMany({ where: { invoiceId: inv.id } });
    // Sales agents & commissions: this loop hard-deletes invoices WITHOUT
    // going through InvoicesService.deleteInvoice — without this call an
    // order-cascade delete would strand or silently destroy accruals.
    // Throws when claimedAmount > 0 (same guard deleteInvoice enforces).
    await deps.commissionEngine.removeInvoiceCommission(inv.id, tx);
    await deleteOrderInvoice(tx, inv.id, deps.getTenantId());
  }
}
