import { PriceType } from "@prisma/client";
import {
  allocateFreeUnits,
  applyBestPromotion,
  computeLineSubtotal,
  normalizeBoxesPieces,
  packFromOwnSplit,
  promotionMatchesProduct,
  roundMoney,
  type CustomerLayerPrice,
} from "@routeflow/pricing";
import { assertSafeTextCell } from "../common/safe-text-cell";
import { piecesDenominated } from "./buyer-denomination";
import { rescaleBogoFreeUnits, resolveBuyerLinePrice } from "./buyer-merge-pricing";
import { isDriverCaller, linesPriceAtCustomerTier } from "./driver-line-price";
import type { PromotionRule } from "@routeflow/pricing";
import { pricedAtOf, type PricedLine } from "./priced-at";
import type { SalePromos } from "./promotion-rules";
import { planSplitPromos, type SplitPromoGroup } from "./split-promo-group";

/**
 * Row 497 (SA ruling, option B): a buyer's FULL-LIST replace of PACK lines (updateOrderItems, CUSTOMER branch)
 * recreates every line, and used to re-price each one at the buyer's current tier, so an operator override on a
 * line the buyer left alone was lost. `keptOverrideFor` is the one answer to "does this entry keep its stored
 * price": only an UNCHANGED line (same product, same unit, paired to its stored line by the one pairing helper)
 * that carries an OVERRIDE keeps unitPrice / priceType / originalPrice / overrideReason / overriddenBy. A PLAIN
 * tier line (STANDARD, SPECIAL without a reason, PROMO) whose quantity changed keeps its price unless today's is
 * lower (W-2973, below; a Case line: `buildUnitLine`), and a new line or a changed product / unit prices fresh.
 * W-3131: on a customer's save, an UNTOUCHED line (same quantity) never gets dearer because prices, tiers, layers or
 * deals changed: it stays as stored unless today's rules make it cheaper. W-2973: nor does one with a NEW count, the
 * added units included; a quantity break the lower count loses comes off the list price of then (`soldPriceOf`). A product
 * on several lines: each at its own price, its deals counted over the lines together (`priceProduct`).
 * W-3100: a box line whose product was REPACKED since (`linePackOf`) keeps its pack and its price whatever the price type;
 * today's price of one without an agreed price is worked out from that price and today's promotions, in its own pack.
 * The subtotal is NOT decided here: the caller feeds the kept price through `computeLineSubtotal`, so a boxed
 * line is prorated by box and a changed quantity is recomputed (never `qty * unitPrice`).
 */

/** The columns of a LOCKED stored line this rule reads (all in the diff branch's held-line select). */
export interface HeldPriceLine {
  productId?: string | null;
  unitLabel?: string | null;
  /** The sale-time box size snapshot on a box-split line; null on a box-unaware (selling-unit) line. */
  unitsPerBox?: unknown;
  /** Set on a box-split line. With no `unitsPerBox` snapshot it is a legacy row whose box size is unknown. */
  boxes?: unknown;
  pieces?: unknown;
  status?: string | null;
  /** The stored quantity (the old unit count of a driver's kept line, when it is not box-split). */
  qty?: unknown;
  /** The sale-time BUY_N_GET_M free units the stored line earned. */
  promoFreeUnits?: unknown;
  unitPrice?: unknown;
  priceType?: string | null;
  originalPrice?: unknown;
  overrideReason?: string | null;
  overriddenBy?: string | null;
  pricedAt?: unknown;
  createdAt?: unknown;
}

export interface KeptOverride {
  /** Shaped like `resolveBuyerLinePrice`'s answer: a kept line never earns free units. */
  price: {
    unitPrice: number;
    originalPrice: number | null;
    priceType: PriceType;
    freeUnits: number;
  };
  /** Spread into the line's create data. */
  stamp: { overrideReason: string | null; overriddenBy: string | null; pricedAt?: Date | null };
}

