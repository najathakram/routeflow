import * as React from "react";
import { customerTierFor, pendingScanDecision, type SellLevel } from "@routeflow/pricing";
import { PRICE_LAYER_FAILED_COPY } from "@/components/PriceLayerNotice";
import { isShapedLine, UNITS_LOADING_SCAN_MESSAGE } from "@/lib/default-unit-line";
import { mergeIntoPackLine } from "./invoice-line-unit-adapter";
import { bumpInvoiceLine } from "../invoice-scan-level";
import { catalogPricing } from "./invoice-catalog-price";
import { createEmptyItem } from "./line-item";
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

/** W-3308 / SA-890: confirmed prices reach each untyped pack line picked here; a `waiting` one gets its start too. */
export function useScanLines(o: {
  customer: { id: string; pricingTier?: number } | null;
  blockPick: boolean;
  items: LineItemState[];
  setItems: React.Dispatch<React.SetStateAction<LineItemState[]>>;
  unpriced: React.RefObject<Set<string>>;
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
  const { customer, blockPick, setItems, unpriced } = o;
  // A late answer holds an old render: prices, gate and lines are read from the latest one.
  const live = React.useRef(o);
  live.current = o;
  function reprice(it: LineItemState, waited = false): LineItemState {
    const { packBase, packDisplay } = it;
    if (it.unitLabel && packBase && packDisplay) {
      // W-3446: the box behind a unit line, priced like any box
      const box = reprice({ ...it, ...packBase, ...packDisplay, unitLabel: undefined });
      const { unitPrice, listPrice = 0, priceType = "STANDARD", startedFrom } = box;
      const { regularPrice, isSpecialPrice, pricing } = box;
      return {
        ...it,
        startedFrom,
        packBase: { ...packBase, unitPrice, listPrice, priceType },
        packDisplay: { ...packDisplay, regularPrice, isSpecialPrice, pricing },
      };
    }
    const now = live.current;
    const { customer } = now;
    const product = it.productId ? now.picked.current!.get(it.productId) : undefined;
    if (!customer || !product || it.priceEdited || it.unitLabel) return waited ? { ...it } : it;
    if (it.startedFrom?.customerId === customer.id) return it; // W-1870: this customer's own start stays
    const layerLine = now.layerLineFor(product);
    const fresh = catalogPricing(product, {
      customerTier: customerTierFor(undefined, customer.pricingTier),
      customerPrice: now.priceMap[product.id],
      lineTier: now.tierFor(product.id),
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
      ...(waited ? now.startOf(product.id, fresh, !!layerLine, it.unitsPerBox) : {}),
    };
  }
  // A layout effect: a provisional price is never painted with Save enabled.
  React.useLayoutEffect(() => {
    if (!customer || blockPick) return;
    const waited = new Set(unpriced.current);
    unpriced.current!.clear();
    setItems((prev) => {
      const next = prev.map((it) => {
        const waits = waited.has(it.key);
        return it.productId || !it.was
          ? reprice(it, waits)
          : { ...it, was: reprice(it.was, waits) };
      });
      return next.some((it, i) => it !== prev[i]) ? next : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a customer switch, or its prices arriving (blockPick flips open)
  }, [customer?.id, blockPick, o.items.some((it) => unpriced.current!.has(it.key))]);
  const filledAt = React.useRef(new Map<string, number>());
  const change = (key: string, fn: (it: LineItemState) => LineItemState) =>
    setItems((prev) => prev.map((it) => (it.key === key ? fn(it) : it)));
  return {
    latest: useLatest(),
    putBack: (key = "") => change(key, lineHeld),
    typeIn: (key: string, text: string) => change(key, (it) => typeOver(it, text)),
    cleared,
    /** The line as it is now, also while the form isn't drawn; undefined once it is gone. */
    now: (key: string) => live.current.items.filter((it) => it.key === key).map(lineHeld)[0],
    /** W-3445: was this scanned before what the line took last? Then it may not replace it. */
    isOld: (key: string, scannedAt = performance.now()) => {
      const old = scannedAt < (filledAt.current.get(key) ?? 0);
      if (!old) filledAt.current.set(key, scannedAt);
      return old;
    },
    /** A scan re-prices its own line; a kept draft's line also gets its last-price start. */
    meet: (key: string, product: any) => {
      live.current.picked.current!.set(product.id, product);
      change(key, (it) => {
        const held = lineHeld(it);
        if (held.productId !== product.id) return it;
        return reprice(held, !live.current.blockPick && held.priceType !== "MANUAL");
      });
    },
  };
}

/** What typing leaves of a line: a product goes at once, with its price; a line without one keeps everything. */
const cleared = (it: LineItemState): LineItemState => {
  const { key, qty, discount, taxable } = it;
  return it.productId ? { ...createEmptyItem(), key, qty: qty || 1, discount, taxable } : it;
};

/** W-3272: the line before the typing in its field, unless anything else on it changed since; else the line itself. */
export function lineHeld(it: LineItemState): LineItemState {
  if (it.productId || !it.was) return it;
  const typed = cleared(it.was);
  const fields = ["unitPrice", "priceEdited", "qty", "discount", "taxable"] as const;
  return fields.every((k) => it[k] === typed[k]) ? it.was : it;
}

/** No prices: a pick is refused. Typing is no pick, and one more of the line's product passes. */
export const failedPick = (failed: boolean, it: LineItemState) => (args: unknown[]) =>
  failed && !!args[1] && !(args[6] && lineHeld(it).productId === args[1]);

/** A key typed in a line's product field. The old name in full again is the old line again. */
function typeOver(it: LineItemState, description: string): LineItemState {
  const held = lineHeld(it);
  if (held !== it && held.description === description) return held;
  const was = !description ? undefined : it.productId ? { ...it, was: undefined } : it.was;
  return { ...cleared(it), description, was };
}

/** W-3308: the kept draft leaves out a product picked while the prices load; its row stays as it was before. */
export function draftLines(items: LineItemState[], waiting: Set<string>): LineItemState[] {
  return items.flatMap((it) => {
    if (!it.productId || !waiting.has(it.key)) return [it];
    return it.was ? draftLines([it.was], waiting) : [];
  });
}

/** The line as it was plus one of what was scanned; a unit line is left for the scan field's own add. */
export function scanAgainWith(o: {
  unitsOn: boolean;
  toast: (t: { title: string; variant: "info" | "error" }) => void;
  setItems: (change: (lines: LineItemState[]) => LineItemState[]) => void;
  add: (product: any, level: SellLevel, opts: { startOnDefaultUnit: boolean }) => unknown;
}) {
  const add = (product: any, level: SellLevel, dflt: boolean) => {
    if (o.add(product, level, { startOnDefaultUnit: dflt }) === false)
      o.toast({ title: PRICE_LAYER_FAILED_COPY, variant: "error" });
    return false; // the line it was asked for is not touched
  };
  /** W-3444: a line that was empty is gone once another takes its place: its scan is kept. One removed with its product stays away. */
  const late = (was: LineItemState, product: any, level?: SellLevel, dflt = false) => {
    if (level && !lineHeld(was).productId) add(product, level, dflt);
  };
  const again = (was: LineItemState, product: any, level: SellLevel, dflt: boolean) => {
    const shape = { startOnDefaultUnit: was.startOnDefaultUnit, shaped: isShapedLine(was) };
    const refused = o.unitsOn && pendingScanDecision(shape, { mapsToDefault: dflt }) === "refuse";
    if (refused) o.toast({ title: UNITS_LOADING_SCAN_MESSAGE, variant: "info" });
    const oneMore = (line: LineItemState) => {
      if (!o.unitsOn) return bumpInvoiceLine(line, level);
      return refused || line.unitLabel ? line : mergeIntoPackLine(line, level, dflt);
    };
    o.setItems((prev) =>
      prev.map((it) => {
        const base = lineHeld(it);
        return it.key === was.key && base.productId === product.id ? oneMore(base) : it;
      }),
    );
    if (o.unitsOn && was.unitLabel) add(product, level, dflt);
  };
  return { again, late, add };
}
