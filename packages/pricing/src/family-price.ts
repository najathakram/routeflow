/**
 * W-3138: one price for all flavors of a family on one document. Pure: plain lines in; the price, the
 * lines that would move and the ones that stay out. Nothing here moves a price.
 */

export interface FamilyPriceLine {
  key: string;
  productId?: string;
  /** `productFamily` key; undefined = unknown, left out. */
  family?: string;
  /** `familySizeKey`; undefined = unknown, left out. */
  size?: string;
  price: number;
  /** Typed by hand (or moved by a tap). */
  typed: boolean;
  /** The customer's own special price. */
  special: boolean;
  /** A fee, locked, cancelled, returned, billed, or still waiting for its unit. */
  locked?: boolean;
  /** The list price it came in with: a saved line's stored one, else the catalog's. */
  list?: number | null;
  /** Saved without a size of its own: `size` is only the product's size of today. */
  unsized?: boolean;
}

/** The selling unit and size of a line. A price never crosses keys. */
export function familySizeKey(l: {
  unitLabel?: string | null;
  unitFactor?: number | null;
  /** The pack line's selling unit. */
  unit?: string | null;
  unitsPerBox?: number | null;
  productUnitsPerBox?: number | string | null;
}): string | undefined {
  const label = l.unitLabel?.trim().toLowerCase();
  if (label) return l.unitFactor ? `u:${label}:${l.unitFactor}` : undefined;
  const pack = Number(l.unitsPerBox ?? l.productUnitsPerBox ?? 1);
  return `p:${(l.unit ?? "").trim().toLowerCase()}:${pack > 1 ? pack : 1}`;
}

export interface FamilyPriceOffer<T extends FamilyPriceLine = FamilyPriceLine> {
  target: number;
  movers: string[];
  /** Two rows of one flavor are involved: say "lines", not "flavors". */
  byLine: boolean;
  /** The movers' price range. */
  min: number;
  max: number;
  /** Same unit and size, not at the price, not moving. */
  stayers: T[];
  /** Same family in another unit or size, not at the price. */
  otherSizes: T[];
}

const cents = (n: number) => Math.round(n * 100);

/** The price held by the most typed flavors; a tie = none. */
function mostTyped(group: FamilyPriceLine[]): number | undefined {
  const flavors = new Map<number, Set<string>>();
  for (const l of group) {
    if (!l.typed || !(l.price > 0)) continue;
    const at = flavors.get(cents(l.price)) ?? new Set<string>();
    flavors.set(cents(l.price), at.add(l.productId ?? l.key));
  }
  const [first, second] = [...flavors].sort((a, b) => b[1].size - a[1].size);
  return first && first[1].size > (second?.[1].size ?? 0) ? first[0] / 100 : undefined;
}

/**
 * The one offer for the line last typed (`before` = its price before that change) or added (`before`
 * null). `open` = the typed line whose question the added one takes over: its price stays the price
 * offered, and lines at its old price still move. Null = nothing to ask.
 */
export function familyPriceOffer<T extends FamilyPriceLine>(
  lines: readonly T[],
  anchor: { key: string; before: number | null; open?: { key: string; before: number | null } },
): FamilyPriceOffer<T> | null {
  const from = lines.find((l) => l.key === anchor.key);
  if (!from?.family || !from.size || from.locked) return null;
  const family = lines.filter((l) => l.family === from.family && l.size && !l.locked);
  const group = family.filter((l) => l.size === from.size);
  const asked = group.find((l) => l.key === anchor.open?.key);
  const old = anchor.before ?? (asked ? anchor.open!.before : null);
  const target = anchor.before === null ? (asked?.price ?? mostTyped(group)) : from.price;
  if (!target || !(target > 0)) return null;
  const off = group.filter((l) => cents(l.price) !== cents(target) && l.price > 0);
  // A price typed on a line that holds no size goes to another list price only by hand: the boxes may differ.
  const givers =
    anchor.before !== null
      ? [from]
      : asked
        ? [asked]
        : group.filter((l) => l.typed && cents(l.price) === cents(target));
  const fits = (l: T) => givers.every((g) => !g.unsized || (!!g.list && g.list === l.list));
  const moving = off.filter(
    (l) => (old !== null && cents(l.price) === cents(old)) || (!l.typed && !l.special && fits(l)),
  );
  if (!moving.length) return null;
  const ids = moving.map((l) => l.productId ?? l.key);
  return {
    target,
    movers: moving.map((l) => l.key),
    byLine:
      new Set(ids).size < ids.length ||
      (anchor.before !== null && ids.includes(from.productId ?? from.key)),
    min: Math.min(...moving.map((l) => l.price)),
    max: Math.max(...moving.map((l) => l.price)),
    stayers: off.filter((l) => !moving.includes(l)),
    otherSizes: family.filter((l) => l.size !== from.size && cents(l.price) !== cents(target)),
  };
}
