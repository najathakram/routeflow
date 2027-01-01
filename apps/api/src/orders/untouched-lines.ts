import { InvoiceStatus } from "@prisma/client";
import { sumSignedMoney } from "@routeflow/pricing";
import { followInvoiceLines } from "../invoices/correction/follow-invoice-lines";
import { entryTouchesLine, type DeliveredLockEntry } from "./delivered-line-lock";
import { keptOnRecord } from "./invoice-owed";

const same = (a: unknown, b: unknown) => Number(a ?? 0) === Number(b ?? 0);
const sameSize = (row: any, line: any) =>
  ["qty", "promoFreeUnits"].every((k) => same(row[k], line[k])) &&
  (row.unitLabel ?? null) === (line.unitLabel ?? null) &&
  (row.boxes == null || (same(row.boxes, line.boxes) && same(row.pieces, line.pieces)));

interface Sent {
  entries: readonly DeliveredLockEntry[];
  /** The list replaces every line: one it doesn't name is taken off. Otherwise an entry without an id is a new line. */
  replaces: boolean;
  /** An issued invoice won't follow this order: it keeps its price, and the order keeps its own. */
  draftsOnly: boolean;
}
/** The entry for a line: by its id, in a full list also by its goods where one line and one entry have them. Null: unsure. */
function entryOf(line: any, held: readonly any[], { entries, replaces }: Sent) {
  const idOf = (e: any) => e.id ?? e.orderItemId ?? e.sourceLineId;
  const goods = (x: any) => x.productId ?? x.name;
  const byId = entries.find((e) => idOf(e) === line.id);
  const alike = entries.filter((e) => replaces && !idOf(e) && goods(e) === goods(line));
  if (byId || !alike.length) return byId;
  const lines = held.filter((l) => goods(l) === goods(line));
  return alike.length === 1 && lines.length === 1 ? alike[0] : null;
}

/**
 * W-3852: an order edit moves only the lines the person touched. Its invoice is rebuilt from the order's lines, so a line
 * nobody touched first takes the price of the one bill of all of it (`followInvoiceLines`, under the Order lock). A full
 * list sends its old price along: that isn't a new one. A line billed in parts has no one price to take, and after a save
 * that left its invoice behind the order's price is the newer one. Returns what the order rose by, with its tax and a
 * cent for rounding.
 */
export async function followUntouchedLines(
  tx: any,
  orderId: string,
  held: readonly any[],
  sent: Sent,
): Promise<number> {
  const invoice = { orderId, status: { not: InvoiceStatus.VOID } };
  const include = { invoice: { select: { status: true } } };
  const rows: any[] = await tx.invoiceItem.findMany({ where: { invoice }, include });
  const untouched = held.filter((l) => {
    const [bill, ...more] = rows.filter((r) => r.orderItemId === l.id);
    if (!bill || more.length || !sameSize(bill, l) || same(bill.unitPrice, l.unitPrice))
      return false;
    if (sent.draftsOnly && bill.invoice.status !== InvoiceStatus.DRAFT) return false;
    const entry = entryOf(l, held, sent);
    return entry ? !entryTouchesLine(entry, l) : entry === undefined && !sent.replaces;
  });
  if (!untouched.length || (await keptOnRecord(tx, orderId))) return 0;
  const worth = () => sumSignedMoney(untouched.map((l) => Number(l.subtotal)));
  const was = worth();
  await followInvoiceLines(tx, orderId, untouched);
  for (const line of untouched) {
    const entry = entryOf(line, held, sent);
    if (entry?.unitPrice != null) entry.unitPrice = Number(line.unitPrice);
  }
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { subtotal: true, tax: true },
  });
  const rose = worth() - was;
  const tax = (rose * Number(order.tax)) / (Number(order.subtotal) || 1);
  return sumSignedMoney([rose, tax, 0.01]);
}
