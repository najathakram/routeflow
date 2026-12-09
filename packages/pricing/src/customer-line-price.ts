import { isSpecialPrice } from "./customer-unit-price";
import { isSpecialTier, isStickyUpsell, roundMoney } from "./pricing";
import { getTierPrice } from "./tier-pricing";
import { namesBase, namesPack, packFactorOf, type LadderProduct } from "./unit-levels";

// S19b A0 (SA-811a, SA-813): the ONE pure function every client and server reader calls to price a line for a customer.
// The server's price-layer endpoint returns billing's own resolved rows (`customerPricing().layer`); this picks the row for a
// line and applies the SAME classification billing does. With no row it returns master's numbers exactly, so a flag-off
// site (no layer) is unchanged. Clients evaluate no ladder.

/** One unit of a product in the customer layer, exactly as the price-layer endpoint serves it (packages/types structural twin). */
export interface CustomerLayerUnit {
  /** A unit ref: "pack" | "base" | a ProductUnit id. */
  ref: string;
  /** The unit's label; null = the pack. */
  label: string | null;
  /** Dollars, rounded once. */
  price: number;
  /** The unit's Retail ladder price (the strikethrough / `originalPrice` base). */
  listPrice: number;
  source: "customer" | "customer-shape";
  /** SA-811a R2: above the unit's Retail ladder price, so MANUAL and never promoted. */
  aboveList: boolean;
}

export interface CustomerLinePrice {
  /** What the line pre-fills / shows / is judged against. */
  price: number;
  /**
   * `originalPrice` / the strikethrough base: the unit's own list. With no layer row it is known only for the pack (master's
   * `pricePerUnit`); a unit line has no list here, so null (never the pack's list struck through a Case).
   */
  listPrice: number | null;
  /** Feeds `decideStaffOverride.isSpecialTier`. */
  isSpecial: boolean;
  priceType: "STANDARD" | "SPECIAL" | "MANUAL";
  /** True = came from the customer layer (skip the last-given pre-fill, SA-811a R3). */
  layered: boolean;
  /** SA-1068: true only when the price is the customer's remembered above-list price (a sticky upsell); absent otherwise. */
  remembered?: true;
}

const norm = (s: string) => s.trim().toLowerCase();

const isPackLabel = (product: LadderProduct, unitLabel?: string | null): boolean => {
  const label = (unitLabel ?? "").trim();
  return (
    !label ||
    (!namesBase(product, label) && namesPack(product, label)) ||
    (namesBase(product, label) && packFactorOf(product) === 1)
  );
};

/**
 * The layer row a unit label names, through the core's own label-to-level rules (SA-813 M2), never a raw string compare:
 * blank or a name of the pack = the pack row (label null); the base label or "Piece" = the "base" row (or the pack row of a
 * one-piece pack); otherwise the named unit, exact first and then case-insensitively (`resolveLadderLevel`'s order). An
 * unknown or renamed label has no row, as the server's `layer()` returns null for it.
 */
export function layerRowForLabel(
  product: LadderProduct,
  layer: readonly CustomerLayerUnit[],
  unitLabel?: string | null,
): CustomerLayerUnit | undefined {
  const label = (unitLabel ?? "").trim();
  const packRow = layer.find((r) => r.label == null);
  if (!label) return packRow;
  if (namesBase(product, label)) {
    return (
      layer.find((r) => r.ref === "base") ?? (packFactorOf(product) === 1 ? packRow : undefined)
    );
  }
  if (namesPack(product, label)) return packRow;
  // every labelled row (a legacy factor-1 unit named "Each" is a "base" row with its own label), in ladder order
  const named = layer.filter((r) => r.label != null);
  return (
    named.find((r) => r.label === label) ??
    named.find((r) => norm(r.label as string) === norm(label))
  );
}

