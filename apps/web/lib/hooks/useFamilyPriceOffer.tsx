import * as React from "react";
import {
  computeLineSubtotal,
  familyPriceOffer,
  familySizeKey,
  flavorGroups,
  pluralize,
  productFamily,
  roundMoney,
  unitWords,
  type FamilyPriceLine,
  type HeldSplitLine,
} from "@routeflow/pricing";
import { FamilyPriceOffer } from "@/components/FamilyPriceOffer";
import type { CustomerPrice } from "@/lib/api/customers";
import { isUnitLine } from "@/lib/invoice-line-unit";
import { fmt as money } from "@/lib/formatting";
import { isTouchFirst } from "@/lib/touch-first";
import { useAfterPress } from "./useAfterPress";

/** W-3138: the family price on one document: which line asks, the tap and its Undo. Each page maps its lines and writers. */

/** Why a line never takes the price, after its name or names: "was delivered", "were delivered". */
export type StayReason = { one: string; many: string; then?: { one: string; many: string } };

/** The reasons every page shares. */
export const STAYS = {
  unreadable: { one: "can't be changed here", many: "can't be changed here" },
  credited: { one: "was credited or returned", many: "were credited or returned" },
  discount: { one: "has a discount", many: "have discounts" },
  loses: { one: "would lose its discount", many: "would lose their discounts" },
  waiting: {
    one: "is waiting for its unit",
    many: "are waiting for their units",
    then: { one: "it isn't included yet", many: "they aren't included yet" },
  },
  noSize: { one: "has no box size here", many: "have no box size here" },
} satisfies Record<string, StayReason>;

export type FamilyLine<T> = FamilyPriceLine & {
  name: string;
  familyName?: string;
  /** Its flavor, when the family was found by its name (W-3657). */
  flavor?: string;
  /** Its unit and size in words ("boxes of 20"). */
  sizeWord: string;
  /** The invoice already holds this price. */
  saved?: boolean;
  /** Never asked, but named with this reason, in the question and beside the Undo. */
  stays?: StayReason;
  /** What Undo hands back to the page. */
  item: T;
};
/**
 * `of` = the product and size a price was typed on; another one means nobody typed this price.
 * `open` = the typed line whose open question an added line took over.
 */
type Anchor = { key: string; before: number | null; of?: string; open?: Anchor };
/** The last tap, for its Undo. */
type Done<T> = {
  anchor: Anchor;
  target: number;
  byLine: boolean;
  lines: FamilyLine<T>[];
  /** Left out for a discount nobody could say is kept: still named beside the Undo once that is known. */
  discounted: string[];
};
/** A second tap of a double tap is neither an Undo nor a new offer. */
const TAP_GUARD_MS = 600;

export function familySizeWord(
  unitLabel: string | null | undefined,
  product: Parameters<typeof unitWords>[0] | undefined,
  pack: number,
): string {
  if (unitLabel) return pluralize(unitLabel).toLowerCase();
  const w = unitWords(product ?? {});
  return pack > 1 ? `${w.pack.lowerOther} of ${pack}` : w.base.lowerOther;
}

/** W-3657: the stored amount holds a discount beyond `kept`: a new price drops it. An old row may count pieces: read both. */
function dropsDiscount(row: any): boolean {
  if (row?.subtotal == null) return false;
  const [qty, pack] = [Number(row.qty), Number(row.unitsPerBox ?? row.product?.unitsPerBox ?? 0)];
  const own = { ...row, qty, unitPrice: +row.unitPrice, freeUnits: +(row.promoFreeUnits ?? 0) };
  const split = { ...own, boxes: Math.floor(qty / pack), pieces: qty % pack, unitsPerBox: pack };
  const gaps = (pack > 1 ? [own, split] : [own])
    .map((l) => roundMoney(computeLineSubtotal(l) - Number(row.kept ?? 0) - Number(row.subtotal)))
    .filter((gap) => gap >= 0);
  return gaps.length > 0 && Math.min(...gaps) > 0.01;
}

