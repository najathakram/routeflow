import {
  INVOICE_CUSTOMER_MOVE_PAYMENTS_STAY,
  INVOICE_CUSTOMER_MOVE_RECURRING_NOTE,
  INVOICE_CUSTOMER_MOVE_STANDING_ORDER_NOTE,
  invoiceCustomerMoveBackToDraft,
  invoiceCustomerMovePortalNote,
  invoiceCustomerMoveRestGoes,
  invoiceCustomerMoveTogetherTitle,
  invoiceCustomerMoveVoidStays,
  invoiceStatusWord,
} from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import { badgeStatusLabel } from "@routeflow/ui/web";
import type { Invoice } from "@/lib/api/invoices";
import { fetchOrder, useOrder, type Order } from "@/lib/api/orders";
import { fmt } from "@/lib/formatting";
import { isOpenInvoiceStatus } from "@/lib/open-invoice-status";

/** W-3910: the order an invoice bills, and its other live invoices: they move in the same press. */
export function useSaleToMove(invoice: Pick<Invoice, "id" | "orderId" | "customer">, on: boolean) {
  const { data, isFetching } = useOrder((on && invoice.orderId) || "");
  const live = (data?.invoices ?? []).filter((i) => i.id !== invoice.id && i.status !== "VOID");
  // A void invoice left with the old customer moves alone: its order went before it.
  const order = data && data.customerId === invoice.customer?.id ? data : undefined;
  return {
    order,
    others: order ? live : [],
    loading: isFetching,
    siblings: live.length
      ? live.map((i) => ({ invoiceId: i.id, expectedUpdatedAt: i.updatedAt }))
      : undefined,
  };
}

/** Read just before an Undo: the other invoices it leaves as drafts, one issued to the new customer since the move too. */
export async function issuedBeforeUndo(pressedId: string, opened: Order): Promise<string[]> {
  const issued = (o: Order) => (o.invoices ?? []).filter((i) => isOpenInvoiceStatus(i.status));
  const before = issued(opened).map((i) => i.id);
  // A read that fails, or hangs for 3 seconds, still undoes.
  const now = await Promise.race([
    fetchOrder(opened.id).catch(() => opened),
    new Promise<Order>((done) => setTimeout(() => done(opened), 3000)),
  ]);
  return (now.invoices ?? [])
    .filter((i) => i.id !== pressedId)
    .filter((i) => isOpenInvoiceStatus(i.status) || (i.status === "DRAFT" && before.includes(i.id)))
    .map((i) => i.invoiceNumber);
}

export function SaleMoveList({
  pressedId,
  order,
  newName,
}: Required<Pick<ReturnType<typeof useSaleToMove>, "order">> & {
  pressedId: string;
  newName: string;
}) {
  const all = order?.invoices ?? [];
  const moving = all.filter((i) => i.id === pressedId || i.status !== "VOID");
  if (!order || (moving.length < 2 && (order.status as string) !== "PARTIALLY_DELIVERED"))
    return null;
  const total = moving.reduce((sum, i) => sum + (i.status === "VOID" ? 0 : Number(i.total)), 0);
  const notes = [
    moving.some((i) => i.status === "PAID") && INVOICE_CUSTOMER_MOVE_PAYMENTS_STAY,
    order.status !== "DELIVERED" && invoiceCustomerMoveRestGoes(newName),
    ...moving
      .filter((i) => i.id !== pressedId && isOpenInvoiceStatus(i.status) && i.status !== "PARTIAL")
      .map((i) => invoiceCustomerMoveBackToDraft(i.invoiceNumber, newName)),
    ...all
      .filter((i) => !moving.includes(i))
      .map((i) => invoiceCustomerMoveVoidStays(i.invoiceNumber)),
  ].filter(Boolean);
  return (
    <section
      aria-label={invoiceCustomerMoveTogetherTitle(newName)}
      className="space-y-2 rounded-lg border border-surface-border p-3"
    >
      <p className="font-medium">{invoiceCustomerMoveTogetherTitle(newName)}</p>
      <ul className="space-y-1">
        {moving.map((i) => (
          <li key={i.id} className="flex justify-between gap-3">
            <span>{`${i.invoiceNumber} · ${invoiceStatusWord(i.status, null)}`}</span>
            <span className="tabular-nums">{fmt(Number(i.total))}</span>
          </li>
        ))}
        <li>{`Order ${order.orderNumber} · ${badgeStatusLabel(order.status)}`}</li>
      </ul>
      <p className="flex justify-between gap-3 font-medium">
        <span>Total</span>
        <span className="tabular-nums">{fmt(roundMoney(total))}</span>
      </p>
      {notes.map((n) => (
        <p key={String(n)} className="text-navy/70">
          {n}
        </p>
      ))}
    </section>
  );
}

/** W-3910: where the sale came from, and what that means after the move. */
export function SaleSourceNotes({
  order,
  recurring,
  newName,
}: {
  order?: Order;
  recurring: boolean;
  newName: string;
}) {
  // A standing order's daily run is stored as APP too, and nobody ordered that one online.
  const online = order?.source === "APP" && order.sourceRecorded;
  const notes = [
    order?.templateId
      ? INVOICE_CUSTOMER_MOVE_STANDING_ORDER_NOTE
      : online && invoiceCustomerMovePortalNote(newName),
    recurring && INVOICE_CUSTOMER_MOVE_RECURRING_NOTE,
  ].filter(Boolean);
  return notes.map((n) => (
    <p key={String(n)} role="note" className="rounded-lg bg-surface-raised px-3 py-2 text-navy/80">
      {n}
    </p>
  ));
}
