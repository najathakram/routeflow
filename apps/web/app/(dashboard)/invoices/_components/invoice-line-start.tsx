import type { CustomerLinePrice } from "@routeflow/pricing";
import type { InvoiceStart, InvoiceStartInput } from "./useLastGivenStart";
import type { InvoiceStartedLine } from "./InvoiceLineAids";
import { useLineStockViews } from "@/lib/api/stock-availability";
import type { LineStockView, StockLine } from "@/lib/line-stock";
import * as React from "react";
import { LineStockNote } from "@/components/LineStockNote";
import { useLastGivenStart } from "./useLastGivenStart";

/** W-1870: what a started line remembers about where its price came from (cleared by any later price change). */
export interface StartedFrom {
  customerId: string;
  basis: InvoiceStart["basis"];
  lastDay: string | null;
  /** The price the line would have had without the start. */
  tierPrice: number;
  /** The started price itself. */
  price: number;
}

/**
 * The fields a FRESH pick writes when the start rule says so, else only `startedFrom: undefined` (a re-pick on an
 * existing row must not keep the old product's start). Decided once, from an answer already in hand, by the caller's
 * `startFor` (useLastGivenStart); nothing ever re-runs it for a line.
 */
export function pickStart(
  startFor: (i: InvoiceStartInput) => InvoiceStart | null,
  customerId: string | undefined,
  i: {
    productId: string;
    price: number;
    listPrice: number | null | undefined;
    priceType: CustomerLinePrice["priceType"];
    layered: boolean;
    unitsPerBox: number | null | undefined;
  },
) {
  const linePrice: CustomerLinePrice = {
    price: i.price,
    listPrice: i.listPrice ?? null,
    isSpecial: i.priceType === "SPECIAL",
    priceType: i.priceType,
    layered: i.layered,
  };
  const start = customerId
    ? startFor({
        productId: i.productId,
        linePrice,
        listPrice: i.listPrice ?? i.price,
        productUnitsPerBox: i.unitsPerBox,
        unitLine: false,
      })
    : null;
  if (!start) return { startedFrom: undefined };
  return {
    unitPrice: start.unitPrice,
    priceType: start.priceType,
    startedFrom: {
      customerId: customerId!,
      basis: start.basis,
      lastDay: start.lastDay,
      tierPrice: i.price,
      price: start.unitPrice,
    } satisfies StartedFrom,
  };
}

/** The source line of a started line, only while the line still shows the started price on its pack. */
export function startedView(item: {
  startedFrom?: StartedFrom;
  unitPrice: number;
  unitLabel?: string;
  unit?: string;
}): InvoiceStartedLine | null {
  const s = item.startedFrom;
  if (!s || item.unitLabel || Number(item.unitPrice) !== s.price) return null;
  return {
    lastDay: s.lastDay,
    tierPrice: s.tierPrice,
    packWord: item.unit ? item.unit.toLowerCase() : null,
  };
}

/** The on-hand stock note per line (one read for the whole form). On-hand only: no shortage sentence. */
export function useInvoiceLineStock(
  items: Array<{
    key: string;
    productId?: string;
    qty: number;
    boxes?: number;
    pieces?: number;
    unitsPerBox?: number;
    unitLabel?: string;
    unit?: string;
  }>,
  customerId: string | null | undefined,
): Map<string, LineStockView> {
  const lines = React.useMemo<StockLine[]>(
    () =>
      items.map((it) => ({
        key: it.key,
        productId: it.productId ?? "",
        isUnlisted: !it.productId,
        qty: Number(it.qty),
        boxes: it.unitsPerBox ? (it.boxes ?? 0) : null,
        pieces: it.unitsPerBox ? (it.pieces ?? 0) : null,
        unitsPerBox: it.unitsPerBox,
        unitLabel: it.unitLabel,
        unit: it.unit,
      })),
    [items],
  );
  const views = useLineStockViews({ lines, mode: "entry", customerId });
  return React.useMemo(() => {
    const out = new Map<string, LineStockView>();
    views.forEach((v, k) => out.set(k, v.state === "ready" ? { ...v, message: null } : v));
    return out;
  }, [views]);
}

/**
 * What the New sale page needs per line, behind one call: `startOf(...)` is the fields a fresh pick writes (its start, or
 * `startedFrom: undefined`), `stockNote(key)` the on-hand note under the quantity.
 */
export function useInvoiceLineStart(
  items: Parameters<typeof useInvoiceLineStock>[0],
  customerId: string | null | undefined,
) {
  const { startFor } = useLastGivenStart({ customerId });
  const stock = useInvoiceLineStock(items, customerId);
  return {
    startOf: (
      productId: string,
      seed: {
        effectivePrice: number;
        listPrice?: number | null;
        priceType: CustomerLinePrice["priceType"];
        /** The line's tier verdict (`saleLinePricing`): a SPECIAL tier with no tier column still falls back to list. */
        pricing?: { isSpecialTier: boolean };
      },
      layered: boolean,
      unitsPerBox: number | null | undefined,
    ) =>
      pickStart(startFor, customerId ?? undefined, {
        productId,
        price: seed.effectivePrice,
        listPrice: seed.listPrice,
        // the tier verdict, not "differs from list": a tier-2..5 customer with a null tier column prices at list and is SPECIAL
        priceType: seed.pricing?.isSpecialTier ? "SPECIAL" : seed.priceType,
        layered,
        unitsPerBox,
      }),
    stockNote: (key: string) => <LineStockNote stock={stock.get(key)} />,
  };
}