/** A stored invoice line (Edit invoice, Adjust prices) as a family line. */
export function storedFamilyLine<T>(l: {
  key: string;
  productId?: string;
  product?:
    | (NonNullable<Parameters<typeof productFamily>[0]> & {
        unit?: string | null;
        unitsPerBox?: number | string | null;
      })
    | null;
  description: string;
  price: number;
  /** The row as stored: a unit line is sized by its own unit. */
  stored?: HeldSplitLine;
  /** Pieces per priced box, as the row holds it. Without one, a product that has boxes is left out. */
  pack: number | undefined;
  /** The invoice already holds this price. Nothing stored tells who set it, so it stays unless it is the changed line's old price. */
  saved: boolean;
  /** Typed in this edit. */
  moved: boolean;
  locked?: boolean;
  credited?: boolean;
  stays?: StayReason;
  /** The row its amount is stored on; `kept` = the discount a save here keeps, null while nobody knows. */
  amount?: { kept?: unknown };
  list?: number | null;
  unsized?: boolean;
  layerOf?: (productId: string | undefined) => unknown;
  customerPrices?: unknown;
  item: T;
}): FamilyLine<T> {
  const unit = l.stored && isUnitLine(l.stored) ? l.stored : undefined;
  const family = productFamily(l.product);
  const pack = l.pack ?? (Number(l.product?.unitsPerBox ?? 0) > 1 ? undefined : 1);
  const size = unit
    ? { unitLabel: unit.unitLabel, unitFactor: Number(unit.unitsPerBox) }
    : pack
      ? { unit: l.product?.unit, unitsPerBox: pack }
      : undefined;
  const held = dropsDiscount(l.amount)
    ? STAYS[l.amount?.kept == null ? "discount" : "loses"]
    : size
      ? undefined
      : STAYS.noSize;
  const stays = l.stays ?? (l.credited ? STAYS.credited : held);
  return {
    key: l.key,
    productId: l.productId,
    family: family?.key,
    size: size && familySizeKey(size),
    price: l.price,
    typed: l.moved,
    // not the stored word SPECIAL: a customer on a special tier has it on every line
    special:
      l.saved ||
      !!l.layerOf?.(l.productId) ||
      ((l.customerPrices ?? []) as CustomerPrice[]).some(
        (c) => c.productId === l.productId && c.pricingTier != null,
      ),
    locked: l.locked || !!stays || !l.productId,
    saved: l.saved,
    list: l.list,
    unsized: l.unsized,
    stays,
    name: l.product?.name ?? l.description,
    familyName: family?.name,
    sizeWord: familySizeWord(unit?.unitLabel, l.product ?? undefined, pack ?? 1),
    item: l.item,
  };
}

const nouns = (n: number, byLine: boolean) => `${byLine ? "line" : "flavor"}${n === 1 ? "" : "s"}`;
/** "The other 3 flavors"; with some that stay, "3 other flavors": there are more. */
const theOther = (n: number, byLine: boolean, some: boolean) =>
  some
    ? `${n === 1 ? "One" : n} other ${nouns(n, byLine)}`
    : `The other ${n === 1 ? "" : `${n} `}${nouns(n, byLine)}`;

function stayWords(stayers: FamilyLine<unknown>[]): string {
  if (!stayers.length) return ".";
  const [first] = stayers;
  if (stayers.every((l) => l.productId === first.productId && l.price === first.price))
    return `, and ${first.name} stays at ${money(first.price)}.`;
  const n = new Set(stayers.map((l) => l.productId)).size;
  return `, and ${n} flavors keep their own prices.`;
}

/**
 * W-3657: products no parent links, but whose names differ only in the flavor, are one family here too. Like a line
 * without a size of its own, one at another list price moves only from the typed line's old price.
 */
function useFlavors<T>(lines: FamilyLine<T>[]): FamilyLine<T>[] {
  const products = JSON.stringify(
    lines.flatMap(({ productId: id, name, family, familyName }) =>
      id && family
        ? { id, name, parentProductId: family === id ? null : family, parent: { name: familyName } }
        : [],
    ),
  );
  const groups = React.useMemo(() => flavorGroups(JSON.parse(products)), [products]);
  return lines.map((l) => {
    const found = l.family && groups.get(l.productId!);
    if (!found) return l;
    const { key: family, name: familyName, flavor } = found;
    return { ...l, family, familyName, flavor, unsized: true };
  });
}