/** An operator's decision on the line: DISCOUNTED / MANUAL, or SPECIAL with a reason on file. */
export const isStoredOverride = (l: Pick<HeldPriceLine, "priceType" | "overrideReason">): boolean =>
  l.priceType === PriceType.DISCOUNTED ||
  l.priceType === PriceType.MANUAL ||
  (l.priceType === PriceType.SPECIAL && !!l.overrideReason?.trim());

/**
 * Internal, never DTO fields. `packLineId`: quantity added beside that line, sold in its pack and at its list price.
 * `raisedFrom`: quantity a category tax split off that line's raise; it takes that line's price.
 */
type PairedItem = {
  productId?: string | null;
  sourceLineId?: string;
  packLineId?: string;
  raisedFrom?: string;
  unitLabel?: string | null;
};

/** The pack a box line was SOLD in: its snapshot, else its own split. Null = none known. */
function soldPackOf(l: HeldPriceLine): number | null {
  if (l.boxes == null && l.pieces == null) return null;
  const snapshot = Number(l.unitsPerBox ?? 0);
  if (snapshot > 1) return snapshot;
  const split = { boxes: Number(l.boxes ?? 0), pieces: Number(l.pieces ?? 0) };
  return packFromOwnSplit({ qty: Number(l.qty), ...split });
}

/** Somebody gave this price; no promotion and no new quantity moves it. */
const isAgreed = (l: HeldPriceLine) => isStoredOverride(l) || l.overriddenBy != null;

/** The line's price before a promotion or an agreed price came off it. */
const listedPriceOf = (l: HeldPriceLine) =>
  Number((l.priceType === PriceType.PROMO || isAgreed(l) ? l.originalPrice : null) ?? l.unitPrice);

/** Two rows are the same sale: product, pack, and the price with who gave it and why (a promotion comes and goes). */
const saleOf = (l: HeldPriceLine) =>
  JSON.stringify([
    l.productId,
    soldPackOf(l),
    listedPriceOf(l),
    isAgreed(l) && [Number(l.unitPrice), l.priceType, l.overrideReason, l.overriddenBy],
  ]);

/**
 * W-3100: the locked lines, also under the id an entry knows them by. A save that landed between this one's read (`read`)
 * and its lock re-created the lines under new ids; an entry whose line is gone means the live line that is the SAME sale.
 * Each live line stands for one entry at most, never for one another entry names itself.
 */
export function heldByName<L extends HeldPriceLine>(
  held: ReadonlyMap<string, L>,
  read: ReadonlyArray<HeldPriceLine & { id: string }>,
  items: ReadonlyArray<PairedItem>,
): ReadonlyMap<string, L> {
  const out = new Map(held);
  const named = new Set(items.map((i) => i.sourceLineId));
  const gone = read.filter((l) => named.has(l.id) && !held.has(l.id));
  const free = [...held]
    .filter(([id, l]) => !named.has(id) && l.status !== "CANCELLED" && !l.unitLabel)
    .map(([, l]) => l);
  const same = (a: HeldPriceLine, b: HeldPriceLine) => saleOf(a) === saleOf(b);
  const identical = (a: HeldPriceLine, b: HeldPriceLine) =>
    same(a, b) && Number(a.qty) === Number(b.qty) && Number(a.unitPrice) === Number(b.unitPrice);
  for (const match of [identical, same]) {
    for (const was of gone) {
      const at = out.has(was.id) ? -1 : free.findIndex((l) => match(was, l));
      if (at >= 0) out.set(was.id, free.splice(at, 1)[0]);
    }
  }
  return out;
}

/** The live stored PACK line this entry re-lists, or adds to (same product, no unit label), if any. */
export function ownLineOf<L extends HeldPriceLine>(item: PairedItem, held: ReadonlyMap<string, L>) {
  const own = held.get(item.sourceLineId ?? item.packLineId ?? "");
  if (!own || own.status === "CANCELLED" || own.unitPrice == null) return null;
  if (own.productId !== item.productId) return null; // a changed product is a new sale
  if ((own.unitLabel ?? null) !== null || (item.unitLabel ?? null) !== null) return null; // pack lines only
  return own;
}

