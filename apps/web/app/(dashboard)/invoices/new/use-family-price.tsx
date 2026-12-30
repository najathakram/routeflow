import * as React from "react";
import { familySizeKey, productFamily } from "@routeflow/pricing";
import type { Customer, CustomerPrice } from "@/lib/api/customers";
import { usePriceEditAllowed } from "@/lib/api/my-permissions";
import { isPendingDefaultUnit } from "@/lib/default-unit-line";
import {
  STAYS,
  familySizeWord,
  useFamilyPriceOffer,
  type FamilyLine,
} from "@/lib/hooks/useFamilyPriceOffer";
import type { LineItemState } from "./_components/use-sale-submit";
import { hasPackSnapshot, toUnitLine, withTypedPrice } from "./invoice-line-unit-adapter";

/** W-3138: New sale's lines and writers for the family price. */

type Goods = LineItemState & { product?: any };
/** Undo puts back exactly these; the quantity stays. */
const PRICE_FIELDS = [
  "unitPrice",
  "priceEdited",
  "priceType",
  "startedFrom",
  "isSpecialPrice",
  "overrideReason",
  "startOnDefaultUnit",
  "pendingTaps",
] as const;

export function useFamilyPrice({
  goods,
  setItems,
  customer,
  customerPricesData,
  layerLineFor,
  layerLevelLine,
  priceLayer,
  pricingGate,
  toScan,
}: {
  goods: Goods[];
  setItems: React.Dispatch<React.SetStateAction<LineItemState[]>>;
  customer: Customer | null;
  customerPricesData: unknown;
  layerLineFor: (product: any) => unknown;
  layerLevelLine: (line: LineItemState, unitLabel: string) => unknown;
  priceLayer: { layerOf: (productId: string) => unknown };
  pricingGate: { blockPick: boolean };
  /** Focus the scan field: after a moment, or `now` to receive the key being pressed. */
  toScan: (now?: boolean) => void;
}) {
  const allowed = usePriceEditAllowed();
  const ownRows = (customerPricesData ?? []) as CustomerPrice[];
  // The customer's price for the line's OWN unit; one that cannot be matched counts as special.
  const layerSpecial = (g: Goods) =>
    !g.unitLabel
      ? layerLineFor(g.product)
      : hasPackSnapshot(g)
        ? layerLevelLine(g, g.unitLabel)
        : priceLayer.layerOf(g.productId!);
  const lineOf = (g: Goods): FamilyLine<Goods> => {
    const size = g.product && familySizeKey({ ...g, productUnitsPerBox: g.product.unitsPerBox });
    const waits = isPendingDefaultUnit(toUnitLine(g));
    return {
      key: g.key,
      productId: g.productId,
      family: productFamily(g.product)?.key,
      size,
      price: Number(g.unitPrice),
      list: Number(g.unitLabel ? g.listPrice : g.product?.pricePerUnit) || undefined,
      typed: !!g.priceEdited,
      special:
        !!g.product &&
        (!!layerSpecial(g) ||
          ownRows.some((c) => c.productId === g.productId && c.pricingTier != null)),
      locked: waits,
      stays: waits ? STAYS.waiting : g.product && !size ? STAYS.noSize : undefined,
      name: g.product?.name ?? g.description,
      familyName: productFamily(g.product)?.name,
      sizeWord: familySizeWord(
        g.unitLabel,
        g.product,
        Number(g.unitsPerBox ?? g.product?.unitsPerBox ?? 1),
      ),
      item: g,
    };
  };

  const patch = (to: (it: LineItemState) => LineItemState) => setItems((prev) => prev.map(to));
  return useFamilyPriceOffer<Goods>({
    lines: goods.map(lineOf),
    // unread customer prices: who is special is unknown, so nothing is offered
    hold: !allowed || pricingGate.blockPick,
    customerId: customer?.id,
    toScan,
    write: {
      typed: (key, price) => patch((it) => (it.key === key ? withTypedPrice(it, price) : it)),
      move: (keys, price) =>
        patch((it) =>
          keys.has(it.key) ? { ...withTypedPrice(it, price), overrideReason: undefined } : it,
        ),
      restore: (items) =>
        patch((it) => {
          const was = items.get(it.key);
          if (!was) return it;
          return { ...it, ...Object.fromEntries(PRICE_FIELDS.map((f) => [f, was[f]])) };
        }),
      untype: (key) => patch((it) => (it.key === key ? { ...it, priceEdited: false } : it)),
    },
  });
}
