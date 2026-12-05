import {
  computeInvoiceTotals as sharedInvoiceTotals,
  type DiscountTaxBase,
} from "@routeflow/pricing";
import type { CreateInvoiceItem } from "./api/invoices";

/**
 * The mobile invoice footer: the ONE shared formula, `computeInvoiceTotals` from `@routeflow/pricing` (the one the
 * server's invoice writers and web's footers run through `sumInvoiceTotals`), reshaped for the builders.
 *
 * C-10: this was a hand mirror of the server's formula. It matched only while every invoice used the legacy discount
 * base, so it silently kept "the invoice discount comes off after tax" for a PRE_TAX document. `discountBase` is now
 * REQUIRED, as in the shared helper: a new invoice passes `newDocumentDiscountBase()`, an edit passes the invoice's
 * wire field (`./discount-tax-base`).
 *
 * What the shared formula keeps:
 *  - a per-line discount comes off BEFORE tax (tax is charged on the discounted line);
 *  - LEGACY_POST_TAX: the invoice-level discount comes off after tax; PRE_TAX: it lowers the tax base pro rata;
 *  - shippingFee is a flat post-tax addend, never taxed, never in subtotal;
 *  - customer.isTaxExempt zeroes ALL tax;
 *  - rounding per line and once per aggregate, exactly like the server.
 *
 * Known preview gap (shared with web): regulated products also get a per-category tax server-side from
 * tracked-category rates the builder does not pass, so the preview may under-show for those lines.
 */

export interface InvoiceTotalsLine {
  unitPrice: number;
  qty: number;
  boxes?: number | null;
  pieces?: number | null;
  unitsPerBox?: number | null;
  /** Flat dollars off this line (not a percent). */
  discount?: number;
  /** Tax FRACTION for this line (0.08 = 8%), applied to the post-discount subtotal. */
  taxRate?: number;
  /** BUY_N_GET_M: whole free selling units, subtracted BEFORE pricing (exact —
   *  never a rounded net unit price). 0/absent for every other line. */
  freeUnits?: number;
}

export interface InvoiceTotals {
  subtotal: number;
  taxTotal: number;
  discount: number;
  shippingFee: number;
  total: number;
  /** Any line whose discount exceeds its subtotal — the server rejects these. */
  hasNegativeLine: boolean;
}

export function computeInvoiceTotals(input: {
  lines: InvoiceTotalsLine[];
  discount?: number;
  shippingFee?: number;
  isTaxExempt?: boolean;
  /** SA-1141: where the invoice discount sits relative to tax. Required, never defaulted. */
  discountBase: DiscountTaxBase;
}): InvoiceTotals {
  const discount = input.discount ?? 0;
  const shippingFee = input.shippingFee ?? 0;
  const t = sharedInvoiceTotals(
    input.lines.map((line) => ({
      unitPrice: line.unitPrice,
      qty: line.qty,
      boxes: line.boxes ?? null,
      pieces: line.pieces ?? null,
      unitsPerBox: line.unitsPerBox ?? null,
      freeUnits: line.freeUnits ?? 0,
      discount: line.discount ?? 0,
      // Each line carries its own rate (0 = untaxed), so no invoice-level rate is passed.
      taxRate: line.taxRate ?? 0,
    })),
    {
      discount,
      shipping: shippingFee,
      isTaxExempt: input.isTaxExempt === true,
      discountBase: input.discountBase,
    },
  );
  return {
    subtotal: t.subtotal,
    taxTotal: t.tax,
    discount,
    shippingFee,
    total: t.total,
    hasNegativeLine: t.lineTotals.some((lineTotal) => lineTotal < 0),
  };
}

/**
 * BUY_N_GET_M free units for a line the operator is EDITING, rescaled to the
 * quantity now on screen. Mirrors web's invoice edit page (and the order engine's
 * `rescaleBogoFreeUnits` fallback): the snapshot was earned at `baseUnits` whole
 * selling units, so a shrunk line earns proportionally fewer and a grown one never
 * earns MORE than was already agreed. Capped at units − 1 — the buyer always pays
 * the N in every (N + M), so no edit can make a line entirely free. Loose pieces
 * never count: a boxed line's units are its BOXES.
 */
export function editedLineFreeUnits(line: {
  promoFreeUnits?: number | null;
  /** Whole selling units the snapshot was earned at (defaults to the line's own). */
  promoBaseUnits?: number | null;
  boxes?: number | null;
  qty: number;
}): number {
  const stored = Math.max(0, Math.trunc(Number(line.promoFreeUnits ?? 0) || 0));
  if (stored <= 0) return 0;
  const units = Math.trunc(Number(line.boxes != null ? line.boxes : line.qty) || 0);
  if (units <= 0) return 0;
  const base = Math.max(0, Math.trunc(Number(line.promoBaseUnits ?? units) || 0));
  const earned = base > 0 ? Math.floor((stored * units) / base) : stored;
  return Math.min(stored, earned, units - 1);
}

// ─── DTO serialisation ────────────────────────────────────────────────────────

export interface BuilderInvoiceLine {
  description: string;
  productId?: string | null;
  qty: number;
  unitPrice: number;
  boxes?: number | null;
  pieces?: number | null;
  /** unitsPerBox gates whether a boxes/pieces split is sent at all (web rule). */
  unitsPerBox?: number | null;
  discount?: number;
  /** UI toggle; serialised as `taxRate: taxable ? rate : 0` exactly like web
   *  (apps/web/app/(dashboard)/invoices/new/page.tsx:992). */
  taxable?: boolean;
  notes?: string;
  /** BUY_N_GET_M snapshot carried from the order line — see InvoiceTotalsLine. */
  promoFreeUnits?: number;
}

/**
 * One builder line → the POST/PATCH /invoices item shape. The API's global
 * ValidationPipe runs whitelist+forbidNonWhitelisted, so ONLY CreateInvoiceItemDto
 * fields may appear (`taxable`/`unitsPerBox` must never leak onto the wire).
 *
 * `taxRateFraction` is the tenant rate as a FRACTION (settings.taxRate / 100).
 */
export function invoiceLineDto(
  line: BuilderInvoiceLine,
  taxRateFraction: number,
): CreateInvoiceItem {
  const upb = Number(line.unitsPerBox ?? 0);
  const notes = line.notes?.trim();
  return {
    description: line.description,
    ...(line.productId ? { productId: line.productId } : {}),
    qty: line.qty,
    unitPrice: line.unitPrice,
    // Row 708: the split travels for every boxed line, product or not (web #3564). An edit re-splits a stored
    // row from it, so a bare qty would rewrite the line; create ignores a productless split.
    ...(upb > 1 && line.boxes != null ? { boxes: line.boxes } : {}),
    ...(upb > 1 && line.pieces != null ? { pieces: line.pieces } : {}),
    ...(line.discount && line.discount > 0 ? { discount: line.discount } : {}),
    // MONEY: the PATCH path replaces every line, so the BOGO snapshot must travel
    // or an agreed 12-boxes-2-free line re-prices from $350 to $420 on save.
    ...(line.promoFreeUnits && line.promoFreeUnits > 0
      ? { promoFreeUnits: Math.trunc(line.promoFreeUnits) }
      : {}),
    taxRate: line.taxable ? taxRateFraction : 0,
    ...(notes ? { notes } : {}),
  };
}