/**
 * W-3100: the pack a replaced line is split and priced in: the one its box line was SOLD in (its snapshot, else its own
 * split; its price is per THAT box), else the product's pack today (0 = none).
 */
export function linePackOf(
  item: PairedItem,
  held: ReadonlyMap<string, HeldPriceLine>,
  liveUnitsPerBox: unknown,
): number {
  const own = ownLineOf(item, held);
  return (own && soldPackOf(own)) ?? Number(liveUnitsPerBox ?? 0);
}

/**
 * `item.sourceLineId` is set by the pairing helper (`pairEditLines`, or the buyer cart fold); `held` is the
 * order's lines read UNDER the row lock. Null for everything that is not an unchanged stored override.
 */
export function keptOverrideFor(
  item: PairedItem,
  held: ReadonlyMap<string, HeldPriceLine>,
  /** The product's LIVE box size: the replace re-splits at it, unless the line has its own (`linePackOf`). */
  liveUnitsPerBox?: unknown,
  /**
   * B1036 (ruling 2026-10-03, forward-only), a DRIVER's full list only: a re-listed line keeps its stored price whatever the
   * price type (a tier line too, not just an override). Its BUY_N_GET_M free units are re-derived for the NEW quantity by this
   * callback, exactly as the diff qty edit does (`rescaleBogoFreeUnits`). W-3100: a repacked line's too, customer or driver.
   */
  keptFreeUnits?: (own: HeldPriceLine) => number,
): KeptOverride | null {
  const own = ownLineOf(item, held);
  if (!own) return null;
  if (linePackOf(item, held, liveUnitsPerBox) === Number(liveUnitsPerBox ?? 0)) {
    if (!keptFreeUnits && !isStoredOverride(own)) return null;
    // Fail closed: a legacy box-split row with no snapshot of the box size its price was set at prices fresh, and so does
    // a snapshot that is no pack (0 or 1) and not the product's.
    if (own.boxes != null && own.unitsPerBox == null) return null;
    if (own.unitsPerBox != null && Number(own.unitsPerBox) !== Number(liveUnitsPerBox ?? 0))
      return null;
  }
  return {
    price: {
      unitPrice: Number(own.unitPrice),
      originalPrice: own.originalPrice == null ? null : Number(own.originalPrice),
      priceType: own.priceType as PriceType,
      freeUnits: keptFreeUnits ? keptFreeUnits(own) : 0,
    },
    stamp: { overrideReason: own.overrideReason ?? null, overriddenBy: own.overriddenBy ?? null },
  };
}

/**
 * The entries of a replace payload that price at the tier (not kept). A kept override never combines with a
 * promotion, so it must stay OUT of `planSplitPromos`: left in, it takes the oldest line's share of a product's
 * free units and returns without ever asking for it, and the units vanish.
 */
export function dropKeptOverrides<T extends { productId?: string | null; sourceLineId?: string }>(
  items: ReadonlyArray<T>,
  held: ReadonlyMap<string, HeldPriceLine>,
  productMap: ReadonlyMap<string, { unitsPerBox?: unknown }>,
): T[] {
  return items.filter((i) => !keptOverrideFor(i, held, livePackOf(productMap, i.productId)));
}
const livePackOf = (
  products: ReadonlyMap<string, { unitsPerBox?: unknown }>,
  id: string | null | undefined,
) => products.get(id ?? "")?.unitsPerBox;

/**
 * `planSplitPromos` over the entries that price at the tier (see `dropKeptOverrides`), per product. W-3100: a repacked line
 * and the quantity added beside it (`packLineId`) earn a promotion together too, in their own pack: per line id.
 */
