import { unitWords, type SellLevel, type UnitWords } from "@routeflow/pricing";
import type { PriceType } from "@/lib/api/orders";
import { displayProductName } from "@/lib/product-display";

export type { SellLevel };
import {
  scanCodeIsShared,
  scanLevelForHit,
  scanLevelsForHit,
} from "../_components/scan/useScanCodeHandler";
export { scanCodeIsShared, scanLevelForHit };

/** addProduct's (level, explicit bump level) for a scanned hit. */
export function scanArgsForHit(code: string, p: any): [SellLevel, SellLevel | undefined] {
  return [scanLevelForHit(code, p), explicitBumpLevel(code, p)];
}

/** SA-580c: only a DISTINCT BOX code (levels == [BOX]) is an explicit case scan; shared == tap. */
export function explicitBumpLevel(code: string, product: any): SellLevel | undefined {
  const levels = scanLevelsForHit(code, product);
  return levels.length === 1 && levels[0] === "BOX" ? "BOX" : undefined;
}

// #2717 M4a-1 (SA-580 R1/R4): scan-level line helpers, extracted from page.tsx (size ratchet).

/** A UNIT code on a boxed product (upb > 1) is ONE loose piece; otherwise a case / today's +1. */
export function isUnitScanOnBoxed(p: any, level: SellLevel): boolean {
  return level === "UNIT" && Number(p.unitsPerBox ?? 0) > 1;
}

/**
 * Bump an existing line for a scan. A split line counts PIECES (qty = boxes * upb + pieces); a
 * plain boxed line counts SELLING UNITS (cases). A UNIT scan switches the line to the split form
 * so the loose piece is never hidden. A split line with no loose pieces is a count of boxes, so
 * anything but a UNIT scan adds a whole box (W-2776), unless it is sold by the Piece (`derivedBase`,
 * which counts pieces); with loose pieces a tap (`scanLevel`
 * undefined) still adds one piece, and only an EXPLICIT scan level BOX adds a box.
 */
export function bumpLineForScan<
  T extends {
    qty: number;
    unitsPerBox?: any;
    unitLabel?: any;
    boxSplit?: boolean;
    derivedBase?: string;
  },
>(it: T, unitScan: boolean, scanLevel?: SellLevel): T {
  const lineUpb = Number(it.unitsPerBox ?? 0);
  const boxedLine = lineUpb > 1 && it.unitLabel == null;
  if (!boxedLine) return { ...it, qty: it.qty + 1 };
  if (unitScan) {
    return it.boxSplit
      ? { ...it, qty: it.qty + 1 }
      : { ...it, qty: it.qty * lineUpb + 1, boxSplit: true };
  }
  return it.boxSplit && (scanLevel === "BOX" || (!it.derivedBase && it.qty % lineUpb === 0))
    ? { ...it, qty: it.qty + lineUpb }
    : { ...it, qty: it.qty + 1 };
}

/** "1 box + 0 pcs", "2 boxes + 1 pc" — the count word agrees with its number. */
export function splitLineHintText(qty: number, upb: number, w: UnitWords = unitWords()): string {
  const packs = Math.floor(qty / upb);
  const rest = qty % upb;
  return `${packs} ${w.packFor(packs)} + ${rest} ${w.baseShortFor(rest)}`;
}

/** No hidden quantity (SA-580): a split line counts PIECES, so say cases + loose. */
export function SplitLineHint({ item }: { item: any }) {
  const w = unitWords(item);
  const upb = Number(item.unitsPerBox ?? 0);
  if (!(item.boxSplit && upb > 1 && item.unitLabel == null)) return null;
  return (
    <span
      data-testid="edit-line-split"
      className="text-[11px] normal-case tracking-normal text-navy/60"
    >
      {w.base.short.other} = {splitLineHintText(item.qty, upb, w)}
    </span>
  );
}

/** The new order line the add-product flow appends (moved verbatim out of page.tsx). */
export function buildNewLine(
  p: any,
  o: {
    newId: string;
    startPrice: number;
    base: number;
    unitScan: boolean;
    special: boolean;
    /** A picker tap / shared-code scan: the line starts on the product's default selling unit. */
    startOnDefaultUnit?: boolean;
  },
) {
  const { newId, startPrice, base, unitScan } = o;
  const priceType: PriceType = o.special ? "SPECIAL" : "STANDARD";
  return {
    id: newId,
    isNew: true,
    originalProductId: p.id,
    // "<Parent> - <Variant>" for a variant (its own `name` is just the flavor).
    originalProductName: displayProductName(p),
    originalQty: 1,
    productId: p.id,
    productName: displayProductName(p),
    qty: 1,
    // A UNIT scan on a boxed product is ONE loose piece: the split form (qty = pieces).
    ...(unitScan ? { boxSplit: true } : {}),
    unitPrice: startPrice,
    basePrice: base,
    // B1423: the catalog list price in the unit this line sells by. A loose piece off a boxed product is priced per
    // piece while the catalog price is per box, so it has none.
    listReference: unitScan ? null : Number(p.pricePerUnit ?? 0) || null,
    originalListReference: unitScan ? null : Number(p.pricePerUnit ?? 0) || null,
    originalUnitPrice: startPrice,
    originalBasePrice: base,
    // Carry the case size so a later substitution re-denominates this
    // line's selling-unit qty correctly (boxSplit stays unset for a plain
    // new line — it still bills in selling units and sends no split).
    unitsPerBox: p.unitsPerBox == null ? null : Number(p.unitsPerBox),
    originalUnitsPerBox: p.unitsPerBox == null ? null : Number(p.unitsPerBox),
    cancelled: false,
    // units_v1: OrderLineUnitPicker's required fields (pack unit label + price type).
    unit: p.unit ?? "",
    // Undo after a Substitute restores the line's own word (restoredUnitWords). A new line has no pack word or picked
    // unit to restore, so those come back unset, as they started; the selling word needs its own copy.
    originalUnit: p.unit ?? "",
    priceType,
    ...(o.startOnDefaultUnit ? { startOnDefaultUnit: true } : {}),
  };
}
