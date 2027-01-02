import { PriceType } from "@prisma/client";
import {
  applyBestPromotion,
  computeLineSubtotal,
  packFromOwnSplit,
  promotionMatchesProduct,
  type CustomerLayerPrice,
} from "@routeflow/pricing";
import { assertSafeTextCell } from "../common/safe-text-cell";
import { countsSingles, withOwnSingles } from "../invoices/loose-line-pack";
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
 * W-3131: on a customer's save, the UNTOUCHED line of a product with ONE line (same quantity) never gets dearer
 * because prices, tiers, layers or deals changed: it stays as stored unless today's rules make it cheaper. W-2973: nor
 * does one with a NEW count, the added units included; a quantity break the lower count loses comes off the list price of
 * then (`soldPriceOf`). A product on two or more lines, stored or sent, is priced by today's rules as before.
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
  stamp: { overrideReason: string | null; overriddenBy: string | null };
}

/** An operator's decision on the line: DISCOUNTED / MANUAL, or SPECIAL with a reason on file. */
export const isStoredOverride = (l: Pick<HeldPriceLine, "priceType" | "overrideReason">): boolean =>
  l.priceType === PriceType.DISCOUNTED ||
  l.priceType === PriceType.MANUAL ||
  (l.priceType === PriceType.SPECIAL && !!l.overrideReason?.trim());

/** `packLineId` (internal, never a DTO field): quantity added beside that line, sold in its pack and at its list price. */
type PairedItem = {
  productId?: string | null;
  /** W-4052, internal: the cart fold's word for a line sold in pieces; "stay": nothing was added to it. */
  loose?: string;
  sourceLineId?: string;
  packLineId?: string;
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

/** The same for a customer's list; each line says whether it counts single pieces (W-4052). */
export async function heldWithSingles(
  db: any,
  held: ReadonlyMap<string, any>,
  order: { lineItems?: Parameters<typeof heldByName>[1] | null },
  items: ReadonlyArray<PairedItem>,
  products: ReadonlyMap<string, { unitsPerBox?: unknown }>,
) {
  const lines = [...held.values()].map((l) => ({ ...l, product: products.get(l.productId) }));
  const own: any[] = await withOwnSingles(db, lines);
  return heldByName(
    new Map([...held.keys()].map((id, i) => [id, own[i]])),
    order.lineItems ?? [],
    items,
  );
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
    const snapshot = countsSingles(own) ? null : own.unitsPerBox;
    if (snapshot != null && Number(snapshot) !== Number(liveUnitsPerBox ?? 0)) return null;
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
 * free units and returns without ever asking for it, and the units vanish. W-4052: a count of single pieces is no boxes.
 */
export function dropKeptOverrides<T extends { productId?: string | null; sourceLineId?: string }>(
  items: ReadonlyArray<T>,
  held: ReadonlyMap<string, HeldPriceLine>,
  productMap: ReadonlyMap<string, { unitsPerBox?: unknown }>,
): T[] {
  return items.filter(
    (i) =>
      !countsSingles(ownLineOf(i, held) ?? {}) &&
      !keptOverrideFor(i, held, i.productId ? productMap.get(i.productId)?.unitsPerBox : null),
  );
}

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
) {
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
  // W-3131: its rule covers only a product on one line, in the order as stored (`held` may know a line by two ids)
  // and in this save.
  const stored = [...new Set(held.values())].filter((l) => l.status !== "CANCELLED");
  const twice = (ids: unknown[]) => ids.filter((id, i) => ids.indexOf(id) !== i);
  const twoLines = new Set<unknown>([
    ...twice(stored.map((l) => l.productId)),
    ...twice(items.filter((i) => i.qty).map((i) => i.productId)),
  ]);
  return Object.assign(groups, { twoLines });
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
  /** `twoLines` comes with `planPromos`, so only a customer's list has it (W-3131). */
  groups: ReadonlyMap<string, SplitPromoGroup> & { twoLines?: ReadonlySet<unknown> };
  tier: number;
  /** S19, flag.units_prices_v2 only: the pack's customer-layer price (above sticky history and the tier price). */
  layer?: CustomerLayerPrice | null;
  buyerPromos: SalePromos;
  qtyPieces: number;
  qtyUnits: number;
  stickyPrice: number | null;
  denomination: { boxes: number | null; pieces: number | null; unitsPerBox: number };
};
/** `asPieces`: written as a count of pieces, not in the boxes it was sent in (W-4052). */
type ReplacedLine = {
  priced: KeptOverride["price"];
  stamp?: KeptOverride["stamp"];
  asPieces?: true;
};

/** The free units a stored line keeps at its new quantity: today's rule if one runs, else what it earned. */
function earnedFreeUnits(a: ReplacedLineArgs, kept: HeldPriceLine): number {
  const storedFreeUnits = Number(kept.promoFreeUnits ?? 0);
  const oldUnits = kept.boxes != null ? Number(kept.boxes) : Number(kept.qty);
  // A full-list re-send re-lists lines nobody touched: an unchanged quantity keeps its stored free units,
  // as the diff path leaves an untouched line alone (a live rule must not re-bill it).
  if (a.qtyUnits === oldUnits) return Math.max(0, storedFreeUnits);
  return rescaleBogoFreeUnits({
    promos: (a.isBuyerEdit ? a.buyerPromos : a.bogoPromos) ?? [],
    productId: a.product.id,
    category: a.product.category,
    unitPrice: Number(kept.unitPrice),
    storedFreeUnits,
    oldUnits,
    newUnits: a.qtyUnits,
  });
}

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
  const livePack = a.product.unitsPerBox;
  const own = ownLineOf(a.item, a.held);
  if (own && a.item.loose) return pricePieces(a, own, livePack);
  const now = priceAfresh(a, livePack);
  const { twoLines } = a.groups;
  // W-4070: a count of single pieces beside a box line keeps its own price, as on its own
  if (!own || !twoLines || (twoLines.has(a.item.productId) && !countsSingles(own))) return now;
  const qty = a.denomination.boxes != null ? a.qtyPieces : a.qtyUnits; // the quantity the line is written with
  const changed = qty !== Number(own.qty);
  const today = changed ? withEarnedFree(a, own, qty, now) : now;
  // W-2973: an agreed price and a line no longer counted as it was sold keep their own rule
  const ownRule = isStoredOverride(own) || (own.boxes == null) !== (a.denomination.boxes == null);
  if (changed && ownRule) return today;
  // a legacy split that cannot say its pack cannot be written back as it was: as before
  if (own.boxes != null && soldPackOf(own) == null) return today;
  const freeUnits = changed
    ? earnedFreeUnits(a, own)
    : Math.max(0, Number(own.promoFreeUnits ?? 0));
  const asStored: ReplacedLine = {
    priced: { ...soldPriceOf(a, own, qty < Number(own.qty)), freeUnits },
    stamp: { overrideReason: own.overrideReason ?? null, overriddenBy: own.overriddenBy ?? null },
  };
  return amountOf(a, qty, today.priced) < amountOf(a, qty, asStored.priced) ? today : asStored;
}