export function planPromos(
  items: ReadonlyArray<PairedItem & { qty?: number }>,
  held: ReadonlyMap<string, HeldPriceLine>,
  lineItems: Parameters<typeof planSplitPromos>[1] | undefined,
  productMap: ReadonlyMap<string, { unitsPerBox?: unknown }>,
  pieceDenominated: ReadonlySet<string>,
  namesLines: boolean,
): CustomerGroups {
  const plan = (of: typeof items, packs: typeof productMap) =>
    planSplitPromos(of, lineItems ?? [], packs, pieceDenominated, namesLines);
  const groups = plan(dropKeptOverrides(items, held, productMap), productMap);
  for (const added of items) {
    const own = added.packLineId && ownLineOf(added, held);
    if (!own || isAgreed(own)) continue;
    const pair = items.filter((i) => (i.sourceLineId ?? i.packLineId) === added.packLineId);
    const pack = new Map([[added.productId!, { unitsPerBox: linePackOf(added, held, 0) }]]);
    const group = plan(pair, pack).get(added.productId!);
    if (group) groups.set(added.packLineId!, group);
  }
  // W-2973: every entry of a product as it will be written, and the plain pack lines it had (`held` may know a line by
  // two ids): `priceProduct` prices them together
  const stored = [...new Set(held.values())].filter(
    (l) => l.status !== "CANCELLED" && !l.unitLabel && !isAgreed(l),
  );
  const packs = new Map<string, SoldProduct>();
  const products = new Map<object, SoldProduct>();
  for (const item of items) {
    const { productId, qty } = item;
    if (!qty || !productId) continue;
    const livePack = livePackOf(productMap, productId);
    const unitsPerBox = linePackOf(item, held, livePack);
    const split =
      unitsPerBox > 1 && piecesDenominated(lineItems, item, pieceDenominated, true, namesLines)
        ? normalizeBoxesPieces({ qty, unitsPerBox })
        : null;
    const inPack = (l: HeldPriceLine) => (soldPackOf(l) ?? Number(livePack ?? 0)) === unitsPerBox;
    const was = stored.filter((l) => l.productId === productId && inPack(l));
    const product = packs.get(`${productId} ${unitsPerBox}`) ?? { entries: [], was };
    product.entries.push({
      item: item as SoldEntry["item"],
      qty: split?.qty ?? qty,
      qtyPieces: split?.qty ?? qty * Math.max(1, unitsPerBox),
      qtyUnits: split?.boxes ?? qty,
      denomination: { boxes: split?.boxes ?? null, pieces: split?.pieces ?? null, unitsPerBox },
    });
    packs.set(`${productId} ${unitsPerBox}`, product);
    products.set(item, product);
  }
  // a raise the category tax split in two, as one entry again: priced first, split afterwards
  const halves = items.filter((i) => i.raisedFrom);
  const whole = items.flatMap((i) => {
    if (i.raisedFrom) return [];
    const half = halves.find((h) => h.raisedFrom === i.sourceLineId);
    return half ? { ...i, qty: Number(i.qty) + Number(half.qty) } : i;
  });
  const unsplit = halves.length
    ? planPromos(whole, held, lineItems, productMap, pieceDenominated, namesLines)
    : undefined;
  return Object.assign(groups, { products, priced: new Map<object, ReplacedLine>(), unsplit });
}

/**
 * Row 496: a typed `overrideReason` is printed on exports, so one a spreadsheet would run as a formula is
 * refused 400 TEXT_CELL_FORMULA_LEAD before any write. Change-only (assertSafeTextCell's rule): a reason that
 * merely echoes the stored line's own never blocks an unrelated edit.
 */
export function assertSafeOverrideReasons(
  items: ReadonlyArray<{
    id?: string;
    /** A fold entry names its stored line this way; the buyer's items edit by `orderItemId`. */
    sourceLineId?: string;
    orderItemId?: string;
    overrideReason?: string | null;
  }>,
  stored: ReadonlyArray<{ id: string; overrideReason?: string | null }>,
): void {
  const byId = new Map(stored.map((l) => [l.id, l]));
  for (const it of items) {
    const own = byId.get(it.id ?? it.sourceLineId ?? it.orderItemId ?? "");
    assertSafeTextCell(
      {
        overrideReason:
          typeof it.overrideReason === "string" ? it.overrideReason.trim() : undefined,
      },
      {
        overrideReason:
          typeof own?.overrideReason === "string" ? own.overrideReason.trim() : undefined,
      },
    );
  }
}

