import { InvoiceStatus } from "@prisma/client";
import {
  computeLineSubtotal,
  recomputeCategoryTax,
  resolveStoredLinePack,
  roundMoney,
  withinStaffOverrideTolerance,
} from "@routeflow/pricing";
import { discountModeOf } from "../common/discount-tax-mode";
import { sumInvoiceTotalsStrict } from "../common/money-invariants.util";
import { shouldSkipInPlaceResync } from "../orders/merge-idempotency";
import type { TakenAmounts } from "./inline-returns-pricing";

/** W-3747: the lines of the order being edited that get a new price in this save, by order line. */
export interface EditedPrices {
  orderId: string;
  /** `keepsFree`: the line's free units stay (a price typed by staff drops them, the customer's own price keeps them). */
  prices: ReadonlyMap<string, { unitPrice: number; keepsFree: boolean }>;
  /** The order is billed in part: the save re-prices its drafts and leaves the invoices already sent (SA-760). */
  draftsOnly: boolean;
  /** Filled by `atEditedPrices`: what the new prices add or take, per invoice line (net) and for the order (gross). */
  moved: Map<string, number>;
}

/** An order line as it was before the save, as far as this file reads it. */
export interface LineBeforeEdit {
  id: string;
  unitPrice?: unknown;
  qty?: unknown;
  invoicedQty?: unknown;
}

/** The prices typed and not saved yet, by the save's own rules. */
export async function typedPricesOf(
  db: any,
  orderId: string,
  typed: ReadonlyArray<{ orderItemId: string; unitPrice: number }>,
  read: {
    invoiceLed: () => Promise<boolean>;
    ownPrices: (productIds: string[]) => Promise<ReadonlyMap<string, number>>;
  },
): Promise<EditedPrices> {
  const lines: any[] = await db.orderItem.findMany({ where: { orderId } });
  const changed = typed.flatMap(({ orderItemId, unitPrice }) => {
    const line = lines.find((l) => l.id === orderItemId);
    return line && !withinStaffOverrideTolerance(unitPrice, Number(line.unitPrice))
      ? [{ line, unitPrice: roundMoney(unitPrice) }]
      : [];
  });
  const free = changed.filter(({ line }) => line.productId && Number(line.promoFreeUnits) > 0);
  const own = free.length ? await read.ownPrices(free.map(({ line }) => line.productId)) : null;
  const isOwn = (id: string, price: number) =>
    !!own?.has(id) && withinStaffOverrideTolerance(price, own.get(id)!);
  return {
    orderId,
    prices: new Map(
      changed.map(({ line, unitPrice }) => [
        line.id,
        { unitPrice, keepsFree: isOwn(line.productId, unitPrice) },
      ]),
    ),
    draftsOnly: shouldSkipInPlaceResync(lines) && !(await read.invoiceLed()),
    moved: new Map(),
  };
}

/** The prices a save has just written on its order, before its invoices follow. */
export async function savedPricesOf(
  tx: any,
  orderId: string,
  before: readonly LineBeforeEdit[],
): Promise<EditedPrices> {
  const was = new Map(before.map((l) => [l.id, Number(l.unitPrice)]));
  const lines: any[] = await tx.orderItem.findMany({ where: { orderId } });
  const changed = lines.filter((l) => was.has(l.id) && was.get(l.id) !== Number(l.unitPrice));
  return {
    orderId,
    prices: new Map(
      changed.map((l) => [
        l.id,
        { unitPrice: Number(l.unitPrice), keepsFree: Number(l.promoFreeUnits) > 0 },
      ]),
    ),
    draftsOnly: shouldSkipInPlaceResync(before),
    moved: new Map(),
  };
}

/** What a line or an invoice already gave back, at least the share `part` of `whole`. */
export function atLeast(
  taken: TakenAmounts | undefined,
  whole: TakenAmounts,
  part: number,
): TakenAmounts {
  const of = (k: keyof TakenAmounts) => Math.max(taken?.[k] ?? 0, roundMoney(whole[k] * part));
  return { net: of("net"), tax: of("tax"), categoryTax: of("categoryTax") };
}

/** An invoice as the save will leave it: the edited lines at their new price, and the tax that follows. Nothing is written. */
export function atEditedPrices<T extends { orderId: string | null; status: string; items: any[] }>(
  inv: T & Record<string, any>,
  edited: EditedPrices | undefined,
  isTaxExempt: boolean,
): T {
  if (inv.orderId !== edited?.orderId) return inv;
  if (edited.draftsOnly && inv.status !== InvoiceStatus.DRAFT) return inv;
  const newPriceOf = (it: any) =>
    edited.prices.get(it.orderItemId)?.unitPrice ?? Number(it.unitPrice);
  if (inv.items.every((it) => newPriceOf(it) === Number(it.unitPrice))) return inv;
  const items = inv.items.map((it) => {
    const unitPrice = newPriceOf(it);
    if (unitPrice === Number(it.unitPrice)) return it;
    const { boxes, pieces, promoFreeUnits } = it;
    const qty = Number(it.qty);
    const pack = resolveStoredLinePack({
      ...{ qty, boxes, pieces, unitsPerBox: it.unitsPerBox, freeUnits: promoFreeUnits ?? 0 },
      ...{ unitPrice: Number(it.unitPrice), subtotal: Number(it.subtotal) },
      livePack: it.orderItem?.unitsPerBox ?? it.product?.unitsPerBox,
    });
    const unitsPerBox = pack.ok ? pack.pack : it.unitsPerBox;
    const freeUnits = edited.prices.get(it.orderItemId)!.keepsFree ? promoFreeUnits : 0;
    const subtotal = computeLineSubtotal({ unitPrice, qty, boxes, pieces, unitsPerBox, freeUnits });
    const levy = { ...it, storedAmount: it.categoryTaxAmount, unitBasisQty: 0 };
    // only a levy on the price moves with it
    const moved = !isTaxExempt && it.categoryTaxType === "PERCENT_OF_SALE";
    const categoryTaxAmount = moved
      ? recomputeCategoryTax({ ...levy, lineSubtotal: subtotal }).amount
      : it.categoryTaxAmount;
    return { ...it, unitPrice, subtotal, categoryTaxAmount };
  });
  const sum = (of: any[]) =>
    sumInvoiceTotalsStrict(of, {
      discount: Number(inv.discount ?? 0),
      shipping: Number(inv.shippingFee ?? 0),
      isTaxExempt,
      discountBase: discountModeOf(inv),
    });
  const { subtotal, tax } = sum(items);
  // an old invoice can hold its tax on the total alone, with no rate on any line: that tax moves with the goods
  const onTotal = !isTaxExempt && sum(inv.items).tax === 0 && Number(inv.subtotal) > 0;
  const taxAmount = onTotal
    ? roundMoney((Number(inv.taxAmount) * subtotal) / Number(inv.subtotal))
    : tax;
  const move = (id: string, by: number) => edited.moved.set(id, (edited.moved.get(id) ?? 0) + by);
  items.forEach((it, i) => move(it.id, roundMoney(it.subtotal - inv.items[i].subtotal)));
  move(
    edited.orderId,
    roundMoney(subtotal + taxAmount - Number(inv.subtotal) - Number(inv.taxAmount)),
  );
  return { ...inv, items, subtotal, taxAmount };
}