/** " Peach and Kiwi were delivered, so they stay at $13.00.", a sentence for each reason. */
function stayNotes(lines: FamilyLine<unknown>[], of: FamilyLine<unknown>, target: number): string {
  const held = lines.filter(
    (l) =>
      l.stays && l.family === of.family && (!l.size || l.size === of.size) && l.price !== target,
  );
  return [...new Set(held.map((l) => l.stays!))]
    .map((why) => {
      const group = held.filter((l) => l.stays === why);
      // a flavor with another line that can still take the price: only these lines of it stay
      const some = (l: FamilyLine<unknown>) =>
        lines.some((o) => o.productId === l.productId && !o.stays);
      const names = new Set(
        group.map((l) => {
          const k = group.filter((o) => o.productId === l.productId).length;
          return !some(l) ? l.name : k === 1 ? `one ${l.name} line` : `${k} ${l.name} lines`;
        }),
      );
      const n = names.size === 1 && (group.length === 1 || !some(group[0])) ? "one" : "many";
      const who =
        names.size > 3 ? `${names.size} flavors` : new Intl.ListFormat("en-GB").format(names);
      const same = group.every((l) => l.price === group[0].price);
      const [stay, keep] = {
        one: ["it stays at", "it keeps its price"],
        many: ["they stay at", "they keep their prices"],
      }[n];
      const then = why.then?.[n] ?? (same ? `${stay} ${money(group[0].price)}` : keep);
      return ` ${who[0].toUpperCase()}${who.slice(1)} ${why[n]}, so ${then}.`;
    })
    .join("");
}

function sizeWords(others: FamilyLine<unknown>[]): string {
  const words = new Set(others.map((l) => l.sizeWord));
  if (!words.size) return "";
  return words.size === 1
    ? ` The ${[...words][0]} stay as they are.`
    : " Other sizes stay as they are.";
}

/** The writers of a page that keeps its lines in state. Undo puts back exactly `priceFields`; the quantity stays. */
export function familyPriceWriters<L extends { overrideReason?: string }>({
  setLines,
  keyOf,
  withPrice,
  priceFields,
}: {
  setLines: React.Dispatch<React.SetStateAction<L[]>>;
  keyOf: (line: L) => string;
  /** The page's one writer of a typed price. */
  withPrice: (line: L, unitPrice: number) => L;
  priceFields: readonly (keyof L)[];
}) {
  const patch = (to: (line: L) => L) => setLines((prev) => prev.map(to));
  return {
    typed: (key: string, unitPrice: number) =>
      patch((l) => (keyOf(l) === key ? withPrice(l, unitPrice) : l)),
    move: (keys: Set<string>, unitPrice: number) =>
      patch((l) =>
        keys.has(keyOf(l)) ? { ...withPrice(l, unitPrice), overrideReason: undefined } : l,
      ),
    restore: (items: Map<string, L>) =>
      patch((l) => {
        const was = items.get(keyOf(l));
        return was ? { ...l, ...Object.fromEntries(priceFields.map((f) => [f, was[f]])) } : l;
      }),
  };
}

