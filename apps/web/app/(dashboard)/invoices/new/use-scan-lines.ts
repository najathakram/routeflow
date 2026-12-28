import * as React from "react";
import { customerTierFor } from "@routeflow/pricing";
import { pendingScanDecision, type SellLevel } from "@routeflow/pricing";
import { isShapedLine, UNITS_LOADING_SCAN_MESSAGE } from "@/lib/default-unit-line";
import { mergeIntoPackLine } from "./invoice-line-unit-adapter";
import { bumpInvoiceLine } from "../invoice-scan-level";
import { catalogPricing } from "./invoice-catalog-price";
import type { LineItemState } from "./_components/use-sale-submit";

/** W-3308: the latest render's handler per key, so a lookup answered late runs against the page as it is now. */
function useLatest() {
  const fns = React.useRef(new Map<string, (...args: any[]) => any>());
  return <A extends any[], R>(
    key: string,
    refused: (args: A) => boolean, // asked of the render the scan or pick began in
    fn: (...args: A) => R,
  ) => {
    fns.current.set(key, fn);
    return (...args: A): R | false => (refused(args) ? false : fns.current.get(key)!(...args));
  };
}

/**
 * W-3308 / SA-890: once the customer's prices are confirmed, a pack line picked here whose price nobody typed takes the
 * customer's price. A line added while they loaded (`waiting`) also gets its last-price start now.
 */
export function useScanLines(o: {
  customer: { id: string; pricingTier?: number } | null;
  blockPick: boolean;
  setItems: React.Dispatch<React.SetStateAction<LineItemState[]>>;
  waiting: React.RefObject<Set<string>>;
  picked: React.RefObject<Map<string, any>>;
  priceMap: Record<string, number>;
  tierFor: (productId: string) => number;
  layerLineFor: (product: any) => Parameters<typeof catalogPricing>[1]["layerLine"];
  startOf: (
    productId: string,
    fresh: ReturnType<typeof catalogPricing>,
    layered: boolean,
    unitsPerBox: number | undefined,
  ) => Partial<LineItemState>;
}) {
  const { customer, blockPick, setItems, waiting } = o;
  function reprice(it: LineItemState, waited = false): LineItemState {
    const product = it.productId ? o.picked.current!.get(it.productId) : undefined;
    if (!customer || !product || it.priceEdited || it.unitLabel) return waited ? { ...it } : it;
    if (it.startedFrom?.customerId === customer.id) return it; // W-1870: this customer's own start stays
    const layerLine = o.layerLineFor(product);
    const fresh = catalogPricing(product, {
      customerTier: customerTierFor(undefined, customer.pricingTier),
      customerPrice: o.priceMap[product.id],
      lineTier: o.tierFor(product.id),
      layerLine,
    });
    if (!waited && fresh.effectivePrice === it.unitPrice && !it.startedFrom) return it;
    const special = fresh.effectivePrice !== fresh.listPrice;
    return {
      ...it,
      unitPrice: fresh.effectivePrice,
      regularPrice: special ? fresh.listPrice : undefined,
      isSpecialPrice: special,
      pricing: fresh.pricing,
      listPrice: fresh.listPrice,
      priceType: fresh.priceType,
      tierPrices: fresh.tierPrices,
      overrideReason: undefined,
      startedFrom: undefined, // a start never follows a customer switch, nor re-starts
      ...(waited ? o.startOf(product.id, fresh, !!layerLine, it.unitsPerBox) : {}),
    };
  }
  // A layout effect: a provisional price is never painted with Save enabled.
  React.useLayoutEffect(() => {
    if (!customer || blockPick) return;
    const waited = new Set(waiting.current);
    waiting.current!.clear();
    setItems((prev) => {
      const next = prev.map((it) => reprice(it, waited.has(it.key)));
      return next.some((it, i) => it !== prev[i]) ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a customer switch, or its prices arriving (blockPick flips open)
  }, [customer?.id, blockPick]);
  return { reprice, latest: useLatest(), heldLines: useHeldLines() };
}

type Held = { line: LineItemState; who?: string };

/**
 * W-3272: a wedge scanner types into the line's own field, which clears the line before the scan is known. This keeps
 * what the line held, so a scan of that product adds one more to it.
 */
function useHeldLines() {
  const held = React.useRef(new Map<string, Held>());
  return {
    forget: (key: string) => void held.current.delete(key),
    /** Call on every change of a line's field; the line it held, when this is a scan of that product. */
    seen(item: LineItemState, who: string | undefined, pid: string, scanned: boolean) {
      if (!pid) {
        if (item.productId) held.current.set(item.key, { line: item, who });
        return;
      }
      const was = item.productId ? { line: item, who } : held.current.get(item.key);
      if (scanned && was?.line.productId === pid) return was;
      held.current.delete(item.key);
    },
  };
}

/** The line as it was plus one of what was scanned; a unit line is left for the scan field's own add. */
export function scanAgainWith(o: {
  who?: string;
  reprice: (line: LineItemState) => LineItemState;
  unitsOn: boolean;
  toast: (t: { title: string; variant: "info" }) => void;
  placeItems: (change: (lines: LineItemState[]) => LineItemState[]) => void;
  add: (product: any, level: SellLevel, opts: { startOnDefaultUnit: boolean }) => void;
}) {
  return (key: string, held: Held, product: any, level: SellLevel, dflt: boolean) => {
    const was = held.who === o.who ? held.line : o.reprice(held.line);
    const shape = { startOnDefaultUnit: was.startOnDefaultUnit, shaped: isShapedLine(was) };
    const refused = o.unitsOn && pendingScanDecision(shape, { mapsToDefault: dflt }) === "refuse";
    if (refused) o.toast({ title: UNITS_LOADING_SCAN_MESSAGE, variant: "info" });
    const oneMore = (line: LineItemState) => {
      if (!o.unitsOn) return bumpInvoiceLine(line, level);
      return refused || line.unitLabel ? line : mergeIntoPackLine(line, level, dflt);
    };
    o.placeItems((prev) =>
      prev.map((it) => {
        const base = it.productId ? it : was;
        return it.key === key && base.productId === product.id ? oneMore(base) : it;
      }),
    );
    // a unit line: the scan goes where the scan field would put it
    if (o.unitsOn && was.unitLabel) o.add(product, level, { startOnDefaultUnit: dflt });
  };
}
