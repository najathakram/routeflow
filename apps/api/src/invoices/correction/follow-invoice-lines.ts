import { InvoiceStatus } from "@prisma/client";
import { sumSignedMoney } from "@routeflow/pricing";

const PRICE = ["unitPrice", "originalPrice", "priceType", "overrideReason", "overriddenBy"];
const SIZE = ["qty", "boxes", "pieces", "unitLabel"];
const same = (a: any, b: any) => String(a ?? "") === String(b ?? "");
const pick = (row: any, keys: string[]) => Object.fromEntries(keys.map((k) => [k, row[k]]));

/**
 * W-3802: where an invoice and its order differ, the invoice stays and the order follows. A sale's edit rebuilds its
 * invoices from the order's lines, so each line first takes what its invoice line stores (under the Order lock, before the
 * edit's own writes). Nobody typed these figures, so no price right is asked: `held` gets the price too. It keeps its old
 * count and pack, so the stock settle books the difference.
 */
export async function followInvoiceLines(tx: any, orderId: string, held: readonly any[]) {
  const invoice = { orderId, status: { not: InvoiceStatus.VOID } };
  for (const row of await tx.invoiceItem.findMany({ where: { invoice } })) {
    const line = held.find((l) => l.id === row.orderItemId && l.status !== "CANCELLED");
    const sized = line && SIZE.every((k) => same(row[k], line[k]));
    if (!line || (sized && same(row.unitPrice, line.unitPrice))) continue;
    const price = pick(row, PRICE);
    const pack = row.boxes != null || row.unitLabel ? ["unitsPerBox"] : [];
    const size = sized ? {} : pick(row, [...SIZE, ...pack, "promoFreeUnits", "categoryTaxAmount"]);
    const subtotal = sumSignedMoney([row.subtotal, row.discount]); // an order line has no discount of its own
    await tx.orderItem.update({ where: { id: line.id }, data: { ...price, ...size, subtotal } });
    Object.assign(line, price);
  }
}