export function useFamilyPriceOffer<T>({
  lines: given,
  hold,
  customerId,
  write,
  toScan,
}: {
  lines: FamilyLine<T>[];
  /** No offer while true: no price right, customer prices unread, or a read-only sale. */
  hold: boolean;
  customerId: string | undefined;
  write: {
    typed: (key: string, unitPrice: number) => void;
    move: (keys: Set<string>, unitPrice: number) => void;
    restore: (items: Map<string, T>) => void;
    untype?: (key: string) => void;
  };
  /** Focus the scan field: after a moment, or `now` to receive the key being pressed. */
  toScan?: (now?: boolean) => void;
}) {
  const lines = useFlavors(given);
  const afterPress = useAfterPress();
  const tappedAt = React.useRef(0);
  const tooSoon = () => Date.now() - tappedAt.current < TAP_GUARD_MS;
  const [anchor, setAnchor] = React.useState<Anchor | null>(null);
  const [editing, setEditing] = React.useState(false);
  const [done, setDone] = React.useState<Done<T> | null>(null);
  const [changed, setChanged] = React.useState(false);
  /** The line of an Undo with nothing left to ask: its sentence stays, for the cursor is on it. */
  const [undone, setUndone] = React.useState<string>();
  /** The line last put back by its own Undo: its words stay for the cursor too. */
  const [undoneOne, setUndoneOne] = React.useState<string>();
  // Keys the offer (seq + 1) and its Undo (seq), so a tap and an Undo keep the element with the cursor.
  const [seq, setSeq] = React.useState(0);

  const forget = () => {
    setEditing(false);
    setChanged(false);
    setUndone(undefined);
    setUndoneOne(undefined);
  };

  const sizeOf = (key?: string) => {
    const l = lines.find((x) => x.key === key);
    return l && `${l.productId} ${l.size}`;
  };
  if (anchor && anchor.before !== null && anchor.of !== sizeOf(anchor.key)) setAnchor(null);
  if (anchor?.open && anchor.open.of !== sizeOf(anchor.open.key))
    setAnchor({ ...anchor, open: undefined });

  // One line added (a pick, a scan) takes the offer; many at once (a restored draft) do not.
  const seen = React.useRef(new Set<string>());
  const picked = lines.filter((l) => l.productId).map((l) => `${l.key} ${l.productId}`);
  React.useEffect(() => {
    const added = picked.filter((id) => !seen.current.has(id));
    seen.current = new Set(picked);
    if (added.length !== 1) return;
    // Saved lines move only from the typed line's old price, so a question open on them is kept.
    const last = anchor?.before === null ? anchor.open : anchor;
    const asks = last && familyPriceOffer(lines, last);
    const open = asks && lines.some((l) => l.saved && asks.movers.includes(l.key));
    setAnchor({ key: added[0].split(" ")[0], before: null, open: open ? last : undefined });
    forget();
  }, [picked.join()]); // eslint-disable-line react-hooks/exhaustive-deps

  // A customer change (removing one counts) ends the offer; the note waits for the next customer.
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
    const before = lines.find((l) => l.key === key)?.price ?? 0;
    forget();
    // a price typed by hand keeps the Undo, and that line is no longer part of it
    setDone((d) => d && { ...d, lines: d.lines.filter((l) => l.key !== key) });
    setEditing(true);
    const of = sizeOf(key);
    setAnchor((a) => {
      const last = a?.before === null ? a.open : a;
      return last?.key === key ? last : { key, before, of };
    });
    write.typed(key, unitPrice);
  }

  const ask = (a?: Anchor | null) => (!hold && !editing && a ? familyPriceOffer(lines, a) : null);
  const own = ask(anchor);
  // the added line is gone, or not one of the family: the question it took over is asked again
  const at = own ? anchor : (anchor?.open ?? anchor);
  const offer = own ?? ask(anchor?.open);
  // Undo ends only at a customer change (or with the page). It reaches only a line that is still the
  // product, unit and price the tap left behind.
  const back = new Map(
    done?.lines
      .filter((was) =>
        lines.some(
          (l) =>
            l.key === was.key &&
            l.productId === was.productId &&
            l.size === was.size &&
            l.price === done.target,
        ),
      )
      .map((was) => [was.key, was]),
  );
  // Beside a newer offer; else under the typed line, or the last moved line still there.
  const has = (key: string) => lines.some((l) => l.key === key);
  const doneAt =
    done &&
    ((offer && at?.key) ||
      (has(done.anchor.key)
        ? done.anchor.key
        : [...done.lines].reverse().find((was) => has(was.key))?.key));

  /**
   * After any press the cursor leaves the button and any price box, so a scan presses nothing and
   * writes no price: to the status line at once, then to the scan field where there is one.
   */
  function offButton(e: React.MouseEvent<HTMLElement>) {
    const line = e.currentTarget.parentElement;
    line?.querySelector("span")?.focus();
    // once the lines have grown: back into view, clear of the bar (the page's scroll padding)
    setTimeout(() => line?.isConnected && line.scrollIntoView?.({ block: "nearest" }), 60);
    // a phone's keyboard would rise over the page, so no field takes the cursor there
    if (!isTouchFirst()) toScan?.();
  }

  function apply(e: React.MouseEvent<HTMLElement>) {
    if (!offer || !at || tooSoon()) return;
    tappedAt.current = Date.now();
    offButton(e);
    const movers = new Set(offer.movers);
    setDone({
      anchor: at,
      target: offer.target,
      byLine: offer.byLine,
      lines: lines.filter((l) => movers.has(l.key)),
      discounted: lines.filter((l) => l.stays === STAYS.discount).map((l) => l.key),
    });
    // an added line's offer stays one: its own price (maybe special) is never read as typed
    setAnchor(
      at.before === null
        ? { key: at.key, before: null }
        : { ...at, before: offer.target, of: sizeOf(at.key) },
    );
    setUndone(undefined);
    setUndoneOne(undefined);
    setSeq(seq + 1);
    write.move(movers, offer.target);
  }

  function undo(e: React.MouseEvent<HTMLElement>) {
    if (!done || tooSoon()) return;
    tappedAt.current = Date.now();
    offButton(e);
    write.restore(new Map([...back].map(([key, was]) => [key, was.item])));
    if (!offer) setAnchor(done.anchor); // a newer offer stands
    setUndone(doneAt || undefined);
    setSeq(seq - 1);
    setDone(null);
  }

  /** One line back to its price; the others keep theirs, and a question that isn't open doesn't open. */
  function undoOne(e: React.MouseEvent<HTMLElement>, was: FamilyLine<T>) {
    if (tooSoon()) return;
    tappedAt.current = Date.now();
    offButton(e);
    write.restore(new Map([[was.key, was.item]]));
    setDone((d) => d && { ...d, lines: d.lines.filter((l) => l.key !== was.key) });
    if (!offer && !editing) setAnchor(null);
    setUndoneOne(was.key);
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
    const offerHere =
      at?.key === key && offer
        ? offerAt(at, offer)
        : undone === key &&
          !offer && <FamilyPriceOffer key={seq + 1} text="The earlier prices are back." />;
    const was = back.get(key);
    // The new offer first, the Undo under it.
    return (
      <>
        {offerHere}
        {undoHere}
        {(was || undoneOne === key) && (
          <FamilyPriceOffer
            key="one"
            quiet
            text={was ? `Was ${money(was.price)}.` : "The earlier price is back."}
            action={was && "Undo"}
            label={was && `Undo ${was.flavor ?? was.name}: back to ${money(was.price)}`}
            onAction={was && ((e) => undoOne(e, was))}
            onScanKey={toScan && (() => toScan(true))}
          />
        )}
      </>
    );
  }

  function undoAt({ target, byLine, lines: moved, discounted }: Done<T>) {
    const now = lines.map((l) =>
      l.saved && !l.stays && discounted.includes(l.key) ? { ...l, stays: STAYS.discount } : l,
    );
    const family = moved[0].familyName;
    const was = [...back.values()].map((l) => l.price);
    const same = was.every((p) => p === was[0]);
    // a question on the same family already names them
    const asked = offer && lines.find((l) => l.key === at?.key)?.family === moved[0].family;
    return (
      <FamilyPriceOffer
        key={seq}
        text={`You set ${back.size} ${family} ${nouns(back.size, byLine)} to ${money(target)}.${asked ? "" : stayNotes(now, moved[0], target)}`}
        action={`Undo: back to ${same ? money(was[0]) : "earlier prices"}`}
        onAction={undo}
        onScanKey={toScan && (() => toScan(true))}
      />
    );
  }

  function offerAt(
    anchor: Anchor,
    offer: NonNullable<ReturnType<typeof familyPriceOffer<FamilyLine<T>>>>,
  ) {
    const n = offer.movers.length;
    const at = money(offer.target);
    const added = anchor.before === null;
    const range =
      offer.min === offer.max ? money(offer.min) : `${money(offer.min)} to ${money(offer.max)}`;
    const still = offer.min === offer.max ? "still " : "";
    const me = lines.find((l) => l.key === anchor.key)!;
    const notes = stayNotes(lines, me, offer.target);
    const some = offer.stayers.length > 0 || !!notes;
    const otherSizes = lines.filter(
      (l) =>
        l.stays &&
        l.family === me.family &&
        l.size &&
        l.size !== me.size &&
        l.price !== offer.target,
    );
    const movers = lines.filter((l) => offer.movers.includes(l.key));
    const names = [...new Set(movers.map((l) => l.flavor ?? l.name))];
    const who = added ? `${n} ${nouns(n, offer.byLine)}` : theOther(n, offer.byLine, some);
    return (
      <FamilyPriceOffer
        key={seq + 1}
        onScanKey={toScan && (() => toScan(true))}
        text={
          (added ? `You set ${at} for this family. ` : "") +
          `${who} ${n === 1 ? "is" : "are"} ${still}${range}` +
          stayWords(offer.stayers) +
          notes +
          sizeWords([...offer.otherSizes, ...otherSizes])
        }
        names={names.sort((a, b) => a.localeCompare(b)).join(" · ")}
        action={n === 1 ? `Make it ${at} too` : `Make the ${added ? "" : "other "}${n} ${at}`}
        onAction={apply}
      />
    );
  }

  return {
    under,
    /** This line has its own "Was" and Undo here. */
    was: (key: string) => back.has(key),
    typed,
    /** The page read its lines again: the old prices are no longer the ones to go back to. */
    reset: () => {
      setAnchor(null);
      setDone(null);
      forget();
    },
    /** Another document in the same window: its first customer is no customer change. */
    restart: () => {
      setAnchor(null);
      setDone(null);
      forget();
      lastCustomer.current = undefined;
    },
    /** "Use this price" from the history: typing and leaving the box in one. */
    used: (key: string, unitPrice: number) => {
      typed(key, unitPrice);
      setEditing(false);
    },
    /** "Back to $tier": the line is no longer a typed price. */
    back: (key: string, unitPrice: number) => {
      typed(key, unitPrice);
      setEditing(false);
      write.untype?.(key);
    },
    /** The box was left. The offer pushes rows down, so it never lands under a press. */
    leave: () => afterPress.run(() => setEditing(false)),
  };
}