/** One entry of a customer's list, as it will be written. */
type SoldEntry = { qty: number } & Pick<
  ReplacedLineArgs,
  "item" | "qtyPieces" | "qtyUnits" | "denomination"
>;
type SoldProduct = { entries: SoldEntry[]; was: HeldPriceLine[] };
/** A customer's list: each entry's product in its pack, the answers once asked for, and the list with no raise split (W-2973). */
type CustomerGroups = Map<string, SplitPromoGroup> & {
  products: ReadonlyMap<object, SoldProduct>;
  priced: Map<object, ReplacedLine>;
  unsplit?: CustomerGroups;
};

type ReplacedLineArgs = {
  product: { id: string; category: string | null; pricePerUnit: unknown; unitsPerBox?: unknown };
  item: PairedItem & { productId: string };
  held: ReadonlyMap<string, HeldPriceLine>;
  isBuyerEdit: boolean;
  /**
   * B1036: the acting principal. A DRIVER's full list (`linesPriceAtCustomerTier`) resolves the same tier chain as the
   * buyer's, but keeps a re-listed line's stored price and re-derives its free units for the new quantity.
   */
  user?: { role?: string } | null;
  /** The live BUY_N_GET_M promotions the diff qty edit rescales with (orders.service.ts `bogoPromos`). */
  bogoPromos?: PromotionRule[];
  /** From `planPromos` for a customer's list; a plain map for everybody else's. */
  groups: ReadonlyMap<string, SplitPromoGroup> & Partial<CustomerGroups>;
  tier: number;
  /** S19, flag.units_prices_v2 only: the pack's customer-layer price (above sticky history and the tier price). */
  layer?: CustomerLayerPrice | null;
  buyerPromos: SalePromos;
  qtyPieces: number;
  qtyUnits: number;
  stickyPrice: number | null;
  denomination: { boxes: number | null; pieces: number | null; unitsPerBox: number };
};
type ReplacedLine = { priced: KeptOverride["price"]; stamp?: KeptOverride["stamp"] };

/** The free units a stored line keeps at its new quantity: today's rule if one runs, else what it earned. */
const earnedFreeUnits = (a: ReplacedLineArgs, kept: HeldPriceLine) =>
  earnedOf(a, [kept], a.qtyUnits);

/** The same of the lines of one product together. */
function earnedOf(a: ReplacedLineArgs, kept: HeldPriceLine[], newUnits: number): number {
  const storedFreeUnits = sum(kept.map((l) => Number(l.promoFreeUnits ?? 0)));
  const oldUnits = sum(kept.map((l) => Number(l.boxes ?? l.qty)));
  // A full-list re-send re-lists lines nobody touched: an unchanged quantity keeps its stored free units,
  // as the diff path leaves an untouched line alone (a live rule must not re-bill it).
  if (newUnits === oldUnits) return Math.max(0, storedFreeUnits);
  return rescaleBogoFreeUnits({
    promos: (a.isBuyerEdit ? a.buyerPromos : a.bogoPromos) ?? [],
    productId: a.product.id,
    category: a.product.category,
    unitPrice: Number(kept[0].unitPrice),
    storedFreeUnits,
    oldUnits,
    newUnits,
  });
}

const sum = (n: number[]) => n.reduce((x, y) => x + y, 0);

const amountOf = (a: ReplacedLineArgs, qty: number, p: ReplacedLine["priced"]) =>
  computeLineSubtotal({
    unitPrice: p.unitPrice,
    qty,
    ...a.denomination,
    freeUnits: p.freeUnits,
  });

/**
 * W-3131 (owner): a customer keeps the free units they earned from a deal that ended, at any new quantity, as in
 * the staff save. Never on top of a price deal of today: whichever of the two costs less.
 */
