/** What a line was sold as: its product, and the unit or pack. */
type SoldAs = Record<"productId" | "unitLabel", string | null> &
  Record<"unitsPerBox" | "boxes", number | null>;

/** W-2697: what one Void sale undid, on that void's `order.cancelled` row. Ids, figures and dates only. */
export interface VoidSaleRecord {
  /** The order's total and each line's price, so a restore can tell the order was changed by hand since. */
  total: number;
  invoice: { id: string; status: string; sentAt: Date | null; paidAt: Date | null };
  /** `deliveredQty` is the figure the void works with: the billed one on an old line with no count. */
  lines: Array<{ id: string; deliveredQty: number; qty: number; unitPrice: number } & SoldAs>;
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
  lines: ReadonlyArray<
    { id: string; deliveredQty: unknown; qty: unknown; unitPrice?: unknown } & Partial<SoldAs>
  >,
): Promise<VoidSaleRecord> {
  const invoice = await tx.invoice.findUnique({
    where: { id: invoiceId },
    select: { id: true, status: true, sentAt: true, paidAt: true },
  });
  const order = await tx.order.findUnique({ where: { id: orderId }, select: { total: true } });
  // scan-ok: draft-payment-not-void — the record keeps draft payments too, each with its status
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
    total: Number(order.total),
    invoice,
    lines: lines.map((l) => ({
      id: l.id,
      deliveredQty: Number(l.deliveredQty),
      qty: Number(l.qty),
      unitPrice: Number(l.unitPrice),
      productId: l.productId ?? null,
      unitLabel: l.unitLabel ?? null,
      unitsPerBox: l.unitsPerBox ?? null,
      boxes: l.boxes ?? null,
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