/**
 * W-4052: a line sold in pieces before the size, joined by more: all at its own price per piece, or in today's boxes when those
 * cost less, so the added box never costs more than the cart said. A price somebody agreed stays, as on a box line.
 */
function pricePieces(a: ReplacedLineArgs, own: HeldPriceLine, livePack: unknown): ReplacedLine {
  const denomination = { boxes: null, pieces: null, unitsPerBox: 1 };
  const pieces = { ...a, qtyUnits: a.qtyPieces, denomination };
  const stays = a.item.loose === "stay"; // also its free units, so it never falls below credit given on it
  const freeUnits = stays ? Number(own.promoFreeUnits ?? 0) : earnedFreeUnits(pieces, own);
  const priced = { ...soldPriceOf(pieces, own, false), freeUnits };
  const now = priceAfresh({ ...a, item: { productId: a.item.productId } }, livePack);
  const boxed = a.denomination.boxes != null ? a.qtyPieces : a.qtyUnits; // with half a piece: a part of a box
  const less = amountOf(a, boxed, now.priced) < amountOf(pieces, a.qtyPieces, priced);
  if (less && !isAgreed(own) && !stays) return now;
  const { overrideReason = null, overriddenBy = null } = own;
  return { priced, stamp: { overrideReason, overriddenBy }, asPieces: true };
}

/** The price a line was sold at. One that a quantity break gave is read again at a lower count, off its own list price. */
function soldPriceOf(a: ReplacedLineArgs, own: HeldPriceLine, lowered: boolean) {
  const unitPrice = Number(own.unitPrice);
  const originalPrice = own.originalPrice == null ? null : Number(own.originalPrice);
  const sold = { unitPrice, originalPrice, priceType: own.priceType as PriceType };
  if (!lowered || own.priceType !== PriceType.PROMO) return sold;
  // the last free unit went: a plain line again
  if (originalPrice == null)
    return earnedFreeUnits(a, own) > 0 ? sold : { ...sold, priceType: PriceType.STANDARD };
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
  const was = Number(own.qty) * (own.boxes == null ? Math.max(1, a.denomination.unitsPerBox) : 1);
  // any day's break counts here: the line of an old joined order has the day of the join for its price's
  const byBreak = ran.some((p) => isBreak(p) && at(was, [p]).unitPrice === unitPrice);
  // a flat deal that ran when this price was chosen gives it at any count; a deal of another day gives nothing
  const chosen = pricedAtOf(own as PricedLine)!;
  const then = ran.filter((p) => !(p.from! > chosen || p.to! < chosen));
  const flat = then.filter((p) => !isBreak(p));
  if (!byBreak || at(a.qtyPieces, flat).unitPrice === unitPrice) return sold;
  const { appliedPromoId, ...price } = at(a.qtyPieces, then.filter(isBreak));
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
