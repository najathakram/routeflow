import { billLineUnit, derivedCaseCost, linePack, normalizeBoxesPieces } from "@routeflow/pricing";
import { startOfCalendarDay } from "../common/calendar-date";
import { fmtPdfDate } from "../common/pdf-date";
import { fmtPdfMoney } from "../common/pdf-money";
import { productDisplayName } from "../products/product-display-name";

/**
 * W-1477 S3a (row 11, send to supplier): the words and figures of the purchase order PDF, built from the PO the server
 * stores (`getPurchaseOrder`). Layout lives in `purchase-order-pdf-template.tsx`; nothing there adds or rounds.
 *
 * Money is formatted, never re-summed: a row shows the line's stored `totalCost`, the foot the stored `totalAmount`.
 * Quantities are stored in pieces. A boxed line (its own pack, else the product's live `unitsPerBox`, through
 * `linePack`) reads as packs plus loose pieces and is priced per pack (`derivedCaseCost`), the same rule as the web
 * detail's `resolveStoredPOLineAmounts`. The live pack is read only as that fallback (line-units NON_WRITERS).
 */
type Num = number | string | { toString(): string };

export interface PoPdfSource {
  poNumber: string;
  createdAt: Date | string;
  expectedDate: Date | string | null;
  notes: string | null;
  totalAmount: Num;
  supplier: {
    name: string;
    contactName: string | null;
    email: string | null;
    phone: string | null;
    addressLine1: string | null;
    addressLine2: string | null;
    city: string | null;
    state: string | null;
    zip: string | null;
  } | null;
  items: Array<{
    qtyOrdered: Num;
    unitCost: Num;
    totalCost: Num;
    sku: string | null;
    packSize: number | null;
    unitLabel: string | null;
    product: {
      name: string;
      unit: string | null;
      unitsPerBox: number | null;
      variantName: string | null;
      nameIsWhole: boolean;
      parentProductId: string | null;
      parent: { name: string } | null;
    } | null;
  }>;
}

export interface PoPdfRow {
  name: string;
  sku: string;
  qty: string;
  cost: string;
  total: string;
}

export interface PoPdfModel {
  title: string;
  poNumber: string;
  dateLabel: string;
  expectedLabel: string | null;
  supplierLines: string[];
  notes: string | null;
  rows: PoPdfRow[];
  total: string;
}

export const num = (v: Num | null | undefined): number => {
  const n = Number(v == null ? NaN : String(v));
  return Number.isFinite(n) ? n : 0;
};
// BF-7: money text comes from fmtPdfMoney (grouping and rounding in one place, pinned by pdf-money.sites.spec.ts)
const money = fmtPdfMoney;
/** A per-piece cost keeps the 4 places it is stored with, but never shows fewer than 2. */
const unitMoney = (n: number): string => {
  const four = n.toFixed(4);
  const trimmed = four.replace(/0{1,2}$/, "");
  return `$${trimmed}`;
};
const qtyText = (n: number): string => String(Number(n.toFixed(3)));
const plural = (word: string, n: number): string => (n === 1 ? word : `${word}s`);
export const clean = (s: string | null | undefined): string | null => (s?.trim() ? s.trim() : null);

function supplierLines(s: PoPdfSource["supplier"]): string[] {
  if (!s) return [];
  const cityLine = [clean(s.city), [clean(s.state), clean(s.zip)].filter(Boolean).join(" ")]
    .filter((p) => p)
    .join(", ");
  const contact = clean(s.contactName);
  return [
    s.name,
    contact ? `Attn: ${contact}` : null,
    clean(s.addressLine1),
    clean(s.addressLine2),
    cityLine || null,
    clean(s.phone),
    clean(s.email),
  ].filter((l): l is string => !!l);
}

function row(item: PoPdfSource["items"][number]): PoPdfRow {
  const product = item.product;
  const name = product ? productDisplayName(product, product.parent?.name ?? null) : "Product";
  const pack = linePack(item, num(product?.unitsPerBox));
  const qty = num(item.qtyOrdered);
  const unitCost = num(item.unitCost);
  const total = money(num(item.totalCost));
  if (pack > 1) {
    const packWord = billLineUnit(item).label ?? "case";
    const split = normalizeBoxesPieces({ qty: Math.trunc(qty), unitsPerBox: pack });
    const packs = split.boxes ?? 0;
    const loose = split.pieces ?? 0;
    const caseCost = derivedCaseCost(unitCost, pack, {
      totalCost: num(item.totalCost),
      qtyOrdered: qty,
    });
    return {
      name,
      sku: item.sku ?? "",
      qty: `${packs} ${plural(packWord, packs)} of ${pack}${loose ? ` + ${loose} pcs` : ""}`,
      cost: `${money(caseCost)} / ${packWord}`,
      total,
    };
  }
  return {
    name,
    sku: item.sku ?? "",
    qty: `${qtyText(qty)} ${product?.unit?.trim() || "pcs"}`,
    cost: unitMoney(unitCost),
    total,
  };
}

export function buildPurchaseOrderPdfModel(po: PoPdfSource, timeZone?: string | null): PoPdfModel {
  return {
    title: `Purchase order ${po.poNumber}`,
    poNumber: po.poNumber,
    dateLabel: fmtPdfDate(startOfCalendarDay(po.createdAt, timeZone)),
    expectedLabel: po.expectedDate ? fmtPdfDate(po.expectedDate) : null,
    supplierLines: supplierLines(po.supplier),
    notes: clean(po.notes),
    rows: po.items.map(row),
    total: money(num(po.totalAmount)),
  };
}
