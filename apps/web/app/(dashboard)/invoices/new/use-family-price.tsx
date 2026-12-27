import * as React from "react";
import {
  familyPriceOffer,
  familySizeKey,
  pluralize,
  productFamily,
  unitWords,
  type FamilyPriceLine,
} from "@routeflow/pricing";
import { FamilyPriceOffer } from "@/components/FamilyPriceOffer";
import type { Customer, CustomerPrice } from "@/lib/api/customers";
import { fmt as money } from "@/lib/formatting";
import { isTouchFirst } from "@/lib/touch-first";
import { usePriceEditAllowed } from "@/lib/api/my-permissions";
import { isPendingDefaultUnit } from "@/lib/default-unit-line";
import { useAfterPress } from "./use-after-press";
import type { LineItemState } from "./_components/use-sale-submit";
import { hasPackSnapshot, toUnitLine, withTypedPrice } from "./invoice-line-unit-adapter";

/** W-3138: New sale's side of the family price: which line asks, the tap and its Undo. */

type Goods = LineItemState & { product?: any };
type Line = FamilyPriceLine & { name: string; item: Goods };
/** `of` = the product and size a price was typed on; another one means nobody typed this price. */
type Anchor = { key: string; before: number | null; of?: string };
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
/** A second tap of a double tap is neither an Undo nor a new offer. */
const TAP_GUARD_MS = 600;

const nouns = (n: number, byLine: boolean) => `${byLine ? "line" : "flavor"}${n === 1 ? "" : "s"}`;
const theOther = (n: number, byLine: boolean) =>
  n === 1 ? `The other ${nouns(n, byLine)}` : `The other ${n} ${nouns(n, byLine)}`;

function stayWords(stayers: Line[]): string {
  if (!stayers.length) return "";
  const [first] = stayers;
  if (stayers.every((l) => l.productId === first.productId && l.price === first.price))
    return ` ${first.name} stays at ${money(first.price)}.`;
  const n = new Set(stayers.map((l) => l.productId)).size;
  return ` ${n} flavors keep their own prices.`;
}

