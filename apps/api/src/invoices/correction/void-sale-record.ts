/** W-2697: what one Void sale undid, on that void's `order.cancelled` row. Ids, figures and dates only. */
export interface VoidSaleRecord {
  invoice: { id: string; status: string; sentAt: Date | null; paidAt: Date | null };
  /** `deliveredQty` is the figure the void works with: the billed one on an old line with no count. */
  lines: Array<{ id: string; deliveredQty: number; qty: number }>;
  /** Credit memos chosen on the order: the cancel deletes these rows. `amount` null = "what is left". */
  orderCredits: Array<{ creditNoteId: string; amount: number | null }>;
  /** Each office delivery record's own figure: the void restates them to 0. */
  officeRows: Array<{ id: string; orderItemId: string; quantity: number }>;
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
  orderId: string,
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
  const choices: any[] = await tx.orderCreditNote.findMany({
    where: { orderId },
    select: { creditNoteId: true, amount: true },
  });
  const office: any[] = await tx.deliveryMutation.findMany({
    where: { orderId, routeRunStopId: null, driverId: null, quantityDelivered: { gt: 0 } },
    select: { id: true, orderItemId: true, quantityDelivered: true },
  });
  return {
    invoice,
    lines: lines.map((l) => ({
      id: l.id,
      deliveredQty: Number(l.deliveredQty),
      qty: Number(l.qty),
    })),
    orderCredits: choices.map((c) => ({
      creditNoteId: c.creditNoteId,
      amount: c.amount == null ? null : Number(c.amount),
    })),
    officeRows: office.map((m) => ({
      id: m.id,
      orderItemId: m.orderItemId,
      quantity: Number(m.quantityDelivered),
    })),
    payments: payments.map((p) => ({ ...p, amount: Number(p.amount) })),
  };
}
