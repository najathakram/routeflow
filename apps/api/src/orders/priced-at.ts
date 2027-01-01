import { roundMoney } from "@routeflow/pricing";

/** What a stored line says about its price. */
export interface PricedLine {
  productId?: string | null;
  unitPrice?: unknown;
  pricedAt?: Date | null;
  createdAt?: Date;
  unitsPerBox?: number | null;
  /** an order line's bills that store a box: it isn't sold as loose pieces */
  invoiceItems?: readonly unknown[];
}

/** W-3965: when a line's price was chosen. Empty: it is as old as the line. */
export const pricedAtOf = (line: PricedLine) => line.pricedAt ?? line.createdAt;

/**
 * What a line that held `was` is written with, in place or made again: another price or product is priced now, the same one
 * keeps its time (a line made again is newer than its price).
 */
export function repriced(was: PricedLine | null | undefined, next: PricedLine) {
  if (was?.unitPrice == null) return {};
  const moved =
    (next.productId !== undefined && next.productId !== was.productId) ||
    roundMoney(Number(next.unitPrice)) !== roundMoney(Number(was.unitPrice));
  return { pricedAt: moved ? new Date() : pricedAtOf(was) };
}