function sizeWords(others: Line[]): string {
  const words = new Set(
    others.map(({ item }) => {
      if (item.unitLabel) return pluralize(item.unitLabel).toLowerCase();
      const w = unitWords(item.product ?? {});
      const pack = Number(item.unitsPerBox ?? item.product?.unitsPerBox ?? 1);
      return pack > 1 ? `${w.pack.lowerOther} of ${pack}` : w.base.lowerOther;
    }),
  );
  if (!words.size) return "";
  return words.size === 1
    ? ` The ${[...words][0]} stay as they are.`
    : " Other sizes stay as they are.";
}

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
  const [anchor, setAnchor] = React.useState<Anchor | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [done, setDone] = React.useState<{
    anchor: Anchor;
    target: number;
    byLine: boolean;
    /** Keys the offer's button, so it becomes this Undo's button in place. */
    seq: number;
    lines: Array<{ key: string; productId?: string; size?: string; item: Goods }>;
  } | null>(null);
  const [changed, setChanged] = React.useState(false);
  const afterPress = useAfterPress();
  const tappedAt = React.useRef(0);
  const tooSoon = () => Date.now() - tappedAt.current < TAP_GUARD_MS;

  const ownRows = (customerPricesData ?? []) as CustomerPrice[];
  // The customer's price for the line's OWN unit; one that cannot be matched counts as special.
  const layerSpecial = (g: Goods) =>
    !g.unitLabel
      ? layerLineFor(g.product)
      : hasPackSnapshot(g)
        ? layerLevelLine(g, g.unitLabel)
        : priceLayer.layerOf(g.productId!);
  const lines: Line[] = goods.map((g) => ({
    key: g.key,
    productId: g.productId,
    family: productFamily(g.product)?.key,
    size: g.product
      ? familySizeKey({ ...g, productUnitsPerBox: g.product.unitsPerBox })
      : undefined,
    price: Number(g.unitPrice),
    typed: !!g.priceEdited,
    special:
      !!g.product &&
      (!!layerSpecial(g) ||
        ownRows.some((c) => c.productId === g.productId && c.pricingTier != null)),
    locked: isPendingDefaultUnit(toUnitLine(g)),
    name: g.product?.name ?? g.description,
    item: g,
  }));

  const forget = () => {
    setEditing(false);
    setChanged(false);
  };

  const sizeOf = (key?: string) => {
    const l = lines.find((x) => x.key === key);
    return l && `${l.productId} ${l.size}`;
  };
  if (anchor && anchor.before !== null && anchor.of !== sizeOf(anchor.key)) setAnchor(null);

  // One line added (a pick, a scan) takes the offer; many at once (a restored draft) do not.
  const seen = React.useRef(new Set<string>());
  const picked = goods.filter((g) => g.productId).map((g) => `${g.key} ${g.productId}`);
  React.useEffect(() => {
    const added = picked.filter((id) => !seen.current.has(id));
    seen.current = new Set(picked);
    if (added.length !== 1) return;
    setAnchor({ key: added[0].split(" ")[0], before: null });
    forget();
  }, [picked.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  // A customer change (removing one counts) ends the offer; the note waits for the next customer.
  const customerId = customer?.id;
  const lastCustomer = React.useRef<string>(undefined);
  React.useEffect(() => {
    const last = lastCustomer.current;
    if (customerId) lastCustomer.current = customerId;
    if (!last || last === customerId) return;
    setAnchor(null);
    if (customerId) setChanged(true);
  }, [customerId]);
  // Any customer change, the first pick too: the old prices are not this customer's.
  React.useEffect(() => setDone(null), [customerId]);

  /** The screen's typed price, remembering the price before the first keystroke of this change. */
  function typed(key: string, unitPrice: number) {
    afterPress.cancel();
    const before = Number(goods.find((g) => g.key === key)?.unitPrice ?? 0);
    forget();
    setEditing(true);
    const of = sizeOf(key);
    setAnchor((a) => (a?.key === key && a.before !== null ? a : { key, before, of }));
    // a price typed by hand keeps the Undo, and that line is no longer part of it. On the line itself, so that a
    // scan into the box (W-3205) takes it back with the price.
    setItems((prev) =>
      prev.map((it) =>
        it.key === key ? { ...withTypedPrice(it, unitPrice), handPriced: true } : it,
      ),
    );
  }

  // Unread customer prices: who is special is unknown, so nothing is offered.
  const offer =
    allowed && !pricingGate.blockPick && !editing && anchor
      ? familyPriceOffer(lines, anchor)
      : null;
  // Undo ends only at a customer change (or with the page). It reaches only a line that is still the
  // product, unit and price the tap left behind.
  const back = new Map(
    done?.lines
      .filter((was) =>
        lines.some(
          (l) =>
            l.key === was.key &&
            !l.item.handPriced &&
            l.productId === was.productId &&
            l.size === was.size &&
            l.price === done.target,
        ),
      )
      .map((was) => [was.key, was.item]),
  );
  // Beside a newer offer; else under the typed line, or the last moved line still there.
  const has = (key: string) => lines.some((l) => l.key === key);
  const doneAt =
    done &&
    ((offer && anchor?.key) ||
      (has(done.anchor.key)
        ? done.anchor.key
        : [...done.lines].reverse().find((was) => back.has(was.key))?.key));

  /**
   * After any press the cursor leaves the button and any price box, so a scan presses nothing and
   * writes no price: to the status line at once, then to the scan field where there is one.
   */
  function offButton(e: React.MouseEvent<HTMLElement>) {
    const line = e.currentTarget.parentElement;
    line?.querySelector<HTMLElement>("[role=status]")?.focus();
    // once the lines have grown: back into view, clear of the bar (the page's scroll padding)
    setTimeout(() => line?.isConnected && line.scrollIntoView?.({ block: "nearest" }), 60);
    // a phone's keyboard would rise over the page, so no field takes the cursor there
    if (!isTouchFirst()) toScan();
  }

  function apply(e: React.MouseEvent<HTMLElement>) {
    if (!offer || !anchor || tooSoon()) return;
    tappedAt.current = Date.now();
    offButton(e);
    const movers = new Set(offer.movers);
    setDone({
      anchor,
      target: offer.target,
      byLine: offer.byLine,
      seq: (done?.seq ?? 0) + 1,
      lines: lines.filter((l) => movers.has(l.key)),
    });
    // an added line's offer stays one: its own price (maybe special) is never read as typed
    if (anchor.before !== null)
      setAnchor({ ...anchor, before: offer.target, of: sizeOf(anchor.key) });
    setItems((prev) =>
      prev.map((it) =>
        movers.has(it.key)
          ? { ...withTypedPrice(it, offer.target), overrideReason: undefined, handPriced: false }
          : it,
      ),
    );
  }

  function undo(e: React.MouseEvent<HTMLElement>) {
    if (!done || tooSoon()) return;
    tappedAt.current = Date.now();
    offButton(e);
    setItems((prev) =>
      prev.map((it) => {
        const was = back.get(it.key);
        if (!was) return it;
        return { ...it, ...Object.fromEntries(PRICE_FIELDS.map((f) => [f, was[f]])) };
      }),
    );
    if (!offer) setAnchor(done.anchor); // a newer offer stands
    setDone(null);
  }

  /** After a customer change: the typed prices that stayed, said once under each family's last line. */
  function keptNote(key: string): string | null {
    const me = lines.find((l) => l.key === key);
    if (!changed || !me?.typed || !me.family) return null;
    const same = lines.filter(
      (l) => l.typed && l.family === me.family && l.size === me.size && l.price === me.price,
    );
    const n = new Set(same.map((l) => l.productId)).size;
    return n > 1 && same[same.length - 1] === me ? `${n} flavors keep ${money(me.price)}.` : null;
  }

  function under(key: string): React.ReactNode {
    const note = keptNote(key);
    if (note) return <FamilyPriceOffer text={note} />;
    const undoHere = done && key === doneAt && back.size > 0 && undoAt(done);
    const offerHere = anchor?.key === key && offer && offerAt(anchor, offer);
    // The new offer first, the Undo under it.
    return (
      <>
        {offerHere}
        {undoHere}
      </>
    );
  }

  function undoAt({ seq, target, byLine, lines: moved }: NonNullable<typeof done>) {
    const family = productFamily(moved[0].item.product)?.name;
    const was = [...back.values()].map((item) => Number(item.unitPrice));
    const same = was.every((p) => p === was[0]);
    return (
      <FamilyPriceOffer
        key={seq}
        text={`You set ${back.size} ${family} ${nouns(back.size, byLine)} to ${money(target)}.`}
        action={`Undo: back to ${same ? money(was[0]) : "earlier prices"}`}
        onAction={undo}
        onScanKey={() => toScan(true)}
      />
    );
  }

  function offerAt(anchor: Anchor, offer: NonNullable<ReturnType<typeof familyPriceOffer<Line>>>) {
    const n = offer.movers.length;
    const at = money(offer.target);
    const added = anchor.before === null;
    const range =
      offer.min === offer.max ? money(offer.min) : `${money(offer.min)} to ${money(offer.max)}`;
    const still = offer.min === offer.max ? "still " : "";
    const who = added ? `${n} ${nouns(n, offer.byLine)}` : theOther(n, offer.byLine);
    return (
      <FamilyPriceOffer
        key={(done?.seq ?? 0) + 1}
        onScanKey={() => toScan(true)}
        text={
          (added ? `You set ${at} for this family. ` : "") +
          `${who} ${n === 1 ? "is" : "are"} ${still}${range}.` +
          stayWords(offer.stayers) +
          sizeWords(offer.otherSizes)
        }
        action={n === 1 ? `Make it ${at} too` : `Make the ${added ? "" : "other "}${n} ${at}`}
        onAction={apply}
      />
    );
  }

  return {
    under,
    typed,
    /** "Use this price" from the history: typing and leaving the box in one. */
    used: (key: string, unitPrice: number) => {
      typed(key, unitPrice);
      setEditing(false);
    },
    /** "Back to $tier": the line is no longer a typed price. */
    back: (key: string, unitPrice: number) => {
      typed(key, unitPrice);
      setEditing(false);
      setItems((prev) => prev.map((it) => (it.key === key ? { ...it, priceEdited: false } : it)));
    },
    /** The box was left. The offer pushes rows down, so it never lands under a press. */
    leave: () => afterPress.run(() => setEditing(false)),
  };
}
