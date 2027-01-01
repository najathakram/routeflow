import { decideStaffOverride } from "@routeflow/pricing";

/** The order-builder line fields the one staff-override rule reads. */
export interface OverridableLine {
  productName: string;
  listPrice: number;
  /** The customer's tier (special) price — set only on a special-tier line. */
  specialPrice?: number;
  discountedPrice?: number;
  overrideReason?: string;
  isUnlisted?: boolean;
}

const decide = (li: OverridableLine, price: number) =>
  decideStaffOverride({
    overridePrice: price,
    // A new line's baseline is the customer's tier price: the special price, else list (tier 1).
    baselinePrice: li.specialPrice ?? li.listPrice,
    listPrice: li.listPrice,
    isSpecialTier: li.specialPrice != null,
  });

/**
 * #2696(c) — what a typed price does to a new order line, by @routeflow/pricing's
 * decideStaffOverride (the server's own rule A): within ½¢ of the tier price it is no override (the
 * line keeps its special / list price); otherwise DISCOUNTED below list, MANUAL at or above.
 *
 * SA-1068 M18: `memoryMayBook` means sending nothing could book a remembered price instead, so a typed price at the tier
 * is still sent and the server books it. The caller says so when the line has a memory, or when memories are unknown.
 */
export function applyTypedPrice<T extends OverridableLine>(
  li: T,
  typed: number,
  opts?: { memoryMayBook?: boolean },
): T & { unitPrice: number; priceType: "STANDARD" | "SPECIAL" | "DISCOUNTED" | "MANUAL" } {
  const d = decide(li, Math.max(0, typed));
  const overridden = d.priceType === "DISCOUNTED" || d.priceType === "MANUAL";
  if (!overridden && opts?.memoryMayBook && !li.isUnlisted) {
    const price = Math.max(0, typed);
    return {
      ...li,
      discountedPrice: price,
      unitPrice: d.unitPrice,
      priceType: price < li.listPrice ? "DISCOUNTED" : "MANUAL",
    };
  }
  return {
    ...li,
    discountedPrice: overridden ? Math.max(0, typed) : undefined,
    unitPrice: d.unitPrice,
    priceType: d.priceType,
  };
}

/** W-3487: whom, which unit and what a person's price was set for; it stops matching once one of them changes. */
export const typedMark = (li: { unitLabel?: string; unitPrice: number }, customerId?: string) =>
  [customerId, li.unitLabel, li.unitPrice].join();

/** The price a person set, today's own price included: the order sends it, the merge question names it. */
export const typedPriceOf = (
  li: Parameters<typeof typedMark>[0] & {
    priceType: string;
    discountedPrice?: number;
    typedMark?: string;
  },
  customerId?: string,
) =>
  (li.priceType === "DISCOUNTED" || li.priceType === "MANUAL") && li.discountedPrice != null
    ? li.discountedPrice
    : li.typedMark === typedMark(li, customerId)
      ? li.unitPrice
      : undefined;
