import * as React from "react";
import { FamilyPriceOffer } from "@/components/FamilyPriceOffer";
import { sanitizeDecimalText } from "@/components/MoneyInput";
import { productByBarcode, SCAN_LOOKUP_TIMEOUT_MS } from "@/lib/barcode-resolve";
import { fmt as money } from "@/lib/formatting";
import { useAfterPress } from "@/lib/hooks/useAfterPress";
import { displayProductName } from "@/lib/product-display";
import type { LineItemState } from "./_components/use-sale-submit";
import { withTypedPrice } from "./invoice-line-unit-adapter";
import { PRICE_FIELDS } from "./use-family-price";

/** The keys typed over a whole price, and the line before the first of them. */
type Run = { keys: string; before: LineItemState };
/** `price` = what was typed in front of the code; null = nothing, so the earlier price comes back. */
type Offer = { code: string; product: any; price: number | null };
type Found = { line: LineItemState; before: LineItemState; who?: string; offers: Offer[] };

/**
 * W-3205: a barcode scanned into a line's price stays there, and the server refuses the sale. This only watches the keys
 * and offers one press that puts it right: nothing is written, moved or refused without that press.
 */
export function useScannedPrice(page: {
  setItems: React.Dispatch<React.SetStateAction<LineItemState[]>>;
  add: (code: string, product: any) => void; // the scan field's own
  who: string | undefined;
  /** The page is locked, or its add would do nothing. */
  off: boolean;
  toScan: (now?: boolean) => void;
}) {
  const { who, off } = page;
  const afterPress = useAfterPress();
  const run = React.useRef<Run | null>(null);
  const [found, setFound] = React.useState<Found>();

  async function look(line: LineItemState, { keys, before }: Run) {
    const ends = [...new Set([keys, keys.slice(-13), keys.slice(-12)])];
    const codes = ends.filter((end) => /^\d{8,14}$/.test(end));
    const read = async (code: string): Promise<Offer> => {
      const front = keys.slice(0, -code.length);
      const product = await productByBarcode(code, SCAN_LOOKUP_TIMEOUT_MS).catch(() => null);
      return { code, product, price: front ? Number(sanitizeDecimalText(front, 2)) : null };
    };
    const hits = await Promise.all(codes.map(read));
    const same = (a: Offer, b: Offer) => a.product?.id === b.product.id && a.price === b.price;
    const offers = hits.filter((h, i) => h.product && hits.findIndex((o) => same(o, h)) === i);
    // the offer pushes rows down, so it never lands under a press
    if (offers.length) afterPress.run(() => setFound({ line, before, who, offers }));
  }

  const keys = (line: LineItemState) => (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Shift" || e.key === "CapsLock") return;
    const { value, selectionStart, selectionEnd } = e.currentTarget;
    const last = run.current;
    run.current = null;
    if (off || !line.productId || e.ctrlKey || e.metaKey || e.altKey) return;
    if (/^[\d.,]$/.test(e.key)) {
      const whole = value !== "" && selectionStart === 0 && selectionEnd === value.length;
      if (whole) run.current = { keys: e.key, before: line };
      else if (last?.before.key === line.key) run.current = { ...last, keys: last.keys + e.key };
    } else if (last && (e.key === "Enter" || e.key === "Tab"))
      if (sanitizeDecimalText(last.keys, 2) === value) void look(line, last);
  };

  function under(item: LineItemState) {
    // only while this is the very line that was scanned into, for the same customer
    if (off || found?.line !== item || found.who !== who) return null;
    const { before, offers } = found;
    const press = ({ code, product, price }: Offer) => {
      const back = Object.fromEntries(PRICE_FIELDS.map((f) => [f, before[f]]));
      const fixed = price === null ? { ...item, ...back } : withTypedPrice(item, price);
      setFound(undefined);
      page.setItems((prev) => prev.map((it) => (it === item ? fixed : it)));
      page.add(code, product);
    };
    return offers.map((o, i) => (
      <FamilyPriceOffer
        key={o.code}
        text={i ? "" : "A barcode was scanned into this price."}
        action={`Add ${displayProductName(o.product)}, price ${o.price === null ? "back to " : ""}${money(o.price ?? Number(before.unitPrice))}`}
        onAction={() => press(o)}
        onScanKey={() => page.toScan(true)}
      />
    ));
  }

  return { keys, under };
}