function withEarnedFree(
  a: ReplacedLineArgs,
  own: HeldPriceLine,
  qty: number,
  now: ReplacedLine,
): ReplacedLine {
  const ctx = { productId: a.product.id, category: a.product.category, qtyPieces: 0, qtyUnits: 0 };
  const running = a.buyerPromos.some(
    (p) => p.type === "BUY_N_GET_M" && promotionMatchesProduct(p, ctx),
  );
  if (running) return now;
  const freeUnits = earnedFreeUnits(a, own);
  const { priceType, originalPrice, unitPrice } = now.priced;
  const priced =
    priceType === PriceType.PROMO && originalPrice != null
      ? { unitPrice: originalPrice, originalPrice: null, priceType: PriceType.STANDARD, freeUnits }
      : { unitPrice, originalPrice, priceType, freeUnits };
  return amountOf(a, qty, priced) < amountOf(a, qty, now.priced) ? { ...now, priced } : now;
}

/**
 * The price (and, for a kept override, the stamp) of one line of a replace-all payload. A BUYER's line takes its
 * tier price plus the best promotion, unless it is an unchanged stored override (`keptOverrideFor`). A DRIVER's
 * (B1036) takes the same tier chain, but a line already on the order keeps its stored price (`keptOverrideFor`'s `keptFreeUnits`).
 * Anyone else keeps the list price. A split-promo group (`planPromos`) shares one product's promotion across its lines.
 */
export function priceReplacedLine(a: ReplacedLineArgs): ReplacedLine {
  const { products, priced } = a.groups;
  const product = products?.get(a.item);
  const livePack = a.product.unitsPerBox;
  if (!product || !priced) return priceAfresh(a, livePack);
  if (!priced.has(a.item)) priceProduct(a, livePack, product, priced);
  return priced.get(a.item)!;
}

/**
 * W-2973: a product in a customer's save has two whole answers, and the cheaper one is saved: today's rules for every line,
 * or what was agreed. Agreed: each line at the price it was sold at, unless today's is lower for that line alone. Free units,
 * and a break that only the lines together reach, belong to the product: there the old prices stay.
 */
function priceProduct(
  a: ReplacedLineArgs,
  livePack: unknown,
  { entries, was }: SoldProduct,
  out: Map<object, ReplacedLine>,
) {
  const { unsplit } = a.groups;
  const lines = entries.map((e) => {
    const of = { ...a, ...e };
    const own = ownLineOf(e.item, a.held);
    const changed = e.qty !== Number(own?.qty);
    const fresh = priceAfresh(of, livePack);
    const now =
      own && changed && !unsplit && was.length < 2 ? withEarnedFree(of, own, e.qty, fresh) : fresh;
    return { ...e, of, own, changed, now, old: now, agreed: own != null && isAgreed(own) };
  });
  type Line = (typeof lines)[number];
  const cost = (l: Line, as: "now" | "old") => amountOf(l.of, l.qty, l[as].priced);
  // no longer counted as it was sold, or a legacy split that cannot say its pack (it cannot be written back as it was)
  const lost = ({ own, changed, denomination }: Line) =>
    own != null &&
    ((changed && (own.boxes == null) !== (denomination.boxes == null)) ||
      (own.boxes != null && soldPackOf(own) == null));
  if (unsplit) for (const l of lines) l.old = ofWhole(l, lines, unsplit);
  else if (!lines.some(lost)) {
    const plain = lines.filter((l) => !l.agreed);
    const kept = plain.filter((l) => l.own);
    const moved = kept.length !== was.length || kept.some((l) => l.changed);
    const pack = Math.max(1, Number(livePack ?? 0));
    const pieces = {
      was: sum(was.map((l) => Number(l.qty) * (l.boxes == null ? pack : 1))),
      now: sum(plain.map((l) => l.qtyPieces)),
    };
    const units = kept.map((l) => l.qtyUnits);
    const free = kept.length ? earnedOf(a, was, sum(units)) : 0;
    const shares = allocateFreeUnits(free, units);
    for (const l of lines) {
      if (!l.own) continue;
      const shared = moved && !l.agreed;
      const freeUnits = shared ? shares[kept.indexOf(l)] : earnedFreeUnits(l.of, l.own);
      const { overrideReason = null, overriddenBy = null } = l.own;
      const priced = { ...soldPriceOf(a, l.own, pieces, free), freeUnits };
      l.old = { priced, stamp: { overrideReason, overriddenBy } };
    }
    const isLower = (l: Line) => cost(l, "now") < cost(l, "old");
    const alone = sum(plain.filter(isLower).map((l) => l.qtyPieces));
    const ctx = { productId: a.product.id, category: a.product.category, qtyUnits: 0 };
    const together =
      plain.some((l) => l.now.priced.freeUnits > 0 || l.old.priced.freeUnits > 0) ||
      a.buyerPromos.some(
        (p) =>
          p.type === "QTY_BREAK" &&
          alone < Number(p.minQty) &&
          pieces.now >= Number(p.minQty) &&
          promotionMatchesProduct(p, { ...ctx, qtyPieces: pieces.now }),
      );
    for (const l of lines) if ((l.agreed || !together) && isLower(l)) l.old = l.now;
  }
  const total = (as: "now" | "old") => roundMoney(sum(lines.map((l) => cost(l, as))));
  const cheaper = total("now") < total("old") ? "now" : "old";
  for (const l of lines) out.set(l.item, l[cheaper]);
}

