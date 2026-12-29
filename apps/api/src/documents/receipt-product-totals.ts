import { Logger } from "@nestjs/common";
import type { FamilyRow } from "@routeflow/pricing";
import { LINE_NAME_PRODUCT_SELECT } from "../invoices/invoice-line-name";
import {
  PRODUCT_LINE_NAMES_KEY,
  PRODUCT_TOTALS_PLACES_KEY,
  parseInvoiceLayout,
} from "../invoices/invoice-layout";
import { paperProductTotals, type PaperLine } from "../invoices/paper-product-totals";
import { ORDER_LINE_ORDER_BY } from "../orders/line-position";

const logger = new Logger("ReceiptProductTotals");

/** The product facts a receipt line reads: its names (both tenant ids ride for the guard) and what the count needs. */
export const RECEIPT_PRODUCT_SELECT = {
  ...LINE_NAME_PRODUCT_SELECT,
  id: true,
  unit: true, // row 317b: the unit word a plain line's detail prints
  unitsPerBox: true,
} as const;

/** The order-line columns "Total by product" reads besides what the receipt already prints. */
export const RECEIPT_TOTALS_LINE_SELECT = {
  status: true,
  productId: true,
  qty: true,
  boxes: true,
  pieces: true,
  unitsPerBox: true,
  unitLabel: true,
  packLabel: true,
  baseLabel: true,
  product: { select: RECEIPT_PRODUCT_SELECT },
} as const;

/** W-2719: the receipt's rows from the order's lines; a cancelled line is not on the receipt. */
export function receiptProductTotals(
  lines: ReadonlyArray<PaperLine & { status: string }>,
  picked?: ReadonlyArray<string>,
): FamilyRow[] {
  return paperProductTotals(
    lines.filter((l) => l.status !== "CANCELLED"),
    picked,
  );
}

/**
 * W-2719, the till's POST / by-key answer: the rows when the business picked the counter receipt, else nothing. The sale
 * is already committed, so a failed read only leaves the list off.
 */
export async function readReceiptProductTotals(
  // the tenant-scoped client (`prisma.forTenant()`)
  db: any,
  orderId: string,
): Promise<{ productTotals?: FamilyRow[] }> {
  try {
    const [places, picked] = await Promise.all(
      [PRODUCT_TOTALS_PLACES_KEY, PRODUCT_LINE_NAMES_KEY].map((key) =>
        db.systemConfig.findFirst({ where: { key }, select: { value: true } }),
      ),
    );
    const layout = parseInvoiceLayout({
      [PRODUCT_TOTALS_PLACES_KEY]: places?.value,
      [PRODUCT_LINE_NAMES_KEY]: picked?.value,
    });
    if (!layout.productTotalsPlaces.includes("receipt")) return {};
    const order = await db.order.findFirst({
      where: { id: orderId },
      select: { lineItems: { orderBy: ORDER_LINE_ORDER_BY, select: RECEIPT_TOTALS_LINE_SELECT } },
    });
    const rows = receiptProductTotals(order?.lineItems ?? [], layout.productLineNames);
    return rows.length ? { productTotals: rows } : {};
  } catch (err) {
    logger.warn(`Receipt of order ${orderId} prints without "Total by product": ${String(err)}`);
    return {};
  }
}
