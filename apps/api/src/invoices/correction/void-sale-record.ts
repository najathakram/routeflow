/** W-2697: what one Void sale undid, on that void's `order.cancelled` row. Ids, figures and dates only. */
export interface VoidSaleRecord {
  invoice: { id: string; status: string; sentAt: Date | null; paidAt: Date | null };
  lines: Array<{ id: string; deliveredQty: number; qty?: number }>;
  /** The invoice's live payment rows, applied credits included (method, status, creditNoteId, advancePaymentId). */
  payments: Array<
    Record<"id" | "method" | "status", string> & {
      amount: number;
      creditNoteId: string | null;
      advancePaymentId: string | null;
      creditId?: string; // the credit the take-back made of this row
    }
  >;
}

/** Read BEFORE the take-back and the cancel, on their transaction. */
export async function readVoidSaleRecord(
  tx: any,
  invoiceId: string,
  lines: ReadonlyArray<{ id: string; deliveredQty: unknown; qty: unknown }>,
): Promise<VoidSaleRecord> {
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: { id: true, status: true, sentAt: true, paidAt: true },
  });
  const payments: any[] = await tx.invoicePayment.findMany({
    where: { invoiceId, status: { not: "VOID" } },
    select: {
      id: true,
      method: true,
      status: true,
      amount: true,
      creditNoteId: true,
      advancePaymentId: true,
    },
  });
  return {
    invoice,
    lines: lines.map((l) => ({
      id: l.id,
      deliveredQty: Number(l.deliveredQty),
      qty: Number(l.qty),
    })),
    payments: payments.map((p) => ({ ...p, amount: Number(p.amount) })),
  };
}

/** AFTER the take-back: name the credit it made of each payment. */
export async function addTakenBackCredits(tx: any, record: VoidSaleRecord): Promise<void> {
  const credits: Array<{ id: string; sourcePaymentId: string }> = await tx.advancePayment.findMany({
    where: { sourcePaymentId: { in: record.payments.map((p) => p.id) } },
    select: { id: true, sourcePaymentId: true },
  });
  for (const p of record.payments) p.creditId = credits.find((c) => c.sourcePaymentId === p.id)?.id;
}
