import { InvoiceStatus } from "@prisma/client";
import { badDebtPreTaxGrowth, roundMoney } from "@routeflow/pricing";
import { confirmedBalance } from "./invoice-balance-classify";
import { appendWriteOffEvent, type WriteOffAppendDeps } from "./invoice-write-off";
import { writtenOffLocked, type WriteOffGrowAck, type WrittenOffDoor } from "./written-off-rule";

/** An outside payment (cash, check, ...): money that crossed the bank. Credit and advance rows are internal moves. */
/** The one read the grow gate and the grow write share: the invoice, its money and its payments. */
export const GROW_INVOICE_SELECT = {
  id: true,
  tenantId: true,
  invoiceNumber: true,
  status: true,
  total: true,
  taxAmount: true,
  feeForPaymentId: true,
  legacyDocumentId: true,
  payments: { select: { id: true, amount: true, status: true } },
} as const;

export function isExternalPaymentMethod(method: unknown): boolean {
  return method !== "CREDIT_NOTE" && method !== "ADVANCE";
}

type GrowInvoice = {
  id: string;
  tenantId: string | null;
  invoiceNumber: string | null;
  status: string;
  total: unknown;
  taxAmount: unknown;
  payments: ReadonlyArray<{ id: string; amount: unknown; status: string }>;
};

/**
 * Box 1 (a), the gate. Call under the invoice lock, BEFORE the payment flips. For a WRITTEN_OFF invoice and an outside
 * payment it returns `{ grow: true }` only when the request acknowledged the growth AND the ledger is sound (the events
 * sum to the confirmed balance); otherwise it throws the coded 409 (with the amount, so the confirm line can say it).
 * Returns `{ grow: false }` for any other status. Reads only.
 */
export async function gateWriteOffGrow(
  tx: any,
  inv: GrowInvoice,
  payment: { amount: unknown },
  door: WrittenOffDoor,
  ack: WriteOffGrowAck | undefined,
): Promise<{ grow: boolean }> {
  if (inv.status !== InvoiceStatus.WRITTEN_OFF) return { grow: false };
  const amount = roundMoney(Number(payment.amount));
  if (ack?.ackWriteOffGrow !== true) throw writtenOffLocked(door, inv.invoiceNumber, { amount });
  if (!(await writeOffLedgerSound(tx, inv))) throw writtenOffLocked(door, inv.invoiceNumber);
  return { grow: true };
}

/**
 * The ledger is sound when the write-off events sum to the confirmed balance. The one read behind `gateWriteOffGrow`'s
 * refusal and the fee-invoice plan (W-1903); it never throws.
 */
export async function writeOffLedgerSound(
  tx: any,
  inv: Pick<GrowInvoice, "id" | "total" | "payments">,
): Promise<boolean> {
  const agg = await tx.invoiceWriteOffEvent.aggregate({
    where: { invoiceId: inv.id },
    _sum: { amount: true },
  });
  const events = roundMoney(Number(agg?._sum?.amount ?? 0));
  return events === confirmedBalance(inv.total, inv.payments);
}

/**
 * Box 1 (a), the write: AFTER the payment is VOID (so the confirmed balance already reads the returned money), add
 * the difference to the write-off as one WRITE_OFF event through the one appender, which proves Σ events = balance.
 * preTax comes from the pricing helper. Same transaction as the flip, under the lock already held.
 */
export async function growWriteOffInTx(
  deps: WriteOffAppendDeps,
  tx: any,
  invoiceId: string,
  actorId: string | null,
): Promise<void> {
  const fresh: GrowInvoice | null = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: GROW_INVOICE_SELECT,
  });
  if (!fresh) return;
  const newBalance = confirmedBalance(fresh.total, fresh.payments);
  const agg = await tx.invoiceWriteOffEvent.aggregate({
    where: { invoiceId },
    _sum: { amount: true, preTax: true },
  });
  const amount = roundMoney(newBalance - Number(agg?._sum?.amount ?? 0));
  if (amount <= 0.001) return; // an unconfirmed row moved no money
  const preTax = badDebtPreTaxGrowth(
    newBalance,
    fresh.total,
    fresh.taxAmount,
    agg?._sum?.preTax ?? 0,
  );
  await appendWriteOffEvent(
    deps,
    tx,
    { id: invoiceId, tenantId: fresh.tenantId },
    {
      kind: "WRITE_OFF",
      amount,
      preTax,
      at: new Date(),
      byId: actorId,
      reason: "Payment returned after write-off",
    },
  );
}