/** One half of a split raise, or any other line: priced in the list with no split, the free units then shared by the halves. */
function ofWhole(
  l: SoldEntry & { of: ReplacedLineArgs },
  lines: SoldEntry[],
  unsplit: CustomerGroups,
): ReplacedLine {
  const idOf = (i: PairedItem) => i.sourceLineId ?? i.raisedFrom ?? i;
  const same = (e: SoldEntry) => idOf(e.item) === idOf(l.item);
  const item = [...unsplit.products.keys()].find((i) => idOf(i) === idOf(l.item))!;
  const whole = unsplit.products.get(item)!.entries.find(same)!;
  const { priced, stamp } = priceReplacedLine({ ...l.of, ...whole, groups: unsplit });
  const halves = lines.filter(same);
  const units = halves.map((h) => h.qtyUnits);
  const freeUnits = allocateFreeUnits(priced.freeUnits, units)[halves.indexOf(l)];
  const from = l.of.held.get(l.item.raisedFrom ?? "") as PricedLine | undefined;
  const pricedAt = from && { pricedAt: pricedAtOf(from) };
  return { priced: { ...priced, freeUnits }, stamp: stamp && { ...stamp, ...pricedAt } };
}

/** The price a line was sold at. One that a quantity break gave is read again when the product's count went down. */
function soldPriceOf(
  a: ReplacedLineArgs,
  own: HeldPriceLine,
  pieces: { was: number; now: number },
  free: number,
) {
  const unitPrice = Number(own.unitPrice);
  const originalPrice = own.originalPrice == null ? null : Number(own.originalPrice);
  const sold = { unitPrice, originalPrice, priceType: own.priceType as PriceType };
  if (pieces.now >= pieces.was || own.priceType !== PriceType.PROMO) return sold;
  // the last free unit went: a plain line again
  if (originalPrice == null) return free > 0 ? sold : { ...sold, priceType: PriceType.STANDARD };
  const at = (qtyPieces: number, rules: PromotionRule[]) =>
    applyBestPromotion(originalPrice, rules, {
      productId: a.product.id,
      category: a.product.category,
      qtyPieces,
      qtyUnits: 1,
    });
  // none loaded (a save that landed meanwhile gave this line its first promotion): the running ones
  const ran: NonNullable<SalePromos["ran"]> = a.buyerPromos.ran ?? a.buyerPromos;
  const isBreak = (p: PromotionRule) => p.type === "QTY_BREAK";
  // any day's break counts here: the line of an old joined order has the day of the join for its price's
  const byBreak = ran.some((p) => isBreak(p) && at(pieces.was, [p]).unitPrice === unitPrice);
  // a flat deal that ran when this price was chosen gives it at any count; a deal of another day gives nothing
  const chosen = pricedAtOf(own as PricedLine)!;
  const then = ran.filter((p) => !(p.from! > chosen || p.to! < chosen));
  const flat = then.filter((p) => !isBreak(p));
  if (!byBreak || at(pieces.now, flat).unitPrice === unitPrice) return sold;
  const { appliedPromoId, ...price } = at(pieces.now, then.filter(isBreak));
  return { ...price, priceType: appliedPromoId ? PriceType.PROMO : PriceType.STANDARD };
}

