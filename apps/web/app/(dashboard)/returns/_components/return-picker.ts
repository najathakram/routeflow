// W-2861: the "which invoice / which order" rows of Record a return. The value is always the ORDER id (a return
// hangs on the order), so an order with two live invoices is one row naming both. Void invoices are not named, and
// an order with no invoice stays offered: nothing the order list offered is lost.
import type { Invoice } from "@/lib/api/invoices";
import type { Order } from "@/lib/api/orders";
import { fmt, fmtCalendarDate, fmtDate } from "@/lib/formatting";

export function returnPickerOptions(
  orders: ReadonlyArray<Pick<Order, "id" | "orderNumber" | "status">>,
  invoices: ReadonlyArray<Invoice> | undefined,
  invoiceFirst: boolean,
): { value: string; label: string }[] {
  const byOrder = new Map<string, string[]>();
  for (const inv of invoices ?? []) {
    const { orderId, order } = inv as Invoice & {
      orderId?: string | null;
      order?: { status?: string } | null;
    };
    if (!orderId || inv.status === "VOID" || order?.status === "CANCELLED") continue;
    const date = inv.issueDate ? fmtCalendarDate(inv.issueDate) : fmtDate(inv.createdAt);
    const text = [inv.invoiceNumber, date, ...(invoiceFirst ? [fmt(Number(inv.total))] : [])];
    byOrder.set(orderId, [...(byOrder.get(orderId) ?? []), text.join(" · ")]);
  }
  const cancelled = new Set(orders.filter((o) => o.status === "CANCELLED").map((o) => o.id));
  const live = orders.filter((o) => !cancelled.has(o.id));
  const orderRow = (o: (typeof live)[number]) => ({
    value: o.id,
    label: [`Order #${o.orderNumber}`, byOrder.get(o.id)?.join(", ")].filter(Boolean).join(" · "),
  });
  if (!invoiceFirst) return live.map(orderRow);
  const rows = [...byOrder]
    .filter(([id]) => !cancelled.has(id))
    .map(([value, texts]) => ({ value, label: texts.join(", ") }));
  return [...rows, ...live.filter((o) => !byOrder.has(o.id)).map(orderRow)];
}
