import { InvoiceStatus } from "@prisma/client";
import { computeLineSubtotal, splitMatchesQty, sumSignedMoney } from "@routeflow/pricing";
import {
  keepsDiscount,
  LINE_DISCOUNT_INCLUDE,
  orderLineDiscount,
} from "../../orders/line-discounts";
import { pricedAtOf } from "../../orders/priced-at";

const PRICE = ["unitPrice", "originalPrice", "priceType", "overrideReason", "overriddenBy"];
const COUNT = ["qty", "unitLabel", "promoFreeUnits"];
const SPLIT = ["boxes", "pieces"];
const same = (a: any, b: any) => String(a ?? "") === String(b ?? "");
const pick = (row: any, keys: string[]) => Object.fromEntries(keys.map((k) => [k, row[k]]));

/** A line whose count can't be read: its split doesn't add up, or it has none and its amount isn't count x price. */
const unreadable = (row: any, line: any, amount: number) => {
  const pack = row.unitsPerBox ?? line.unitsPerBox ?? row.orderItem.product?.unitsPerBox; // the product's only decides this
  const unitsPerBox = Number(pack ?? 0);
  const count = { qty: Number(row.qty), boxes: row.boxes, pieces: row.pieces, unitsPerBox };
  if (row.boxes != null || row.pieces != null) return unitsPerBox > 1 && !splitMatchesQty(count);
  const money = { unitPrice: Number(row.unitPrice), freeUnits: Number(row.promoFreeUnits ?? 0) };
  return Math.abs(computeLineSubtotal({ ...count, ...money }) - amount) > 0.01;
};

const alike = (row: any, line: any, keys: string[]) => keys.every((k) => same(row[k], line[k]));
/** The same count and pack; the same pieces with no split on the invoice: the order's split stays. */
const sameSize = (row: any, line: any) =>
  alike(row, line, COUNT) && (SPLIT.every((k) => row[k] == null) || alike(row, line, SPLIT));
/** W-3164: the same count and price, and only the invoice has the discount. */
const onlyBilled = (row: any, line: any): boolean =>
  sameSize(row, line) &&
  same(row.unitPrice, line.unitPrice) &&
  row.discount > 0 &&
  Number(row.subtotal) < Number(line.subtotal);

/**
 * W-4004: the invoice's lines whose discount ends where a new price or count would leave it at 0.00 (`gone` in `refit`).
 * None unless the page's sum is then the save's: the order has the same lines, counts and discount, and no free units.
 */
export async function discountEndsOf(db: any, inv: any): Promise<string[]> {
  const rows: any[] = inv.items.filter((r: any) => r.orderItemId);
  const given = rows.filter((r) => Number(r.lineDiscount ?? r.discount) > 0);
  if (!given.length) return [];
  const live = { where: { status: { not: "CANCELLED" } }, include: LINE_DISCOUNT_INCLUDE };
  const select = { discountAmount: true, lineItems: live };
  const order: any = await db.order.findFirst({ where: { id: inv.orderId }, select });
  const lineOf = (r: any) => order?.lineItems.find((l: any) => l.id === r.orderItemId);
  const agrees = (r: any) =>
    !r.promoFreeUnits && alike(r, { ...lineOf(r) }, ["qty", "promoFreeUnits"]);
  const whole = order?.lineItems.length === rows.length && rows.every(agrees);
  if (!whole || !same(order.discountAmount, inv.discount)) return [];
  const ends = (r: any, line: any) => onlyBilled(r, line) || !keepsDiscount(line);
  return given.filter((r) => ends(r, lineOf(r))).map((r) => r.id);
}

/**
 * W-3802: where an invoice and its order differ, the invoice stays and the order follows. A sale's edit rebuilds its
 * invoices from the order's lines, so each line first takes what its invoice line stores (under the Order lock, before the
 * edit's own writes). Nobody typed these figures, so no price right is asked: `held` gets the price too. Its old
 * count and pack stay for the stock settle, which books the difference; what the person saw on the invoice is `billed`
 * (`asBilled`), and what they typed is judged and written against that. A line whose count can't be read isn't followed.
 */
export async function followInvoiceLines(tx: any, orderId: string, held: readonly any[]) {
  const invoice = { orderId, status: { not: InvoiceStatus.VOID } };
  const include = { orderItem: { select: { product: { select: { unitsPerBox: true } } } } };
  for (const row of await tx.invoiceItem.findMany({ where: { invoice }, include })) {
    const line = held.find((l) => l.id === row.orderItemId && l.status !== "CANCELLED");
    const sized = line && sameSize(row, line);
    const agrees = sized && same(row.unitPrice, line.unitPrice);
    const less = line && onlyBilled(row, line);
    if (!line || (agrees && !less)) continue;
    if (!sized && unreadable(row, line, sumSignedMoney([row.subtotal, row.discount]))) continue;
    // W-3647: the line's amount is less its discount, as on the invoice
    const lineDiscount = less ? Number(row.lineDiscount ?? row.discount) : orderLineDiscount(row);
    const money = { subtotal: row.subtotal, lineDiscount };
    const moved = !same(row.unitPrice, line.unitPrice);
    const price = { ...pick(row, PRICE), ...(moved && { pricedAt: pricedAtOf(row) }) };
    const pack = row.boxes != null || row.unitLabel ? ["unitsPerBox"] : [];
    const size = sized ? {} : pick(row, [...COUNT, ...SPLIT, ...pack, "categoryTaxAmount"]);
    await tx.orderItem.update({ where: { id: line.id }, data: { ...price, ...size, ...money } });
    Object.assign(line, price, money, sized ? { onlyBilled: less } : { billed: size });
  }
}