export function customerLinePrice(i: {
  /** The product's tier columns (`pricePerUnit`, `priceTier2..5`) and labels, as today. */
  product: Record<string, unknown>;
  /** `customerTierFor(cpTier, customerTier)` flag-on; master's chain flag-off. */
  tier: number;
  /** `response.products[productId]`; undefined flag-off or with no layer. */
  layer?: readonly CustomerLayerUnit[] | null;
  /** null/undefined = the pack. */
  unitLabel?: string | null;
  /** Unit lines: the caller's unit-levels price (master); the pack omits it. */
  tierPrice?: number;
  /**
   * SA-1068: the customer's remembered price for this product (`loadCustomerPriceHistory`). Used ONLY for the pack, ONLY with
   * no layer row, and ONLY when it is a sticky upsell (`isStickyUpsell`): the server books it, so the display shows it.
   * Omitted, every other caller is unchanged.
   */
  remembered?: number | null;
}): CustomerLinePrice {
  const row = i.layer
    ? layerRowForLabel(i.product as unknown as LadderProduct, i.layer, i.unitLabel)
    : undefined;
  if (row) {
    const isSpecial = isSpecialPrice(i.tier, row.listPrice, row.price);
    return {
      price: row.price,
      listPrice: row.listPrice,
      isSpecial,
      priceType: row.aboveList ? "MANUAL" : isSpecial ? "SPECIAL" : "STANDARD",
      layered: true,
    };
  }
  if (
    isPackLabel(i.product as unknown as LadderProduct, i.unitLabel) &&
    isStickyUpsell(i.remembered, Number(i.product.pricePerUnit))
  ) {
    return {
      price: roundMoney(Number(i.remembered)),
      listPrice: Number(i.product.pricePerUnit),
      isSpecial: false,
      priceType: "MANUAL",
      layered: false,
      remembered: true,
    };
  }
  const isSpecial = isSpecialTier(i.tier);
  return {
    price: i.tierPrice ?? getTierPrice(i.product, i.tier),
    listPrice: isPackLabel(i.product as unknown as LadderProduct, i.unitLabel)
      ? Number(i.product.pricePerUnit)
      : null,
    isSpecial,
    priceType: isSpecial ? "SPECIAL" : "STANDARD",
    layered: false,
  };
}

/** The customer's remembered price for a product, as `/orders/price-history` serves it. */
export interface LastGivenHistory {
  lastPrice: number;
  stickyPrice?: number | null;
}

export interface LastGivenStart {
  unitPrice: number;
  priceType: "DISCOUNTED" | "MANUAL";
  basis: "last-discount" | "last-upsell" | "memory";
  /** False for `memory`: the server books that figure itself, so a client that sends a price would book something else. */
  sendsPrice: boolean;
}

/**
 * W-1870: the ONE start rule for a line's remembered price (moved verbatim from order create). `linePrice` is the line's
 * resolved price (`customerLinePrice`, called without `remembered`); `memory` is the price the server books from a sticky
 * upsell when no last-price start applies (order create's `memoryOf`). A SPECIAL or layered price is permanent: it never
 * starts from history. Returns null when nothing starts.
 */
export function lastGivenStart(i: {
  linePrice: CustomerLinePrice;
  listPrice: number;
  hist?: LastGivenHistory | null;
  memory?: number | null;
  /** A unit (non-pack) line never starts from memory. */
  unitLine?: boolean;
  /** W-1871: the remembered row's pack and the product's pack; a KNOWN mismatch (`packsConflict`) starts nothing. */
  rowUnitsPerBox?: number | null;
  productUnitsPerBox?: number | null;
}): LastGivenStart | null {
  if (i.unitLine || packsConflict(i.rowUnitsPerBox, i.productUnitsPerBox)) return null;
  const permanentPrice = i.linePrice.priceType === "SPECIAL" || i.linePrice.layered;
  const hist = i.hist ?? undefined;
  const hasDiscount = !permanentPrice && hist != null && hist.lastPrice < i.linePrice.price;
  const hasUpsell = !permanentPrice && isStickyUpsell(hist?.stickyPrice, i.listPrice);
  if (hasDiscount || hasUpsell) {
    return {
      unitPrice: hist!.lastPrice,
      priceType: hasUpsell ? "MANUAL" : "DISCOUNTED",
      basis: hasUpsell ? "last-upsell" : "last-discount",
      sendsPrice: true,
    };
  }
  if (i.memory != null) {
    return { unitPrice: i.memory, priceType: "MANUAL", basis: "memory", sendsPrice: false };
  }
  return null;
}