/** The line as a fresh sale of this edit would be written. */
function priceAfresh(a: ReplacedLineArgs, livePack: unknown): ReplacedLine {
  const driverEdit = !a.isBuyerEdit && isDriverCaller(a.user);
  const own = ownLineOf(a.item, a.held);
  const repacked = own != null && linePackOf(a.item, a.held, livePack) !== Number(livePack ?? 0);
  const pair = a.groups.get(a.item.sourceLineId ?? a.item.packLineId ?? "");
  if (
    repacked &&
    (a.item.packLineId ||
      (a.isBuyerEdit && !isAgreed(own) && (pair || a.qtyPieces !== Number(own.qty))))
  ) {
    // W-3100: a new quantity of a repacked line: what an unmoved pack would give, from the price it was sold at.
    const { originalPrice, priceType } = own;
    const aboveList = Number(own.unitPrice) > Number(originalPrice ?? 0);
    if (a.isBuyerEdit && priceType === PriceType.MANUAL && aboveList) {
      // An above-list price sticks on the customer's own save, without promotions (`resolveBuyerLinePrice`).
      const base = originalPrice == null ? null : Number(originalPrice);
      return {
        priced: { unitPrice: Number(own.unitPrice), originalPrice: base, priceType, freeUnits: 0 },
      };
    }
    const { denomination, ...of } = pair ?? a;
    const promo = applyBestPromotion(listedPriceOf(own), a.buyerPromos, {
      productId: a.product.id,
      category: a.product.category,
      qtyPieces: of.qtyPieces,
      qtyUnits: of.qtyUnits,
      ...denomination,
    });
    const special = own.priceType === PriceType.SPECIAL && !isAgreed(own);
    const plain = special
      ? { originalPrice: Number(own.originalPrice), priceType: PriceType.SPECIAL }
      : { originalPrice: null, priceType: PriceType.STANDARD };
    return {
      priced: {
        ...(promo.appliedPromoId
          ? { originalPrice: promo.originalPrice, priceType: PriceType.PROMO }
          : plain),
        unitPrice: promo.unitPrice,
        freeUnits: pair ? pair.share(a.item, promo.freeUnits) : promo.freeUnits,
      },
    };
  }
  const keptFreeUnits = (kept: HeldPriceLine) => earnedFreeUnits(a, kept);
  const kept =
    a.isBuyerEdit || driverEdit
      ? keptOverrideFor(
          a.item,
          a.held,
          livePack,
          driverEdit || repacked ? keptFreeUnits : undefined,
        )
      : null;
  if (kept) return { priced: kept.price, stamp: kept.stamp };
  const atTier = a.isBuyerEdit || linesPriceAtCustomerTier(a.user);
  const group = a.groups.get(a.product.id);
  const raw = atTier
    ? resolveBuyerLinePrice(
        a.product,
        a.tier,
        a.buyerPromos,
        group?.qtyPieces ?? a.qtyPieces,
        group?.qtyUnits ?? a.qtyUnits,
        a.stickyPrice,
        // REG-B109: the exact denomination this line bills with.
        group?.denomination ?? a.denomination,
        a.layer,
      )
    : {
        unitPrice: Number(a.product.pricePerUnit),
        originalPrice: null as number | null,
        priceType: PriceType.STANDARD,
        freeUnits: 0,
      };
  return {
    priced: group ? { ...raw, freeUnits: group.share(a.item, raw.freeUnits) } : raw,
  };
}
