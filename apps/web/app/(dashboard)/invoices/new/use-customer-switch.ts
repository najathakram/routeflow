import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { customerTierFor, isSpecialTier, type CustomerLayerUnit } from "@routeflow/pricing";
import type { MovedPrice, ProductUnitLevel } from "@routeflow/types";
import { cn } from "@routeflow/ui/web";
import type { Customer } from "@/lib/api/customers";
import { productUnitsKey } from "@/lib/api/product-units";
import { isPendingDefaultUnit } from "@/lib/default-unit-line";
import { priceDiffers } from "@/lib/moved-prices";
import { usePricesOpen } from "@/lib/staff-access";
import { useMovedPrices } from "../[id]/edit/_components/useMovedPrices";
import type { LineItemState } from "./_components/use-sale-submit";
import { repriceLine } from "./invoice-draft-restore";
import { toUnitLine, withTypedPrice } from "./invoice-line-unit-adapter";

type Products = React.RefObject<Map<string, any>>;

/**
 * W-3621: another customer on New invoice. The page re-prices what nobody typed (use-scan-lines.ts); this says so with the
 * edit page's mark, hover and Undo, and gives a typed price the button. In memory only: nothing is saved yet.
 */
export function useCustomerSwitch(o: {
  customer: Customer | null;
  items: LineItemState[];
  setItems: React.Dispatch<React.SetStateAction<LineItemState[]>>;
  picked: Products;
  seen: Products;
  unpriced: React.RefObject<Set<string>>;
  pricingGate: { failed: boolean; blockPick: boolean };
  priceMap: Record<string, number>;
  tierFor: (productId: string) => number;
  priceLayer: { layerOf: (productId: string) => readonly CustomerLayerUnit[] | undefined };
  totalsOf: (items: LineItemState[]) => { total: number };
  shownLineTotal: (it: LineItemState) => number;
  toScan: (now?: boolean) => void;
}) {
  const { customer, items, tierFor, pricingGate: gate } = o;
  const client = useQueryClient();
  const allowed = usePricesOpen(); // without it nothing to press, as on the edit page
  const id = customer?.id;
  /** The last customer's lines, kept in the render that takes that customer off: nothing has re-priced them yet. */
  const [last, setLast] = React.useState({ id, from: id, lines: [] as LineItemState[] });
  if (last.id !== id) {
    const lines = items.filter((it) => it.productId && !o.unpriced.current!.has(it.key));
    // a price typed while no customer was chosen is the one the next customer's stands against
    const typed = (it: LineItemState) => lines.find((l) => l.key === it.key && l.priceEdited) ?? it;
    setLast(last.id ? { id, from: last.id, lines } : { ...last, id, lines: last.lines.map(typed) });
  }
  const before = new Map(id && last.from !== id ? last.lines.map((it) => [it.key, it]) : []);

  /** The line at this customer's own price, by the function that prices a restored draft; null = couldn't be read. */
  const own = (it: LineItemState) => {
    const productId = it.productId!;
    const levels = client.getQueryData<ProductUnitLevel[]>(productUnitsKey(productId));
    const product = o.picked.current!.get(productId) ?? o.seen.current!.get(productId);
    if (gate.failed || !product) return null;
    const { line, unchecked } = repriceLine({ ...it, priceEdited: false }, product, {
      customerTier: customerTierFor(undefined, customer?.pricingTier),
      customerPrice: o.priceMap[productId],
      lineTier: tierFor(productId),
      layer: o.priceLayer.layerOf(productId),
      ladder: levels && { kind: "ok", levels },
    });
    if (unchecked) return null;
    return line && line.unitPrice > 0 ? line : undefined;
  };
  const movedOf = (it: LineItemState): MovedPrice[] => {
    const was = before.get(it.key);
    if (was?.productId !== it.productId || !was || isPendingDefaultUnit(toUnitLine(it))) return [];
    const row = { id: it.key, was: was.unitPrice };
    const mine = own(it);
    if (mine === null) return [{ ...row, unread: true }];
    const price = mine?.unitPrice;
    const none = price === undefined && !priceDiffers(it.unitPrice, was.unitPrice);
    // only named, as on a saved invoice (putsBack in moved-prices.ts): a free line, a discount above the new amount
    const isOffer = !!mine && priceDiffers(mine.unitPrice, it.unitPrice);
    const named = isOffer && (!(was.unitPrice > 0) || o.shownLineTotal({ ...it, ...mine }) < 0);
    return [{ ...row, price, ...((none || named) && { left: true }) }];
  };
  const waits = gate.blockPick && !gate.failed;

  const moved = useMovedPrices({
    items: items.map((it) => ({
      ...it,
      id: it.key,
      offeredPrice: before.get(it.key)?.unitPrice,
    })),
    stored: [...before.values()].map((it) => ({ id: it.key, unitLabel: it.unitLabel })),
    moved: allowed && !waits ? items.flatMap(movedOf) : undefined,
    who: customer?.businessName ?? "this customer",
    totalOf: (lines) => o.totalsOf(lines).total,
    toScan: o.toScan,
    updateItem: (key, { unitPrice }) =>
      o.setItems((prev) =>
        prev.map((it) => {
          if (it.key !== key || unitPrice === undefined) return it;
          const mine = own(it);
          if (!mine || priceDiffers(mine.unitPrice, unitPrice))
            return {
              ...withTypedPrice(it, unitPrice),
              overrideReason: before.get(key)?.overrideReason,
            };
          const { listPrice = unitPrice, priceType, tierPrices } = mine;
          const off = unitPrice !== listPrice;
          const isSpecial = isSpecialTier(tierFor(it.productId!));
          return {
            ...it,
            ...{ unitPrice, listPrice, priceType, tierPrices, priceEdited: false },
            pricing: it.unitLabel
              ? { tierPrice: unitPrice, listPrice, isSpecialTier: isSpecial }
              : mine.pricing,
            isSpecialPrice: off,
            regularPrice: off ? listPrice : undefined,
            overrideReason: undefined,
            startedFrom: undefined,
          };
        }),
      ),
  });
  return {
    ...moved,
    /** The price field's box; `wide` = a sale's, which takes two columns on a phone. */
    box: (key: string, wide: boolean) => {
      const mark = moved.mark(key);
      return {
        title: mark?.title,
        className: cn(wide && "max-md:col-span-2", mark?.className) || undefined,
      };
    },
  };
}