/** A pack size as a comparable number: null and 1 are the loose pack; absent, non-integer or below 1 is unknown (null here). */
function packKey(v: number | null | undefined): number | null {
  if (v === undefined) return null;
  if (v === null) return 1;
  return Number.isInteger(v) && v >= 1 ? v : null;
}

/**
 * W-1871: a remembered price from an OLD pack size. True only when BOTH packs are known and differ (null and 1 are the
 * same loose pack). A row pack that is null or unknown, or an unknown product pack, is no conflict: order create keeps
 * today's behaviour there (lead ruling 2026-12-08). `invoiceLineStart` stays stricter and fails closed.
 */
export function packsConflict(
  rowUnitsPerBox: number | null | undefined,
  productUnitsPerBox: number | null | undefined,
): boolean {
  if (rowUnitsPerBox == null) return false;
  const row = packKey(rowUnitsPerBox);
  const prod = packKey(productUnitsPerBox);
  return row != null && prod != null && row !== prod;
}

/**
 * W-1870: the invoice entry point. Same rule, but a start must be sendable and provable: the memory basis is refused, a unit
 * line is refused, and the remembered row's pack must equal the product's pack (`rowUnitsPerBox` is the row's snapshot,
 * `lastUnitsPerBox`). An unknown pack on either side never starts.
 */
export function invoiceLineStart(i: {
  linePrice: CustomerLinePrice;
  listPrice: number;
  hist?: LastGivenHistory | null;
  memory?: number | null;
  unitLine: boolean;
  rowUnitsPerBox: number | null | undefined;
  productUnitsPerBox: number | null | undefined;
}): LastGivenStart | null {
  // R-2658 N1: only a plain STANDARD price may be replaced; a remembered (MANUAL) or any other basis never starts.
  if (i.linePrice.priceType !== "STANDARD" || i.linePrice.layered || i.linePrice.remembered) {
    return null;
  }
  const row = packKey(i.rowUnitsPerBox);
  const prod = packKey(i.productUnitsPerBox);
  if (row == null || prod == null || row !== prod) return null;
  const start = lastGivenStart(i);
  return start && start.sendsPrice ? start : null;
}

/**
 * SA-813 M1/M3: what a client may do with the price-layer read. While the layer is pending or failed (flag on) a line's price is
 * UNCONFIRMED: show "Checking this customer's prices…" (failed: "Couldn't load this customer's prices. Retry"), never a final
 * tier price, and keep Create/Save/Send disabled until `ready`. A product absent from an INCOMPLETE response is not ready
 * either (`lineReady`). Flag off: nothing to wait for, `ready` is true and no request was made.
 */
export interface PriceLayerStatus {
  /** The flag is on and a customer is chosen: the layer is being read. */
  enabled: boolean;
  /** Prices may be confirmed (flag off, or the layer read succeeded). */
  ready: boolean;
  pending: boolean;
  failed: boolean;
  /** The response was complete (false = past the row cap; see `lineReady`). */
  complete: boolean;
  /** Is THIS product's price confirmed? An absent product in an incomplete response is not. */
  lineReady(productId: string | null | undefined): boolean;
}

export function priceLayerStatus(i: {
  enabled: boolean;
  isPending: boolean;
  isError: boolean;
  /** The query is fetching NOW (a mount refetch over cached data included): cached data must not confirm a price. */
  isFetching?: boolean;
  data?: { complete: boolean; products: Record<string, readonly CustomerLayerUnit[]> } | null;
}): PriceLayerStatus {
  if (!i.enabled) {
    return {
      enabled: false,
      ready: true,
      pending: false,
      failed: false,
      complete: true,
      lineReady: () => true,
    };
  }
  const failed = i.isError;
  const ready = !failed && !!i.data && !i.isPending && !i.isFetching;
  const complete = !!i.data && i.data.complete;
  return {
    enabled: true,
    ready,
    pending: !failed && (!i.data || !!i.isFetching),
    failed,
    complete,
    lineReady: (productId) =>
      ready &&
      // an unlisted line has no product to price: only a LISTED product absent from an incomplete response is unconfirmed
      (complete || !productId || Object.prototype.hasOwnProperty.call(i.data!.products, productId)),
  };
}
