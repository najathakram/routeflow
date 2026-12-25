import { PriceType } from "@prisma/client";
import {
  applyBestPromotion,
  computeLineSubtotal,
  packFromOwnSplit,
  promotionMatchesProduct,
  type CustomerLayerPrice,
} from "@routeflow/pricing";
import { assertSafeTextCell } from "../common/safe-text-cell";
import { rescaleBogoFreeUnits, resolveBuyerLinePrice } from "./buyer-merge-pricing";
import { isDriverCaller, linesPriceAtCustomerTier } from "./driver-line-price";
import type { PromotionRule } from "@routeflow/pricing";
import { planSplitPromos, type SplitPromoGroup } from "./split-promo-group";

/**
 * Row 497 (SA ruling, option B): a buyer's FULL-LIST replace of PACK lines (updateOrderItems, CUSTOMER branch)
 * recreates every line, and used to re-price each one at the buyer's current tier, so an operator override on a
 * line the buyer left alone was lost. `keptOverrideFor` is the one answer to "does this entry keep its stored
 * price": only an UNCHANGED line (same product, same unit, paired to its stored line by the one pairing helper)
 * that carries an OVERRIDE keeps unitPrice / priceType / originalPrice / overrideReason / overriddenBy. A PLAIN
 * tier line (STANDARD, SPECIAL without a reason, PROMO) whose quantity changed re-prices at the current tier
 * (SA-507b, as the unit buyer diff does in `buildUnitLine`), and a new line or a changed product / unit prices fresh.
 * W-3131: an UNTOUCHED line (same product and quantity) never gets dearer because prices, tiers, layers or deals
 * changed: it stays as stored unless today's rules make it cheaper. It can still lose free units, or a quantity
 * break, that the customer's own change to another line of the product stopped earning.
 * W-3100: a box line whose product was REPACKED since (`linePackOf`) keeps its pack and its price whatever the price type;
 * a new quantity of one without an agreed price is worked out from that price and today's promotions, in its own pack.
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
export function heldByName(
  held: ReadonlyMap<string, HeldPriceLine>,
  read: ReadonlyArray<HeldPriceLine & { id: string }>,
  items: ReadonlyArray<PairedItem>,
): ReadonlyMap<string, HeldPriceLine> {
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
function ownLineOf(item: PairedItem, held: ReadonlyMap<string, HeldPriceLine>) {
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
  return items.filter(
    (i) => !keptOverrideFor(i, held, i.productId ? productMap.get(i.productId)?.unitsPerBox : null),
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
  // W-3131: the same groups for the order AS STORED, to tell what the customer's own change stopped earning.
  type Stored = { id: string; productId?: string | null; qty?: unknown } & HeldPriceLine;
  const stored = ((lineItems ?? []) as unknown as Stored[])
    .filter((l) => l.productId && l.status !== "CANCELLED" && !l.unitLabel)
    .map((l) => ({ productId: l.productId!, qty: Number(l.qty), sourceLineId: l.id }));
  const before = {
    groups: plan(dropKeptOverrides(stored, held, productMap), productMap),
    items: new Map(stored.map((i) => [i.sourceLineId, i])),
  };
  for (const added of items) {
    const own = added.packLineId && ownLineOf(added, held);
    if (!own || isAgreed(own)) continue;
    const pair = items.filter((i) => (i.sourceLineId ?? i.packLineId) === added.packLineId);
    const pack = new Map([[added.productId!, { unitsPerBox: linePackOf(added, held, 0) }]]);
    const group = plan(pair, pack).get(added.productId!);
    if (group) groups.set(added.packLineId!, group);
  }
  return Object.assign(groups, { before });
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

/**
 * The price (and, for a kept override, the stamp) of one line of a replace-all payload. A BUYER's line takes its
 * tier price plus the best promotion, unless it is an unchanged stored override (`keptOverrideFor`). A DRIVER's
 * (B1036) takes the same tier chain, but a line already on the order keeps its stored price (`keptOverrideFor`'s `keptFreeUnits`).
 * Anyone else keeps the list price. A split-promo group (`planPromos`) shares one product's promotion across its lines.
 */
