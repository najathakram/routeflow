import type { Prisma } from "@prisma/client";
import {
  computeLineSubtotal,
  heldLineDiscount,
  roundMoney,
  type HeldLineMoney,
  type LineSubtotalInput,
} from "@routeflow/pricing";

/** The invoice rows of an order line, with the figures their own discount is read from. */
export const LINE_INVOICE_ROWS = {
  select: {
    id: true,
    invoiceId: true,
    invoice: { select: { status: true } },
    qty: true,
    boxes: true,
    pieces: true,
    unitsPerBox: true,
    unitPrice: true,
    promoFreeUnits: true,
    subtotal: true,
  },
} as const;

/** What a single-line read needs so `orderLineDiscount` can answer. */
export const LINE_DISCOUNT_INCLUDE = {
  invoiceItems: LINE_INVOICE_ROWS,
  product: { select: { unitsPerBox: true } },
} as const;

export interface HeldOrderLine extends HeldLineMoney {
  invoiceItems?: ReadonlyArray<HeldLineMoney & { invoice?: { status: string } | null }> | null;
}

/**
 * W-3647: an order line has no discount column; its stored amount holds the discount. A line billed at more than one price
 * keeps the last price beside the sum of its bills, so there the discount is the bills' own.
 */
export function orderLineDiscount(line: HeldOrderLine): number {
  const held = heldLineDiscount(line);
  if (!held) return 0;
  const all = line.invoiceItems ?? [];
  const live = all.filter((r) => r.invoice?.status !== "VOID");
  const rows = live.length ? live : all;
  const qty = rows.reduce((n, r) => n + Number(r.qty), 0);
  const prices = new Set(rows.map((r) => Number(r.unitPrice)));
  if (prices.size < 2 || Math.abs(qty - Number(line.qty)) > 0.001) return held;
  return roundMoney(
    rows.reduce((n, r) => n + heldLineDiscount({ ...r, product: line.product }), 0),
  );
}

/** The amount of a rewritten line: its new figures less the discount the stored line holds, never below 0. */
export const keepLineDiscount = (
  held: HeldOrderLine | null | undefined,
  next: LineSubtotalInput,
): number =>
  Math.max(0, roundMoney(computeLineSubtotal(next) - (held ? orderLineDiscount(held) : 0)));

/** One order line as it stands now, with what its discount is read from. */
export const readHeldLine = (tx: Pick<Prisma.TransactionClient, "orderItem">, id: string) =>
  tx.orderItem.findUnique({ where: { id }, include: LINE_DISCOUNT_INCLUDE });
