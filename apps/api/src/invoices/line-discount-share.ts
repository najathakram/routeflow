import { heldLineDiscount, roundMoney, type HeldLineMoney } from "@routeflow/pricing";
import {
  LINE_DISCOUNT_INCLUDE,
  lessDiscount,
  liveDiscounts,
  orderLineDiscount,
  rowDiscount,
  takenDiscount,
} from "../orders/line-discounts";
import type { EditedLine } from "./invoice-edit-plan";
import { isInvoiceLed, type InvoiceLedConfig } from "./invoice-led";
import { QTY_EPSILON } from "../orders/merge-idempotency";
import { customerIsTaxExempt } from "../orders/order-totals";
import { recomputeLineCategoryTaxes } from "../orders/recompute-line-category-taxes";

/** How one bill of an order line is copied: what earlier bills took of it. */
export interface BillOpts {
  priorBilledQty?: number;
  priorPack?: number | null;
  /** The discount those bills gave; left out, it is read from the line's live invoice rows. */
  priorDiscount?: number;
  /** The invoice being rebuilt: its own rows are not earlier bills. */
  invoiceId?: string;
}

/** What a bill's row records: the gap of its own amount (about `off`), as far as the order line's gap is a discount. */
export function recordedDiscount(li: any, off: number, row: HeldLineMoney): number {
  const full = orderLineDiscount(li);
  const held = heldLineDiscount(li, full) || full;
  return full && roundMoney(heldLineDiscount(row, off) * Math.min(1, full / held));
}

/**
 * W-3647: a bill takes its share of the line before discount, less its share of the discount the earlier bills have not
 * given yet (`off`). `shareOf` is the copier's own share of an amount.
 */
export function billedShare(
  li: any,
  bill: { qty: number; prior: number; priorDiscount?: number; invoiceId?: string },
  shareOf: (whole: number) => number,
): { subtotal: number; off: number } {
  const stored = Number(li.subtotal);
  const discount = takenDiscount(li);
  const rest = Number(li.qty) - bill.prior;
  const before = shareOf(roundMoney(stored + discount));
  if (!discount || rest <= 0 || !bill.prior) {
    const subtotal = shareOf(stored);
    return { subtotal, off: before - subtotal };
  }
  const given =
    bill.priorDiscount ??
    liveDiscounts((li.invoiceItems ?? []).filter((r: any) => r.invoiceId !== bill.invoiceId));
  const off = roundMoney((Math.max(0, discount - given) * bill.qty) / rest);
  return { subtotal: Math.max(0, roundMoney(before - off)), off };
}

/**
 * A discount a person typed on a draft becomes its order line's, on both its figures: by the difference to what its box showed.
 * Where the order follows the invoice and one draft bills the line short, the rest of the line gets it too, as it gets that
 * draft's price (`repriceShortLine`). Says whether one was typed.
 */
export async function saveTyped(
  tx: any,
  featureConfig: InvoiceLedConfig,
  invoice: { tenantId?: string | null; customerId: string },
  lines: ReadonlyArray<EditedLine>,
): Promise<boolean> {
  let any = false;
  for (const { typedOver: shown, data: bill } of lines) {
    if (shown == null || !bill.orderItemId) continue;
    any = true;
    const where = { id: bill.orderItemId };
    const line = await tx.orderItem.findFirst({ where, include: LINE_DISCOUNT_INCLUDE });
    if (!line) continue;
    const [qty, billed, typed] = [line.qty, bill.qty, bill.discount].map(Number);
    const bills = line.invoiceItems.filter((r: any) => r.invoice?.status !== "VOID"); // scan-ok: draft-payment-not-void (invoices, not payments)
    const short = bills.length === 1 && billed < qty - QTY_EPSILON;
    const all = short && (await isInvoiceLed(featureConfig, invoice.tenantId));
    const full = Number(line.lineDiscount ?? shown);
    const next = roundMoney(all ? (typed * qty) / billed : Math.max(0, full - shown + typed));
    const data = lessDiscount(Number(line.subtotal) + takenDiscount(line, full), next);
    await tx.orderItem.update({ where, data });
    const exempt = await customerIsTaxExempt(tx, invoice.customerId);
    await recomputeLineCategoryTaxes(tx, [{ ...line, ...data }], undefined, exempt);
  }
  return any;
}

/** An order line its live bills make smaller (fewer delivered) holds what their rows give of its discount. */
export function shrunkDiscount(line: any, qty: number, invoices: ReadonlyArray<any>) {
  const rows = invoices.flatMap((i) => i.items.filter((r: any) => r.orderItemId === line.id));
  if (line.lineDiscount == null || !rows.length || qty >= Number(line.qty) - QTY_EPSILON) return {};
  const part = (r: any) => rowDiscount({ ...line, invoiceItems: rows }, r);
  return { lineDiscount: roundMoney(rows.reduce((n, r) => n + part(r), 0)) };
}