type ReplacedLineArgs = {
  product: { id: string; category: string | null; pricePerUnit: unknown; unitsPerBox?: unknown };
  item: { productId: string; sourceLineId?: string; packLineId?: string; raised?: boolean };
  held: ReadonlyMap<string, HeldPriceLine>;
  isBuyerEdit: boolean;
  /**
   * B1036: the acting principal. A DRIVER's full list (`linesPriceAtCustomerTier`) resolves the same tier chain as the
   * buyer's, but keeps a re-listed line's stored price and re-derives its free units for the new quantity.
   */
  user?: { role?: string } | null;
  /** The live BUY_N_GET_M promotions the diff qty edit rescales with (orders.service.ts `bogoPromos`). */
  bogoPromos?: PromotionRule[];
  groups: ReadonlyMap<string, SplitPromoGroup> & {
    before?: ReturnType<typeof planPromos>["before"];
  };
  tier: number;
  /** S19, flag.units_prices_v2 only: the pack's customer-layer price (above sticky history and the tier price). */
  layer?: CustomerLayerPrice | null;
  buyerPromos: PromotionRule[];
  qtyPieces: number;
  qtyUnits: number;
  stickyPrice: number | null;
  denomination: { boxes: number | null; pieces: number | null; unitsPerBox: number };
};
type ReplacedLine = { priced: KeptOverride["price"]; stamp?: KeptOverride["stamp"] };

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
  if (freeUnits <= now.priced.freeUnits) return now;
  const { priceType, originalPrice, unitPrice } = now.priced;
  const priced =
    priceType === PriceType.PROMO && originalPrice != null
      ? { unitPrice: originalPrice, originalPrice: null, priceType: PriceType.STANDARD, freeUnits }
      : { unitPrice, originalPrice, priceType, freeUnits };
  return amountOf(a, qty, priced) < amountOf(a, qty, now.priced) ? { ...now, priced } : now;
}

/** The line's deals of today on the price it was SOLD at, for the quantity the customer now orders. */
function atSoldPrice(a: ReplacedLineArgs, own: HeldPriceLine, now: ReplacedLine): ReplacedLine {
  const group = a.groups.get(a.product.id);
  const promo = applyBestPromotion(listedPriceOf(own), a.buyerPromos, {
    productId: a.product.id,
    category: a.product.category,
    qtyPieces: group?.qtyPieces ?? a.qtyPieces,
    qtyUnits: group?.qtyUnits ?? a.qtyUnits,
    ...(group?.denomination ?? a.denomination),
  });
  return {
    priced: {
      unitPrice: promo.unitPrice,
      originalPrice: promo.appliedPromoId ? promo.originalPrice : null,
      priceType: promo.appliedPromoId ? PriceType.PROMO : PriceType.STANDARD,
      freeUnits: now.priced.freeUnits,
    },
  };
}

export function priceReplacedLine(a: ReplacedLineArgs): ReplacedLine {
  const now = priceAfresh(a);
  const own = ownLineOf(a.item, a.held);
  const qty = a.denomination.boxes != null ? a.qtyPieces : a.qtyUnits; // the quantity the line is written with
  // an added half is a new sale; `raised` = the kept half of a raised line, changed though it reads as stored
  if (!a.isBuyerEdit || !own || a.item.packLineId) return now;
  if (a.item.raised || qty !== Number(own.qty)) return withEarnedFree(a, own, qty, now);
  // a legacy split that cannot say its pack cannot be written back as it was: as before
  if (own.boxes != null && soldPackOf(own) == null) return now;
  const item = a.groups.before?.items.get(a.item.sourceLineId!);
  const before =
    item && a.groups.before ? priceAfresh({ ...a, item, groups: a.groups.before.groups }) : now;
  const lostFree = Math.max(0, before.priced.freeUnits - now.priced.freeUnits);
  const asStored: ReplacedLine = {
    priced: {
      unitPrice: Number(own.unitPrice),
      originalPrice: own.originalPrice == null ? null : Number(own.originalPrice),
      priceType: own.priceType as PriceType,
      freeUnits: Math.max(0, Number(own.promoFreeUnits ?? 0) - lostFree),
    },
    stamp: { overrideReason: own.overrideReason ?? null, overriddenBy: own.overriddenBy ?? null },
  };
  const [was, is] = [amountOf(a, qty, asStored.priced), amountOf(a, qty, now.priced)];
  if (now.priced.unitPrice > before.priced.unitPrice) {
    // their own change lost a quantity break: the deal goes, a price that rose since does not come along
    const lost = own.priceType === PriceType.PROMO ? atSoldPrice(a, own, now) : asStored;
    return amountOf(a, qty, lost.priced) < is ? lost : now;
  }
  return was < is || (was === is && lostFree === 0) ? asStored : now;
}

/** The line as a fresh sale of this edit would be written. */
function priceAfresh(a: ReplacedLineArgs): ReplacedLine {
  const driverEdit = !a.isBuyerEdit && isDriverCaller(a.user);
  const livePack = a.product.unitsPerBox;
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
