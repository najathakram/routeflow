import { totalsProduct, type TotalsProduct } from "@/lib/totals-product";
import {
  customerLinePrice,
  normalizeBoxesPieces,
  type CustomerLayerUnit,
  type CustomerLinePrice,
  type SellLevel,
} from "@routeflow/pricing";
import { displayProductName } from "@/lib/product-display";
import type { PriceOverride } from "@/lib/counter-price-edit";
import { mergePieceIntoLine, mergeQtyIntoLine, newLineQtyForLevel } from "./add-line-merge";
import { COUNTER_MAX_LINE_QTY } from "./counter-sale-line-edit";

/**
 * Pure line logic of the counter-sale till (B1208): what a scan lands on the cart, and the box/piece stepper.
 * Mirrors Create Order: the LEVEL of the scanned code decides the line (a UNIT code on a case-packed product is one
 * loose piece, never a hidden case); money is never derived here (the screen prices through cartTotals, which goes
 * through @routeflow/pricing's computeLineSubtotal).
 */
export interface SaleLine {
  tempId: string;
  productId: string;
  name: string;
  unitPrice: number;
  qty: number;
  unitsPerBox?: number;
  /**
   * SA-934 A-1: the product's own pack and base words, snapshotted when the line was added (display only: `toSaleItem`
   * names its fields, so the request does not change). Absent on a line held before this: the row prints Box / pcs.
   */
  packLabel?: string | null;
  baseLabel?: string | null;
  /** W-2719: for "Total by product" only; a line held before this has none, and the block hides. */
  product?: TotalsProduct;
  boxes?: number;
  pieces?: number;
  /** POS-3: an optional per-line note (max NOTE_MAX); sent as the wire item's `note`. */
  note?: string;
  /**
   * B1210: the product snapshot taken when the line was added, so "Ship this order instead" can park the line without a
   * second lookup. `unitPrice` is the TIER price the clerk saw; `listPrice` is the catalogue price. Absent on a line held
   * before this existed (the hand-off falls back to `unitPrice` / "each" / STANDARD).
   */
  listPrice?: number;
  unit?: string;
  priceType?: CustomerLinePrice["priceType"];
  /**
   * S19b: set ONLY while the customer's price layer prices this line (flag on): the layer's `isSpecial`, which the edit-reason
   * gate reads in place of the tier. Absent otherwise, so the gate keeps master's tier rule.
   */
  special?: boolean;
  /** SA-1068: set ONLY while the line sits at the customer's remembered above-list price (the till says "Last price"). */
  remembered?: true;
  category?: string;
  /** The product's regulated category when the line was added: the estimate adds its levy (excise / deposit). */
  trackedCategoryId?: string | null;
  /** POS-2: the product's tier columns when the line was added, so a customer pick can re-price it (display only). */
  tierPrices?: {
    pricePerUnit?: unknown;
    priceTier2?: unknown;
    priceTier3?: unknown;
    priceTier4?: unknown;
    priceTier5?: unknown;
  };
  /** The clerk priced this line by hand: a customer pick never overwrites its net price (POS-5 sets it). Default false. */
  priceEdited?: boolean;
  /**
   * POS-5: present only on an edited line. `unitPrice` is then the NET price the sale is rung at, `tierPrice` the
   * system price for this customer (the struck "was" figure) and `override` what the clerk chose. Absent on every
   * other line, which is byte-identical to what the till sent before.
   */
  tierPrice?: number;
  override?: PriceOverride;
}

/**
 * Adds `n` of the scanned product. A repeat merges (a UNIT scan on a boxed product adds loose pieces, rolled into
 * boxes; anything else adds whole selling units); a new line starts at the level the code carried.
 */
export function addScannedProduct(
  prev: SaleLine[],
  product: any,
  level: SellLevel,
  n: number,
  tier: number,
  /** S19b: the customer's price layer for this product (flag on); omitted = master's tier price. */
  layer?: readonly CustomerLayerUnit[],
  /** SA-1068: the customer's remembered price for this product (the server's sticky upsell); omitted = none. */
  remembered?: number | null,
): SaleLine[] {
  const upb = product.unitsPerBox ? Number(product.unitsPerBox) : undefined;
  const unitScan = level === "UNIT" && (upb ?? 0) > 1;
  const idx = prev.findIndex((l) => l.productId === product.id);
  if (idx >= 0) {
    const merged = unitScan ? mergePieceIntoLine(prev[idx], n) : mergeQtyIntoLine(prev[idx], n);
    // a line holds at most COUNTER_MAX_LINE_QTY pieces (the server's cap): a scan past it leaves the cart as it was
    if (merged.qty > COUNTER_MAX_LINE_QTY) return prev;
    return prev.map((l, i) => (i === idx ? merged : l));
  }
  // A UNIT multiplier at or over the pack size (x30 on a 24-pack) rolls into boxes: 1 box + 6 pcs, never 0 boxes + 30 pcs.
  const lp = customerLinePrice({ product, tier, layer, remembered });
  const born = newLineQtyForLevel(upb, level, n);
  if (born.qty > COUNTER_MAX_LINE_QTY) return prev;
  const qty = unitScan && upb ? normalizeBoxesPieces({ qty: born.qty, unitsPerBox: upb }) : null;
  return [
    ...prev,
    {
      tempId: `${product.id}-${prev.length}`,
      productId: product.id,
      name: displayProductName(product),
      product: totalsProduct(product),
      unitPrice: lp.price,
      unitsPerBox: upb,
      ...(product.packLabel ? { packLabel: String(product.packLabel) } : {}),
      ...(product.baseUnitLabel ? { baseLabel: String(product.baseUnitLabel) } : {}),
      listPrice: Number(product.pricePerUnit ?? 0),
      unit: product.unit ?? "each",
      priceType: lp.priceType,
      ...(lp.layered ? { special: lp.isSpecial } : {}),
      ...(lp.remembered ? { remembered: true as const } : {}),
      ...(product.category ? { category: String(product.category) } : {}),
      ...(product.trackedCategoryId
        ? { trackedCategoryId: String(product.trackedCategoryId) }
        : {}),
      tierPrices: {
        pricePerUnit: product.pricePerUnit,
        priceTier2: product.priceTier2,
        priceTier3: product.priceTier3,
        priceTier4: product.priceTier4,
        priceTier5: product.priceTier5,
      },
      ...(qty ? { qty: qty.qty, boxes: qty.boxes ?? 0, pieces: qty.pieces ?? 0 } : born),
    },
  ];
}

export type StepUnit = "box" | "piece";

/**
 * The till stepper. A boxed line (unitsPerBox > 1) steps by a whole box or one loose piece and re-splits through
 * `normalizeBoxesPieces` (24 pieces roll into a box; a box step down never goes below one piece in total). A plain
 * line steps its quantity. A step that would leave nothing returns the SAME line (the x button removes a line).
 */
export function stepLine(l: SaleLine, unit: StepUnit, dir: 1 | -1): SaleLine {
  const upb = l.unitsPerBox ?? 0;
  if (upb > 1) {
    const total = (l.boxes ?? 0) * upb + (l.pieces ?? 0) + dir * (unit === "box" ? upb : 1);
    if (total < 1 || total > COUNTER_MAX_LINE_QTY) return l;
    const norm = normalizeBoxesPieces({ qty: total, unitsPerBox: upb });
    return { ...l, boxes: norm.boxes ?? 0, pieces: norm.pieces ?? 0, qty: norm.qty };
  }
  const next = mergeQtyIntoLine(l, dir);
  return next.qty < 1 || next.qty > COUNTER_MAX_LINE_QTY ? l : next;
}
