import * as React from "react";
import {
  customerLinePrice,
  familySizeKey,
  productFamily,
  type CustomerLayerUnit,
} from "@routeflow/pricing";
import { isPendingDefaultUnit } from "@/lib/default-unit-line";
import {
  STAYS,
  familyPriceWriters,
  familySizeWord,
  useFamilyPriceOffer,
  type FamilyLine,
} from "@/lib/hooks/useFamilyPriceOffer";
import { ladderProductOf } from "@/lib/order-line-unit";
import { scheduleScannerRefocus } from "@/lib/refocus-scanner";
import type { TotalsProduct } from "@/lib/totals-product";

/** W-3659: New order's lines and writers for the family price. */

type OrderLine = Parameters<typeof isPendingDefaultUnit>[0] &
  Parameters<typeof ladderProductOf>[0] & {
    tempId: string;
    productId: string;
    productName: string;
    product?: TotalsProduct;
    unitPrice: number;
    discountedPrice?: number;
    typedMark?: string;
    priceType: string;
    overrideReason?: string;
    systemPrefill?: boolean;
    prefillCustomerId?: string;
    startOnDefaultUnit?: boolean;
    unitLabel?: string;
    unitFactor?: number;
  };

/** What Undo puts back. */
const PRICE_FIELDS = [
  "unitPrice",
  "discountedPrice",
  "typedMark",
  "priceType",
  "overrideReason",
  "systemPrefill",
  "prefillCustomerId",
  "startOnDefaultUnit",
] as const;

export function useNewOrderFamilyPrice<T extends OrderLine>({
  lineItems,
  setLineItems,
  hold,
  customerId,
  tierOverrides,
  layerOf,
  withPrice,
  searchRef,
}: {
  lineItems: T[];
  setLineItems: React.Dispatch<React.SetStateAction<T[]>>;
  /**
   * No price right, or the customer's prices are unread: who is special is unknown. The remembered
   * prices count too: an Undo must not bring back a price from before they arrived.
   */
  hold: boolean;
  customerId: string | undefined;
  tierOverrides: Map<string, number | null>;
  layerOf: (productId: string) => readonly CustomerLayerUnit[] | undefined;
  /** The window's one writer of a typed price; null clears it. */
  withPrice: (li: T, price: number | null) => T;
  /** The product search; the scan screen has none, there the cursor goes to the sentence. */
  searchRef?: React.RefObject<HTMLInputElement | null>;
}) {
  // the customer's price for the line's OWN unit
  const agreed = (li: T) =>
    tierOverrides.get(li.productId) != null ||
    customerLinePrice({
      product: ladderProductOf(li) as unknown as Record<string, unknown>,
      tier: 1,
      layer: layerOf(li.productId),
      unitLabel: li.unitLabel,
    }).layered;

  const lineOf = (li: T): FamilyLine<T> => {
    const family = productFamily(li.product);
    const size = familySizeKey(li);
    const waits = isPendingDefaultUnit(li);
    return {
      key: li.tempId,
      productId: li.productId || undefined,
      family: family?.key,
      size,
      price: li.unitPrice,
      list: li.listPrice,
      // the customer's last price, filled in by the window, is nobody's typed price
      typed: li.discountedPrice != null && !li.systemPrefill && !li.prefillCustomerId,
      special: !!li.productId && agreed(li),
      locked: waits,
      stays: waits ? STAYS.waiting : size ? undefined : STAYS.noSize,
      name: li.product?.name ?? li.productName,
      familyName: family?.name,
      sizeWord: familySizeWord(li.unitLabel, li.product, li.unitsPerBox ?? 1),
      item: li,
    };
  };

  return useFamilyPriceOffer<T>({
    lines: lineItems.map(lineOf),
    hold,
    customerId,
    toScan: searchRef
      ? (now) => {
          if (now) searchRef.current?.focus();
          else scheduleScannerRefocus(searchRef, 50, { preventScroll: true });
        }
      : undefined,
    write: familyPriceWriters<T>({
      setLines: setLineItems,
      keyOf: (li) => li.tempId,
      withPrice: (li, price) => withPrice(li, Number.isNaN(price) ? null : price),
      priceFields: PRICE_FIELDS,
    }),
  });
}
